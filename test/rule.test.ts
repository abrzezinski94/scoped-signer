import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Instruction } from '@solana/kit';
import { type InstructionRule, satisfiesRule } from '../src/rule.ts';
import { getRangeChecks } from '../src/venue.ts';
import { createScopedAccount } from './support/account.ts';
import { REFUSED, rawPlacement } from './support/attack.ts';
import { createChain, send } from './support/chain.ts';
import { MANIFEST } from './support/market.ts';
import { createRandom } from './support/random.ts';
import * as raw from './support/squads.ts';
import { createWorld, ladder } from './support/world.ts';

test('satisfiesRule decides like the program for 600 random placements and cancels', async () => {
  const random = createRandom(20261225);
  const world = await createWorld({ placementsPerPeriod: 1_000_000n });
  const { chain, bot, botPolicy: policy, botConfig } = world;
  const template = world.place(ladder(1_000n));
  const [trader, , ...others] = template.accounts ?? [];
  assert.ok(trader);
  const wrongMarket = { ...template, accounts: [trader, trader, ...others] };
  let agreed = { accepted: 0, refused: 0 };
  for (let i = 0; i < 600; i += 1) {
    const ruleIndex = random(2);
    const count = random(8) === 0 ? 5 : 6;
    const orders = Array.from({ length: count }, () => ({
      mantissa: 1e9 - 2_010_000 + random(4_020_000),
      type: random(30) === 0 ? random(6) : 5,
    }));
    const cancel = raw.concat(raw.u8(6), raw.u8(0), raw.u32(1), raw.u64(random(9)));
    const hint = raw.concat(raw.u8(random(4) === 0 ? 0 : 1), raw.u32(random(9) * 80));
    const cancelData = raw.concat(cancel, hint, raw.u32(random(2)));
    const whole = ruleIndex === 1 ? rawPlacement(orders) : cancelData;
    const data = whole.subarray(0, whole.length - (random(8) === 0 ? 1 + random(4) : 0));
    const instruction: Instruction = { ...(random(8) === 0 ? wrongMarket : template), data };
    const rule: InstructionRule | undefined = botConfig.rules[ruleIndex];
    assert.ok(rule);
    const execute = raw.executeRaw({
      policy,
      signer: bot,
      instructions: [instruction],
      ruleIndices: [ruleIndex],
    });
    const { error } = await send(chain, { payer: bot }, [execute]);
    // Manifest can refuse what the rule accepts, for example an unknown order.
    const refusedByRule = error?.startsWith('ProgramInteraction') ?? false;
    assert.equal(satisfiesRule(instruction, rule), !refusedByRule, `case ${i}: ${error}`);
    agreed = refusedByRule
      ? { ...agreed, refused: agreed.refused + 1 }
      : { ...agreed, accepted: agreed.accepted + 1 };
    if (world.view().orders.length > 40) {
      for (const cancelOrder of world.cancels()) await world.botSends([cancelOrder]);
    }
  }
  assert.ok(agreed.accepted > 100 && agreed.refused > 100, JSON.stringify(agreed));
});

test('satisfiesRule decides like the program at the limits of every number type', async () => {
  const { vault, limitBot } = await createScopedAccount(await createChain());
  const accounts = [raw.readonly(vault)];
  for (const [type, encode] of [
    ['u8', raw.u8],
    ['u16', raw.u16],
    ['u32', raw.u32],
    ['u64', raw.u64],
    ['u128', raw.u128],
  ] as const) {
    const highest = 2n ** BigInt(type.slice(1)) - 1n;
    const [min, max] = [highest / 3n, highest / 2n];
    const data = getRangeChecks({ offset: 1, type, min, max });
    const rule = { programAddress: MANIFEST, accounts: [{ index: 0, allowed: [vault] }], data };
    const solAllowance = { lamports: 1n, periodSeconds: 1n };
    const { rawRun } = await limitBot({ rules: [rule], solAllowance });
    for (const value of [0n, min - 1n, min, max, max + 1n, highest]) {
      // Manifest knows no instruction 255, so what the rule accepts fails there.
      const data = raw.concat(raw.u8(255), encode(value));
      const instruction = { programAddress: MANIFEST, accounts, data };
      const isAllowed = value >= min && value <= max;
      assert.equal(satisfiesRule(instruction, rule), isAllowed, `${type} ${value}`);
      const { error } = await rawRun([instruction], [0]);
      assert.equal(error === REFUSED.data, !isAllowed, `${type} ${value}: ${error}`);
    }
  }
});

test('an integer that the data cuts off satisfies no limit', () => {
  const data = [{ offset: 0, type: 'u32', comparison: '<=', value: 9n }] as const;
  const rule = { programAddress: raw.SQUADS, accounts: [], data };
  const satisfies = (length: number) =>
    satisfiesRule({ programAddress: raw.SQUADS, data: new Uint8Array(length) }, rule);
  assert.deepEqual([satisfies(3), satisfies(4)], [false, true]);
});
