import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { type Address, generateKeyPairSigner } from '@solana/kit';
import { getTransferInstruction } from '@solana-program/token';
import * as squads from '@sqds/smart-account-core';
import { encodeRule } from '../src/codec.ts';
import * as scoped from '../src/index.ts';
import * as manifest from '../src/manifest/index.ts';
import { removePolicy } from './support/account.ts';
import {
  assertSucceeds,
  createRawPolicy,
  rawPlacement,
  transferOut,
  withData,
} from './support/attack.ts';
import { mustSend, SYSTEM_PROGRAM, send, setTime } from './support/chain.ts';
import { tokenAccountOf } from './support/market.ts';
import * as raw from './support/squads.ts';
import { createWorld, ladder, PERIOD_SECONDS } from './support/world.ts';

const invalid = (field: string) => ({
  name: 'ScopedSignerError',
  code: 'INVALID_INPUT',
  message: new RegExp(field),
});

/** Leaves one token in the vault, so that a theft can be seen. */
async function createWorldWithTokens() {
  const world = await createWorld();
  const { chain, thief, vault, baseMint } = world;
  const give = getTransferInstruction({
    source: await tokenAccountOf(thief.address, baseMint),
    destination: await tokenAccountOf(vault, baseMint),
    authority: thief,
    amount: 10n,
  });
  await mustSend(chain, { payer: thief }, [give]);
  return world;
}

describe('why getCreatePolicyActionAsync refuses', () => {
  test('without rules and allowance the key sends tokens away', async () => {
    const world = await createWorldWithTokens();
    const policy = await createRawPolicy(world, raw.policyPayload({ rules: [] }));
    const instructions = [await transferOut(world, 1n)];
    const theft = raw.executeRaw({ policy, signer: world.bot, instructions, ruleIndices: null });
    assertSucceeds(await send(world.chain, { payer: world.bot }, [theft]));
    assert.equal((await world.tokens(world.vault)).base, 9n);
  });

  test('without rules but with an allowance it sells to itself at half the price', async () => {
    const world = await createWorldWithTokens();
    const { chain, bot, thief, thiefTarget } = world;
    const policy = await createRawPolicy(
      world,
      raw.policyPayload({ rules: [], allowance: 5_000n }),
    );
    const sell = withData(
      world.place(ladder()),
      rawPlacement([{ mantissa: 5e8, baseAtoms: 1_000_000n }]),
    );
    const placement = { policy, signer: bot, instructions: [sell], ruleIndices: null };
    const buy = manifest.getPlaceReverseOrdersInstruction({
      ...thiefTarget,
      priceBand: { min: '0.4', max: '0.6' },
      reverseSpread: 256,
      orders: [{ side: 'bid', price: '0.5', baseAtoms: 1_000_000n }],
    });
    const instructions = [raw.executeRaw(placement), buy];
    assertSucceeds(await send(chain, { payer: bot, signers: [thief] }, instructions));
    // Fair would be a million more quote atoms for the million base atoms.
    assert.deepEqual(await world.holdings(), { base: 10n, quote: 1_500_000n });
  });

  test('without an allowance nothing limits the number of placements', async () => {
    const world = await createWorld();
    const { chain, bot, botConfig } = world;
    const payload = raw.policyPayload({ rules: botConfig.rules.map(encodeRule) });
    const policy = await createRawPolicy(world, payload);
    for (let i = 0; i < 40; i += 1) {
      const instructions = [...world.cancels(), world.place(ladder(100n))];
      const ruleIndices = instructions.map((_, j) => (j === instructions.length - 1 ? 1 : 0));
      const execute = raw.executeRaw({ policy, signer: bot, instructions, ruleIndices });
      assertSucceeds(await send(chain, { payer: bot }, [execute]));
    }
  });

  test('a transaction approved without rules survives an update, but not a removal', async () => {
    for (const end of ['update', 'removal'] as const) {
      const world = await createWorldWithTokens();
      const { chain, bot, owner, settings, vault, botConfig } = world;
      const policy = await createRawPolicy(world, raw.policyPayload({ rules: [] }));
      const stored = await raw.storedTransaction({
        policy,
        signer: bot,
        index: 1,
        vault,
        instruction: await transferOut(world, 1n),
        ruleIndices: null,
      });
      await mustSend(chain, { payer: bot }, stored.store);
      const rules = botConfig.rules.map(encodeRule);
      const payload = raw.policyPayload({ rules });
      const update = raw.changeSettings({
        settings,
        signer: owner,
        actions: [raw.SettingsAction.updatePolicy({ policy, payload, signer: bot.address })],
        touched: [policy],
      });
      const remove = removePolicy(owner, { ...world.policies.bot, address: policy });
      await mustSend(chain, { payer: owner }, [end === 'update' ? update : remove]);
      const { error } = await send(chain, { payer: bot }, [stored.execute]);
      assert.equal(error, end === 'update' ? null : 'AccountNotInitialized');
    }
  });
});

describe('getCreatePolicyActionAsync', async () => {
  const [owner, bot] = [await generateKeyPairSigner(), await generateKeyPairSigner()];
  const other = (await generateKeyPairSigner()).address;
  const vault = await squads.deriveVault(other, 0);
  const check = { offset: 0, type: 'u8', comparison: '==', value: 1n } as const;
  const rule: scoped.InstructionRule = {
    programAddress: other,
    accounts: [{ index: 0, allowed: [vault] }],
    data: [check],
  };
  const config: scoped.PolicyConfig = {
    vaultIndex: 0,
    signer: bot.address,
    rules: [rule],
    solAllowance: { lamports: 1n, periodSeconds: 1n },
    expiresAt: null,
  };
  const create = (changed: Partial<scoped.PolicyConfig>, policySeed = 1n) =>
    scoped.getCreatePolicyActionAsync({
      settings: other,
      policySeed,
      rentCollector: owner.address,
      config: { ...config, ...changed },
    });
  const allowance = config.solAllowance;
  /** As an integration without types could send it. */
  const withCheck = (changed: Record<string, unknown>): scoped.InstructionRule => ({
    ...rule,
    data: [Object.assign({ ...check }, changed)],
  });
  const bytes = { type: 'bytes', value: new Uint8Array(1) };
  /** Each would be written to the chain as one zero byte. */
  const notBytes = ['1', ['a'], [256], new Uint16Array([256])];
  const withAllowed = (...allowed: Address[]) => ({
    rules: [{ ...rule, accounts: [{ index: 0, allowed }] }],
  });
  const refusals: [string, Partial<scoped.PolicyConfig>][] = [
    ['signer', { signer: owner.address }],
    ['rules.length is 0', { rules: [] }],
    ['rules.length is 21', { rules: Array.from({ length: 21 }, () => rule) }],
    ['accounts.length', { rules: [{ ...rule, accounts: [] }] }],
    ['data.length', { rules: [{ ...rule, data: [] }] }],
    ['allowed.length', { rules: [{ ...rule, accounts: [{ index: 0, allowed: [] }] }] }],
    ['allowed\\[1\\] is undefined', withAllowed(...Object.assign([vault], { 2: vault }))],
    ['rules\\[0\\] does not pin an account to the vault', withAllowed(other)],
    ['rules\\[0\\] does not pin an account to the vault', withAllowed(vault, other)],
    ['index is 256', { rules: [{ ...rule, accounts: [{ index: 256, allowed: [other] }] }] }],
    ['value is 1, expected a bigint', { rules: [withCheck({ value: 1 })] }],
    ['comparison is "!="', { rules: [withCheck({ comparison: '!=' })] }],
    ['comparison is ">="', { rules: [withCheck({ ...bytes, comparison: '>=' })] }],
    ...notBytes.map((value): [string, Partial<scoped.PolicyConfig>] => [
      `value is ${value}, expected a Uint8Array`,
      { rules: [withCheck({ ...bytes, value })] },
    ]),
    ['type is "i64"', { rules: [withCheck({ type: 'i64' })] }],
    ['offset is 0.5', { rules: [{ ...rule, data: [{ ...check, offset: 0.5 }] }] }],
    ['vaultIndex is -1', { vaultIndex: -1 }],
    ['vaultIndex is 256', { vaultIndex: 256 }],
    ['rules\\[0\\] does not pin an account to the vault', { vaultIndex: 1 }],
    ['value is 256', { rules: [{ ...rule, data: [{ ...check, value: 256n }] }] }],
    ['value is -1', { rules: [{ ...rule, data: [{ ...check, value: -1n }] }] }],
    ['lamports is 0', { solAllowance: { ...allowance, lamports: 0n } }],
    ['lamports is 18446744073709551616', { solAllowance: { ...allowance, lamports: 2n ** 64n } }],
    ['periodSeconds is 0', { solAllowance: { ...allowance, periodSeconds: 0n } }],
    ['expiresAt is 0', { expiresAt: 0n }],
    ['expiresAt is 1800000000000', { expiresAt: 1_800_000_000_000n }],
  ];
  for (const [message, changed] of refusals) {
    test(`refuses when ${message}`, () => assert.rejects(create(changed), invalid(message)));
  }
  test('returns a policy that later changes of the config do not reach', async () => {
    const value = new Uint8Array([1]);
    const data: scoped.DataCheck[] = [{ offset: 0, type: 'bytes', comparison: '==', value }];
    const changing = { ...config, rules: [{ ...rule, data }], solAllowance: { ...allowance } };
    const expected = structuredClone(changing);
    const created = create(changing);
    changing.solAllowance.lamports = 9n;
    const { policy, action } = await created;
    value[0] = 2;
    data.push(check);
    assert.deepEqual(policy.config, expected);
    assert.deepEqual(action, (await create(expected)).action);
  });
  for (const field of ['settings', 'rentCollector', 'signer']) {
    test(`refuses a ${field} that is no address`, () => {
      const input = { settings: other, policySeed: 1n, rentCollector: owner.address, config };
      const changed =
        field === 'signer' ? { config: { ...config, signer: 'bad' } } : { [field]: 'bad' };
      const created = scoped.getCreatePolicyActionAsync(Object.assign({ ...input }, changed));
      return assert.rejects(created, invalid(`^${field} is bad, expected an address`));
    });
  }
  test('refuses policy number 0', () => assert.rejects(create({}, 0n), invalid('policySeed is 0')));
  test('control: accepts the unchanged config', async () => {
    assert.ok((await create({})).policy.address);
  });
});

describe('getExecutePolicyInstructionAsync', async () => {
  const world = await createWorld();
  test('refuses an instruction that fits no rule', async () => {
    await assert.rejects(world.execute('bot', [await transferOut(world, 1n)]), {
      code: 'NO_MATCHING_RULE',
    });
  });
  test('says which check of each rule does not hold', async () => {
    const { market, thief } = world;
    const place = world.place(ladder());
    const high = withData(place, rawPlacement(Array(6).fill({ mantissa: 2e9 })));
    const [trader, , ...rest] = place.accounts ?? [];
    assert.ok(trader);
    const elsewhere = {
      ...place,
      accounts: [trader, { ...trader, address: thief.address }, ...rest],
    };
    const cut = withData(place, rawPlacement(Array(6).fill({})).subarray(0, 60));
    for (const [instruction, message] of [
      [high, /rules\[0\]: bytes at 0 are .*; rules\[1\]: u32 at 19 is \d+, expected <= \d+$/],
      [elsewhere, new RegExp(`account 1 is ${thief.address}, expected ${market.address}`)],
      [
        withData(place, rawPlacement(Array(6).fill({ spread: 256 }))),
        /rules\[1\]: u32 at 24 is 256, expected == 10000$/,
      ],
      [cut, /rules\[1\]: u32 at \d+ is missing, expected/],
      [await transferOut(world, 1n), /rules\[0\]: program is not MNFS/],
    ] as const) {
      await assert.rejects(world.execute('bot', [instruction]), { message });
    }
  });
  test('refuses rules that no policy can have', () => {
    const { bot: signer, policies } = world;
    const policy = { ...policies.bot, config: { ...policies.bot.config, rules: [] } };
    const input = { policy, signer, instructions: [] };
    return assert.rejects(scoped.getExecutePolicyInstructionAsync(input), invalid('rules.length'));
  });
  test('refuses the key of another policy', () => {
    const { policies, watchdog: signer } = world;
    const input = { policy: policies.bot, signer, instructions: [world.place(ladder())] };
    return assert.rejects(scoped.getExecutePolicyInstructionAsync(input), invalid('signer is'));
  });
  test('refuses no instructions', () =>
    assert.rejects(world.execute('bot', []), invalid('instructions.length is 0')));
  test('refuses a second signer', () => {
    const instruction = world.place(ladder());
    const [trader, ...rest] = instruction.accounts ?? [];
    assert.ok(trader);
    const extra = { ...trader, address: world.thief.address };
    const accounts = [trader, ...rest, extra];
    return assert.rejects(world.execute('bot', [{ ...instruction, accounts }]), invalid('signs'));
  });
});

describe('lifetime of a policy', () => {
  test('it expires', async () => {
    const world = await createWorld();
    const { chain, svm, bot, botConfig } = world;
    const now = svm.getClock().unixTimestamp;
    const policy = await world.addPolicy({ ...botConfig, expiresAt: now + 100n });
    const instructions = [world.place(ladder(1_000n))];
    const input = { policy, signer: bot, instructions };
    const place = await scoped.getExecutePolicyInstructionAsync(input);
    assertSucceeds(await send(chain, { payer: bot }, [place]));
    setTime(svm, now + 100n);
    const { error } = await send(chain, { payer: bot }, [place]);
    assert.equal(error, 'PolicyExpirationViolationTimestampExpired');
  });

  test('its allowance comes back after the period, in fixed windows', async () => {
    const world = await createWorld({ placementsPerPeriod: 2n });
    const start = world.svm.getClock().unixTimestamp;
    const place = async () =>
      (await world.botSends([...world.cancels(), world.place(ladder())])).error;
    setTime(world.svm, start + PERIOD_SECONDS);
    assert.deepEqual([await place(), await place()], [null, null]);
    assert.equal(await place(), 'ProgramInteractionInsufficientLamportAllowance');
    setTime(world.svm, start + PERIOD_SECONDS + 1n);
    assert.deepEqual(
      [await place(), await place()],
      [null, null],
      'twice the allowance in a second',
    );
    assert.equal(await place(), 'ProgramInteractionInsufficientLamportAllowance');
  });

  test('the owner removes it and gets the rent back', async () => {
    const { chain, svm, owner, policies, botSends, place } = await createWorld();
    const before = svm.getBalance(owner.address) ?? 0n;
    const remove = removePolicy(owner, policies.bot);
    assertSucceeds(await send(chain, { payer: owner }, [remove]));
    assert.ok((svm.getBalance(owner.address) ?? 0n) > before);
    assert.equal((await botSends([place(ladder())])).error, 'AccountNotInitialized');
  });

  test('its rent goes to the owner also when another key pays the transaction', async () => {
    const { chain, svm, owner, thief, policies } = await createWorld();
    const before = svm.getBalance(owner.address) ?? 0n;
    const rent = svm.getBalance(policies.bot.address) ?? 0n;
    assertSucceeds(await send(chain, { payer: thief }, [removePolicy(owner, policies.bot)]));
    assert.ok(rent > 0n);
    assert.equal(svm.getBalance(owner.address), before + rent);
  });
});

describe('fetchNextPolicySeed', async () => {
  const { svm, rpc, settings, vault, botPolicy } = await createWorld();
  const seedOf = (address: Address) => scoped.fetchNextPolicySeed(rpc, address);
  test('counts policies', async () => assert.equal(await seedOf(settings), 3n));
  test('refuses an address without account', () =>
    assert.rejects(async () => seedOf((await generateKeyPairSigner()).address), {
      code: 'ACCOUNT_NOT_FOUND',
    }));
  test('refuses a layout it does not know', async () => {
    const account = svm.getAccount(settings);
    assert.ok(account.exists);
    // 78 tag of the archival authority, 120 signer count, 158 tag of the policy seed.
    const changes = [78, 120, 158].map((i) => account.data.with(i, 2));
    for (const data of [...changes, account.data.slice(0, 122), account.data.slice(0, 160)]) {
      svm.setAccount({ ...account, data });
      await assert.rejects(seedOf(settings), invalid('layout'));
    }
    svm.setAccount({ ...account, data: account.data.with(158, 0) });
    assert.equal(await seedOf(settings), 1n);
    svm.setAccount(account);
  });
  test('refuses the same bytes under another program', async () => {
    const account = svm.getAccount(settings);
    assert.ok(account.exists);
    svm.setAccount({ ...account, programAddress: SYSTEM_PROGRAM });
    await assert.rejects(seedOf(settings), invalid('settings'));
    svm.setAccount(account);
  });
  test('refuses the vault and a policy', async () => {
    await assert.rejects(seedOf(vault), invalid('settings'));
    await assert.rejects(seedOf(botPolicy), invalid('settings'));
  });
});
