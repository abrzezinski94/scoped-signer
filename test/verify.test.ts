import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  type Address,
  generateKeyPairSigner,
  type Instruction,
  isSolanaError,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED,
} from '@solana/kit';
import { getApproveInstruction } from '@solana-program/token';
import * as squads from '@sqds/smart-account-core';
import { encodeRule } from '../src/codec.ts';
import * as scoped from '../src/index.ts';
import { asOwner, controlOf, createAccount, removePolicy } from './support/account.ts';
import { assertSucceeds } from './support/attack.ts';
import { mustSend, send, setTime } from './support/chain.ts';
import { setTokens, tokenAccountOf } from './support/market.ts';
import { createRpc } from './support/rpc.ts';
import * as raw from './support/squads.ts';
import { createWorld, ladder, type World } from './support/world.ts';

const { SettingsAction } = raw;

const policiesOf = ({ policies }: World) => [policies.bot, policies.watchdog];
type Expected = Parameters<typeof scoped.verifySmartAccount>[1];
const verify = (world: World, changed: Partial<Expected> = {}) =>
  scoped.verifySmartAccount(world.rpc, {
    settings: world.settings,
    ...controlOf(world.owner),
    policies: policiesOf(world),
    ...changed,
  });
const failure = (message: string) => ({
  name: 'ScopedSignerError',
  code: 'VERIFICATION_FAILED',
  message: new RegExp(message),
});
const isBehind = (error: unknown) =>
  isSolanaError(error, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED);
const change = (world: World, input: { actions: Buffer[]; touched?: Address[] }): Instruction =>
  raw.changeSettings({ settings: world.settings, signer: world.owner, ...input });
const asOwnerSends = ({ chain, owner }: World, instruction: Instruction) =>
  mustSend(chain, { payer: owner }, [instruction]);

test('policies from a node behind the settings are refused', async () => {
  const world = await createWorld();
  const verifyWithLag = (policies: number) =>
    verify({ ...world, rpc: createRpc(world.svm, { policies }) });
  await verifyWithLag(0);
  await assert.rejects(verifyWithLag(1), isBehind);
});

test('a clock from a node behind the policies is refused', async () => {
  const world = await createWorld();
  const verifyWithLag = (clock: number) =>
    verify({ ...world, rpc: createRpc(world.svm, { clock }) });
  await verifyWithLag(0);
  await assert.rejects(verifyWithLag(1), isBehind);
});

test('accepts the account after it was used', async () => {
  const world = await createWorld();
  await verify(world);
  assertSucceeds(await world.botSends([world.place(ladder())]));
  await verify(world);
});

test('a stored policy verifies and executes like the original', async () => {
  const world = await createWorld();
  const { chain, bot, botConfig, baseMint } = world;
  const tokenAllowances = [{ mint: baseMint, atoms: 2n ** 64n - 1n, periodSeconds: 60n }];
  const config = { ...botConfig, tokenAllowances, expiresAt: 1_900_000_000n };
  const created = [...policiesOf(world), await world.addPolicy(config)];
  const policies = created.map((policy) => scoped.parsePolicy(scoped.stringifyPolicy(policy)));
  assert.deepEqual(policies, created);
  await verify(world, { policies });
  const [policy] = policies;
  assert.ok(policy);
  const input = { policy, signer: bot, instructions: [world.place(ladder())] };
  const place = await scoped.getExecutePolicyInstructionAsync(input);
  assertSucceeds(await send(chain, { payer: bot }, [place]));
});

test('stringifyPolicy keeps the bytes of a Buffer', async () => {
  const { policies } = await createWorld();
  const value = Buffer.from([0, 255]);
  const data = [{ offset: 0, type: 'bytes', comparison: '==', value }] as const;
  const rules = policies.bot.config.rules.map((rule) => ({ ...rule, data }));
  const policy = { ...policies.bot, config: { ...policies.bot.config, rules } };
  const stored = scoped.parsePolicy(scoped.stringifyPolicy(policy));
  assert.deepEqual(stored.config.rules[0]?.data[0]?.value, new Uint8Array(value));
});

test('parsePolicy refuses what stringifyPolicy did not write', async () => {
  const { policies } = await createWorld();
  const stored = JSON.parse(scoped.stringifyPolicy(policies.bot));
  const { config } = stored.policy;
  const withConfig = (changed: Record<string, unknown>) => ({
    ...stored,
    policy: { ...stored.policy, config: { ...config, ...changed } },
  });
  const [rule] = config.rules;
  const check = { offset: 0, type: 'bytes', comparison: '==' };
  const withBytes = (bytes: unknown[]) => ({ ...rule, data: [{ ...check, value: { bytes } }] });
  assert.ok(scoped.parsePolicy(JSON.stringify(withConfig({ rules: [withBytes([0, 255])] }))));
  const withAllowed = (item: unknown) => ({ ...rule, accounts: [{ index: 0, allowed: [item] }] });
  const limit = { atoms: { bigint: '1' }, periodSeconds: { bigint: '1' } };
  const wrongShape = /^policy is not what stringifyPolicy writes/;
  for (const [value, message] of [
    [null, /^format is undefined, expected 1$/],
    [stored.policy, /^format is undefined/],
    [{ ...stored, format: 2 }, /^format is 2, expected 1$/],
    [{ format: 1 }, wrongShape],
    [{ ...stored, policy: { ...stored.policy, address: 'x' } }, wrongShape],
    [{ ...stored, policy: { ...stored.policy, rentCollector: undefined } }, wrongShape],
    [withConfig({ vaultIndex: undefined }), /vaultIndex is undefined/],
    [{ ...stored, policy: { ...stored.policy, config: undefined } }, wrongShape],
    [withConfig({ signer: 1 }), wrongShape],
    [withConfig({ rules: {} }), wrongShape],
    [withConfig({ rules: [{ ...rule, programAddress: 'x' }] }), /rules\[0\].programAddress is x/],
    [
      withConfig({ rules: [withAllowed('x')] }),
      /accounts\[0\].allowed\[0\] is x, expected an address/,
    ],
    [
      withConfig({ rules: [withAllowed(1)] }),
      /accounts\[0\].allowed\[0\] is 1, expected an address/,
    ],
    [withConfig({ tokenAllowances: [{ ...limit, mint: 'x' }] }), /tokenAllowances\[0\].mint is x/],
    [withConfig({ tokenAllowances: [limit] }), /tokenAllowances\[0\].mint is undefined/],
    [withConfig({ rules: [{ accounts: [] }] }), wrongShape],
    [withConfig({ rules: [{ accounts: [null], data: [] }] }), wrongShape],
    [withConfig({ rules: [{ accounts: [], data: [null] }] }), wrongShape],
    [withConfig({ rules: [{ accounts: [{ index: 0 }], data: [] }] }), wrongShape],
    [withConfig({ solAllowance: null }), wrongShape],
    [
      withConfig({ solAllowance: { lamports: '1', periodSeconds: '1' } }),
      /lamports is 1, expected/,
    ],
    [withConfig({ tokenAllowances: {} }), wrongShape],
    [withConfig({ tokenAllowances: [null] }), wrongShape],
    [withConfig({ expiresAt: 1_900_000_000 }), /expiresAt is 1900000000, expected a bigint/],
    [withConfig({ rules: [withBytes([256])] }), /data\[0\].value is .*, expected a Uint8Array/],
    [withConfig({ rules: [withBytes(['1'])] }), /data\[0\].value is .*, expected a Uint8Array/],
  ] as const) {
    const json = JSON.stringify(value);
    assert.throws(() => scoped.parsePolicy(json), { code: 'INVALID_INPUT', message }, json);
  }
});

describe('verifySmartAccount refuses', () => {
  test('a policy that is not expected', async () => {
    const world = await createWorld();
    const policies = policiesOf(world).slice(0, 1);
    const unexpected = `policy ${world.watchdogPolicy} is not expected`;
    await assert.rejects(verify(world, { policies }), failure(unexpected));
    const { address: third } = await world.addPolicy(world.botConfig);
    await assert.rejects(verify(world), failure(`policy ${third} is not expected`));
  });

  test('a policy that names another account', async () => {
    const world = await createWorld();
    const policies = policiesOf(world).map((policy) => ({ ...policy, settings: world.vault }));
    await assert.rejects(verify(world, { policies }), failure('is for the account'));
  });

  test('a missing policy', async () => {
    const world = await createWorld();
    const { owner, policies } = world;
    const remove = removePolicy(owner, policies.bot);
    await asOwnerSends(world, remove);
    await assert.rejects(verify(world), failure('does not exist'));
  });

  test('a different rule, signer, allowance or expiration', async () => {
    const world = await createWorld();
    const [bot, watchdog] = policiesOf(world);
    assert.ok(bot && watchdog);
    const { config } = bot;
    const other = (await generateKeyPairSigner()).address;
    const allowance = config.solAllowance;
    const changes: [string, Partial<scoped.PolicyConfig>][] = [
      ['rules', { rules: config.rules.slice(1) }],
      ['rules', { rules: config.rules.toReversed() }],
      ['signer', { signer: other }],
      ['allowance differs', { solAllowance: { ...allowance, lamports: allowance.lamports + 1n } }],
      ['allowance period', { solAllowance: { ...allowance, periodSeconds: 1n } }],
      ['expiration', { expiresAt: 1n }],
    ];
    for (const [message, changed] of changes) {
      const policies = [{ ...bot, config: { ...config, ...changed } }, watchdog];
      await assert.rejects(verify(world, { policies }), failure(message));
    }
  });

  test('a second signer, and another owner', async () => {
    const world = await createWorld();
    const thief = world.thief.address;
    await assert.rejects(verify(world, controlOf(world.thief)), failure('signer list'));
    await asOwnerSends(world, change(world, { actions: [SettingsAction.addSigner(thief)] }));
    await assert.rejects(verify(world), failure('signer list'));
  });

  test('a settings authority', async () => {
    const world = await createWorld();
    const { chain, owner, thief } = world;
    const programConfig = chain.svm.getAccount(await squads.deriveProgramConfig());
    assert.ok(programConfig.exists);
    const { instruction, candidates } = await squads.buildCreateAccount({
      programConfig,
      creator: owner,
      threshold: 1,
      signers: [{ key: owner.address, permissions: ['initiate', 'vote', 'execute'] }],
      settingsAuthority: thief.address,
      candidateCount: 1,
    });
    await asOwnerSends(world, instruction);
    const [settings] = candidates;
    assert.ok(settings);
    await assert.rejects(verify(world, { settings, policies: [] }), failure('authority'));
  });

  test('a spending limit, which outlives its creator as a signer', async () => {
    const world = await createWorld();
    const { chain, settings, vault, owner, thief } = world;
    const seed = (await generateKeyPairSigner()).address;
    const spendingLimit = await raw.spendingLimitAddress(settings, seed);
    const limit = { seed, signer: thief.address, lamports: 1_000_000n };
    const actions = [
      SettingsAction.addSigner(thief.address),
      SettingsAction.addSpendingLimit(limit),
      SettingsAction.removeSigner(thief.address),
    ];
    await asOwnerSends(world, change(world, { actions, touched: [spendingLimit] }));
    const account = await squads.fetchAccount(world.rpc, settings);
    assert.deepEqual(
      account.signers.map(({ key }) => key),
      [owner.address],
    );
    const destination = thief.address;
    const use = {
      settings,
      signer: thief,
      spendingLimit,
      vault,
      destination,
      lamports: 1_000_000n,
    };
    assertSucceeds(await send(chain, { payer: thief }, [raw.useSpendingLimit(use)]));
    await assert.rejects(verify(world), failure('spending limit'));
  });

  test('a policy that was updated after transactions were stored', async () => {
    const world = await createWorld();
    const { chain, bot, vault, botPolicy: policy, botConfig } = world;
    const input = { policy, signer: bot, index: 1, vault, ruleIndices: [1] };
    const stored = await raw.storedTransaction({ ...input, instruction: world.place(ladder()) });
    await mustSend(chain, { payer: bot }, stored.store);
    await verify(world);
    const { lamports: allowance } = botConfig.solAllowance;
    const payload = raw.policyPayload({ rules: botConfig.rules.map(encodeRule), allowance });
    const update = SettingsAction.updatePolicy({ policy, payload, signer: bot.address });
    await asOwnerSends(world, change(world, { actions: [update], touched: [policy] }));
    await assert.rejects(verify(world), failure('stale transaction index'));
  });

  test('an address that is not a settings account', async () => {
    const world = await createWorld();
    const settings = (await generateKeyPairSigner()).address;
    await assert.rejects(verify(world, { settings }), { code: 'ACCOUNT_NOT_FOUND' });
    await assert.rejects(verify(world, { settings: world.vault }), { code: 'INVALID_INPUT' });
  });

  test('an expired policy, which can no longer cancel', async () => {
    const world = await createWorld();
    const { chain, svm, watchdog, watchdogConfig } = world;
    assertSucceeds(await world.botSends([world.place(ladder())]));
    const expiresAt = svm.getClock().unixTimestamp + 100n;
    const config = { ...watchdogConfig, expiresAt };
    const policy = await world.addPolicy(config);
    const policies = [...policiesOf(world), policy];
    setTime(svm, expiresAt - 1n);
    await verify(world, { policies });
    setTime(svm, expiresAt);
    await assert.rejects(verify(world, { policies }), failure(`policy ${policy.address} expired`));
    const call = { policy, signer: watchdog, instructions: world.cancels() };
    const cancel = await scoped.getExecutePolicyInstructionAsync(call);
    const { error } = await send(chain, { payer: watchdog }, [cancel]);
    assert.equal(error, 'PolicyExpirationViolationTimestampExpired');
  });

  test('rules for the vault of another account', async () => {
    const world = await createWorld();
    const settings = await createAccount(world.chain, world.owner);
    await assert.rejects(verify(world, { settings }), {
      code: 'INVALID_INPUT',
      message: /rules\[0\] does not pin an account to the vault/,
    });
  });

  test('policies that are not an array, because an iterator can be read only once', async () => {
    const world = await createWorld();
    const policies = Object.assign(new Map(policiesOf(world).entries()).values());
    await assert.rejects(verify(world, { policies }), { code: 'INVALID_INPUT' });
  });

  test('a config that getCreatePolicyActionAsync refuses', async () => {
    const world = await createWorld();
    const [bot] = policiesOf(world);
    assert.ok(bot);
    const policies = [{ ...bot, config: { ...bot.config, rules: [] } }];
    await assert.rejects(verify(world, { policies }), { code: 'INVALID_INPUT' });
  });
});

test('changing any byte that matters is noticed', async () => {
  const world = await createWorld();
  const { svm, settings, baseMint, quoteMint, botConfig } = world;
  const limit = { atoms: 100n, periodSeconds: 60n };
  const tokenAllowances = [baseMint, quoteMint].map((mint) => ({ mint, ...limit }));
  const policy = await world.addPolicy({ ...botConfig, tokenAllowances });
  const policies = [...policiesOf(world), policy];
  /**
   * Number, both transaction indices, archival time and bump. What follows the signers is not compared.
   * Approved proposals are looked at instead of the stale index: see test/control.test.ts.
   */
  const ignoredInSettings = [
    [8, 24],
    [62, 78],
    [111, 120],
    [157, 999],
  ];
  const ruleBytes = world.botConfig.rules.reduce((sum, rule) => sum + encodeRule(rule).length, 0);
  const allowances = 108 + 1 + 1 + 4 + ruleBytes + 2 + 4;
  const end = allowances + 3 * 84;
  /** Seed, bump and transaction index, start and use of each allowance, start, unused end. */
  const ignoredInPolicy = [
    [40, 57],
    ...[0, 84, 168].flatMap((i) => [
      [allowances + i + 32, allowances + i + 40],
      [allowances + i + 68, allowances + i + 84],
    ]),
    [end, end + 8],
    [end + 41, 9_999],
  ];
  for (const [address, ignored] of [
    [settings, ignoredInSettings],
    [policy.address, ignoredInPolicy],
  ] as const) {
    const account = svm.getAccount(address);
    assert.ok(account.exists);
    for (const [i, byte] of account.data.entries()) {
      const data = new Uint8Array(account.data);
      data[i] = byte ^ 1;
      svm.setAccount({ ...account, data });
      const isIgnored = ignored.some(([from = 0, to = 0]) => i >= from && i < to);
      const name = `byte ${i} of ${address}`;
      if (isIgnored) await assert.doesNotReject(verify(world, { policies }), name);
      else await assert.rejects(verify(world, { policies }), { name: 'ScopedSignerError' }, name);
    }
    svm.setAccount(account);
  }
  await verify(world, { policies });
});

test('not seen: a delegate that an earlier signer left on a token account', async () => {
  const world = await createWorld();
  const { chain, settings, owner, vault, thief, baseMint } = world;
  await setTokens(chain, { owner: vault, mint: baseMint, amount: 1_000n });
  const approve = getApproveInstruction({
    source: await tokenAccountOf(vault, baseMint),
    delegate: thief.address,
    owner: vault,
    amount: 1_000n,
  });
  await asOwnerSends(world, await asOwner(chain, { settings, owner, instructions: [approve] }));
  await verify(world);
});
