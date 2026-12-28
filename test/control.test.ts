/** Accounts of several signers, with a time lock, and other vaults than the first. */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { createNoopSigner, lamports, type TransactionSigner } from '@solana/kit';
import { getTransferSolInstruction } from '@solana-program/system';
import * as squads from '@sqds/smart-account-core';
import { encodeRule } from '../src/codec.ts';
import * as scoped from '../src/index.ts';
import { encodePolicy } from '../src/policy.ts';
import { createAccount, createScopedAccount } from './support/account.ts';
import { assertSucceeds } from './support/attack.ts';
import {
  createChain,
  fundedSigner,
  mustSend,
  SOL,
  SYSTEM_PROGRAM,
  send,
  setTime,
} from './support/chain.ts';
import { createRpc } from './support/rpc.ts';
import * as raw from './support/squads.ts';

const failure = (message: RegExp) => ({
  name: 'ScopedSignerError',
  code: 'VERIFICATION_FAILED',
  message,
});
const invalid = (message: RegExp) => ({
  name: 'ScopedSignerError',
  code: 'INVALID_INPUT',
  message,
});

/** Two of three keys approve. The third can only vote. */
async function createMultisig(timeLock: number) {
  const chain = await createChain();
  const signer = () => fundedSigner(chain.svm);
  const [first, second, voter, bot] = [
    await signer(),
    await signer(),
    await signer(),
    await signer(),
  ];
  const all = ['initiate', 'vote', 'execute'] as const;
  const control = {
    signers: [
      { key: first.address, permissions: all },
      { key: second.address, permissions: all },
      { key: voter.address, permissions: ['vote'] as const },
    ],
    threshold: 2,
    timeLock,
  };
  const settings = await createAccount(chain, first, control);
  const vault = await squads.deriveVault(settings, 0);
  chain.svm.airdrop(vault, lamports(SOL));
  const config: scoped.PolicyConfig = {
    vaultIndex: 0,
    signer: bot.address,
    rules: [
      {
        programAddress: SYSTEM_PROGRAM,
        accounts: [
          { index: 0, allowed: [vault] },
          { index: 1, allowed: [first.address] },
        ],
        data: [{ offset: 0, type: 'u32', comparison: '==', value: 2n }],
      },
    ],
    solAllowance: { lamports: 1_000n, periodSeconds: 3_600n },
    expiresAt: null,
  };
  const verify = (changed: Partial<Parameters<typeof scoped.verifySmartAccount>[1]>) =>
    scoped.verifySmartAccount(chain.rpc, { settings, ...control, policies: [], ...changed });
  const createAction = async (rentCollector: TransactionSigner, changed = config) =>
    scoped.getCreatePolicyActionAsync({
      settings,
      rentCollector: rentCollector.address,
      config: changed,
      policySeed: await scoped.fetchNextPolicySeed(chain.rpc, settings),
    });
  return {
    chain,
    first,
    second,
    voter,
    bot,
    control,
    settings,
    vault,
    config,
    verify,
    createAction,
  };
}

describe('an account of several signers', () => {
  test('verifies only as what it is', async () => {
    const { control, verify, bot } = await createMultisig(60);
    const { signers } = control;
    const [first, second, voter] = signers;
    assert.ok(first && second && voter);
    await verify({});
    await verify({ signers: signers.toReversed() });
    const extra = { ...voter, key: bot.address };
    for (const [message, changed] of [
      [/threshold/, { threshold: 1 }],
      [/threshold/, { threshold: 3 }],
      [/time lock/, { timeLock: 0 }],
      [/time lock/, { timeLock: 61 }],
      [/signer list/, { signers: [first, second] }],
      [/signer list/, { signers: [...signers, extra] }],
      [/signer list/, { signers: [first, second, extra] }],
      [/signer list/, { signers: [first, second, { ...voter, permissions: first.permissions }] }],
      [/signer list/, { signers: [first, second, { ...voter, permissions: [] }] }],
    ] as const) {
      await assert.rejects(verify(changed), failure(message));
    }
    const wrong = { ...voter, permissions: ['Vote'] };
    const malformed: [RegExp, Record<string, unknown>][] = [
      [/signers.length is 0/, { signers: [] }],
      [/signers is undefined, expected an array/, { signers: undefined }],
      [/signers\[0\].key is undefined/, { signers: [{ permissions: ['vote'] }] }],
      [/signers\[0\].key is x/, { signers: [{ key: 'x', permissions: ['vote'] }] }],
      [/signers\[0\].permissions is undefined/, { signers: [{ key: first.key }] }],
      [/signers\[3\].key is .*, expected another key/, { signers: [...signers, voter] }],
      [/threshold is 4, expected an integer from 1 to 3/, { threshold: 4 }],
      [/threshold is 2, .* from 1 to 1/, { signers: [first, { ...second, permissions: [] }] }],
      [/threshold is 0/, { threshold: 0 }],
      [/threshold is undefined/, { threshold: undefined }],
      [/timeLock is undefined/, { timeLock: undefined }],
      [/signers\[1\].permissions\[0\] is "Vote"/, { signers: [first, wrong] }],
    ];
    for (const [message, changed] of malformed) {
      await assert.rejects(verify(Object.assign({}, changed)), invalid(message));
    }
  });

  test('creates and removes a policy at once when enough of them sign', async () => {
    const { chain, first, second, voter, createAction, verify } = await createMultisig(0);
    const { action, policy } = await createAction(voter);
    const sign = (action: Uint8Array, signers: TransactionSigner[]) =>
      send(chain, { payer: first }, [
        scoped.getPolicyActionInstruction({ policy, action, signers, rentPayer: voter }),
      ]);
    assert.equal((await sign(action, [first])).error, 'InvalidSignerCount');
    assertSucceeds(await sign(action, [second, voter]));
    await verify({ policies: [policy] });
    await assert.rejects(verify({ policies: [{ ...policy, rentCollector: first.address }] }), {
      message: /rent collector/,
    });
    const remove = scoped.getRemovePolicyAction(policy);
    assert.equal((await sign(remove, [second])).error, 'InvalidSignerCount');
    assertSucceeds(await sign(remove, [first, second]));
    await verify({});
  });

  test('creates and removes a policy through a proposal, also with a time lock', async () => {
    const world = await createMultisig(60);
    const { chain, first, second, voter, settings, createAction, verify } = world;
    const { action, policy } = await createAction(first);
    const signed = { signers: [first, second], rentPayer: first };
    const atOnce = scoped.getPolicyActionInstruction({ policy, action, ...signed });
    assert.equal((await send(chain, { payer: first }, [atOnce])).error, 'TimeLockNotZero');

    const signers = [first, voter] as const;
    const route = { settings, signers, rentPayer: first, touched: policy.address };
    const steps = [action, scoped.getRemovePolicyAction(policy)];
    for (const [i, action] of steps.entries()) {
      const { approve, execute } = await raw.proposedAction({ ...route, index: i + 1, action });
      await mustSend(chain, { payer: first }, approve);
      assert.equal((await send(chain, { payer: first }, [execute])).error, 'TimeLockNotReleased');
      setTime(chain.svm, chain.svm.getClock().unixTimestamp + 60n);
      await mustSend(chain, { payer: first }, [execute]);
      await verify({ policies: i === 0 ? [policy] : [] });
    }
  });

  test('is refused when another key paid the rent, because only that key could remove', async () => {
    const { chain, first, second, bot, settings, createAction, verify } = await createMultisig(0);
    const { action, policy } = await createAction(first);
    const signers = [first, second] as const;
    const route = { settings, signers, rentPayer: bot, touched: policy.address };
    const { approve, execute } = await raw.proposedAction({ ...route, index: 1, action });
    await mustSend(chain, { payer: first }, [...approve, execute]);
    const remove = scoped.getPolicyActionInstruction({
      policy,
      action: scoped.getRemovePolicyAction(policy),
      signers,
      rentPayer: first,
    });
    assert.equal((await send(chain, { payer: first }, [remove])).error, 'InvalidRentCollector');
    await assert.rejects(verify({ policies: [policy] }), failure(/rent collector/));
  });

  test('stops a key without the rent collector, by an update to an expiry in the past', async () => {
    const world = await createMultisig(0);
    const { chain, first, second, voter, bot, vault, createAction, verify } = world;
    const { action, policy } = await createAction(voter);
    const change = (action: Uint8Array, rentPayer: TransactionSigner) =>
      scoped.getPolicyActionInstruction({
        policy: { ...policy, rentCollector: rentPayer.address },
        action,
        signers: [first, second],
        rentPayer,
      });
    await mustSend(chain, { payer: first }, [change(action, voter)]);
    const instruction = getTransferSolInstruction({
      source: createNoopSigner(vault),
      destination: first.address,
      amount: 10n,
    });
    const input = { policy, signer: bot, instructions: [instruction] };
    const pay = [await scoped.getExecutePolicyInstructionAsync(input)];
    assertSucceeds(await send(chain, { payer: bot }, pay));
    const route = { policy: policy.address, signer: bot, index: 1, vault, instruction };
    const stored = await raw.storedTransaction({ ...route, ruleIndices: [0] });
    await mustSend(chain, { payer: bot }, stored.store);

    const remove = change(scoped.getRemovePolicyAction(policy), first);
    assert.equal((await send(chain, { payer: first }, [remove])).error, 'InvalidRentCollector');
    const start = chain.svm.getClock().unixTimestamp;
    setTime(chain.svm, start + 100n);
    const { rules, solAllowance } = policy.config;
    const payload = raw.policyPayload({
      rules: rules.map(encodeRule),
      allowance: solAllowance.lamports,
    });
    const expire = (expiresAt: bigint) => {
      const input = { policy: policy.address, payload, signer: bot.address, expiresAt };
      return send(chain, { payer: first }, [change(raw.SettingsAction.updatePolicy(input), first)]);
    };
    assert.equal((await expire(start)).error, 'PolicyInvariantInvalidExpiration');
    assertSucceeds(await expire(start + 1n));
    for (const instructions of [pay, [stored.execute]]) {
      const { error } = await send(chain, { payer: bot }, instructions);
      assert.equal(error, 'PolicyExpirationViolationTimestampExpired');
    }
    // The bot is still the only signer, and the rules are the same: nobody can do more than before.
    const { signersAndDelay, vaultAndRules } = encodePolicy(policy.config);
    const updated = chain.svm.getAccount(policy.address);
    assert.ok(updated.exists);
    const data = Buffer.from(updated.data);
    assert.ok(data.subarray(65).indexOf(raw.concat(signersAndDelay, vaultAndRules)) === 0);
    const asFirst = raw.executeRaw({
      policy: policy.address,
      signer: first,
      instructions: [instruction],
      ruleIndices: [0],
    });
    const { error } = await send(chain, { payer: first }, [asFirst]);
    assert.equal(error, 'PolicyExpirationViolationTimestampExpired');
    await assert.rejects(verify({ policies: [policy] }), failure(/^policy /));
    await assert.rejects(verify({}), failure(/is not expected/));
  });

  test('has one policy creation pending at a time: the second lands elsewhere', async () => {
    const world = await createMultisig(0);
    const { chain, first, second, settings, createAction, verify } = world;
    const [one, two] = [await createAction(first), await createAction(first)];
    assert.equal(one.policy.address, two.policy.address);
    const route = { settings, signers: [first, second] as const, rentPayer: first };
    const next = await raw.policyAddress(settings, 2);
    for (const [i, { action, policy }] of [one, two].entries()) {
      const touched = i === 0 ? policy.address : next;
      const input = { ...route, index: i + 1, action, touched };
      const { approve, execute } = await raw.proposedAction(input);
      await mustSend(chain, { payer: first }, approve);
      await mustSend(chain, { payer: first }, [execute]);
    }
    await assert.rejects(
      verify({ policies: [one.policy] }),
      failure(new RegExp(`policy ${next} is not expected`)),
    );
    await verify({ policies: [one.policy, { ...two.policy, address: next }] });
  });

  test('is refused while a proposal is approved, because one key can execute it', async () => {
    const { chain, first, second, bot, settings, control, verify } = await createMultisig(0);
    const action = raw.SettingsAction.addSigner(bot.address);
    const signers = [first, second] as const;
    const input = { settings, signers, rentPayer: first, touched: bot.address, action };
    const approved = failure(/^proposal \w+ is approved, execute or cancel it$/);

    const one = await raw.proposedAction({ ...input, index: 1 });
    await mustSend(chain, { payer: first }, one.approve.slice(0, -1));
    await verify({}); // one vote is missing
    await mustSend(chain, { payer: first }, one.approve.slice(-1));
    await assert.rejects(verify({}), approved);
    await mustSend(chain, { payer: first }, one.cancel);
    await verify({});

    const two = await raw.proposedAction({ ...input, index: 2 });
    await mustSend(chain, { payer: first }, two.approve);
    await mustSend(chain, { payer: first }, [two.execute]);
    await assert.rejects(verify({}), failure(/signer list/));
    const all = ['initiate', 'vote', 'execute'] as const;
    await verify({ signers: [...control.signers, { key: bot.address, permissions: all }] });
  });

  test('is refused when a proposal is executed between two reads', async () => {
    const { chain, first, second, bot, settings, control } = await createMultisig(0);
    const action = raw.SettingsAction.addSigner(bot.address);
    const signers = [first, second] as const;
    const input = { settings, signers, rentPayer: first, touched: bot.address, action, index: 1 };
    const { approve, execute } = await raw.proposedAction(input);
    await mustSend(chain, { payer: first }, approve);
    const beforePolicies = async () => void (await mustSend(chain, { payer: first }, [execute]));
    const rpc = createRpc(chain.svm, { beforePolicies });
    await assert.rejects(
      scoped.verifySmartAccount(rpc, { settings, ...control, policies: [] }),
      failure(/^settings changed while they were read, try again$/),
    );
  });

  test('is refused after a signer left only while something approved before can still run', async () => {
    const world = await createMultisig(0);
    const { chain, first, second, voter, vault, settings, control, verify } = world;
    const signers = [first, second] as const;
    const input = { settings, signers, rentPayer: first, touched: voter.address };
    const instruction = getTransferSolInstruction({
      source: createNoopSigner(vault),
      destination: voter.address,
      amount: SOL / 2n,
    });
    const stored = { policy: settings, signer: first, approvers: [...signers], vault, instruction };
    const payment = await raw.storedTransaction({ ...stored, index: 1 });
    await mustSend(chain, { payer: first }, payment.store);
    const threshold = await raw.proposedAction({
      ...input,
      index: 2,
      action: raw.concat(raw.u8(2), raw.u16(1)),
    });
    await mustSend(chain, { payer: first }, threshold.approve);
    const remove = raw.SettingsAction.removeSigner(voter.address);
    const rotation = await raw.proposedAction({ ...input, index: 3, action: remove });
    await mustSend(chain, { payer: first }, rotation.approve);
    await mustSend(chain, { payer: first }, [rotation.execute]);

    // Both are stale now. The payment runs all the same, the change of the threshold never.
    const left = { signers: control.signers.slice(0, 2) };
    const approved = failure(/is approved, execute or cancel it/);
    await assert.rejects(verify(left), approved);
    const before = chain.svm.getBalance(vault) ?? 0n;
    await mustSend(chain, { payer: first }, [payment.execute]);
    assert.equal(before - (chain.svm.getBalance(vault) ?? 0n), SOL / 2n);
    assert.equal((await send(chain, { payer: first }, [threshold.execute])).error, 'StaleProposal');
    await assert.rejects(verify(left), approved);
    await mustSend(chain, { payer: first }, threshold.cancel);
    await verify(left);
  });

  test('does not limit a key that controls the account or a policy', async () => {
    const { first, second, voter, bot, config, createAction, verify } = await createMultisig(0);
    const controls = invalid(/which controls the account/);
    await assert.rejects(createAction(bot), controls);
    const { action, policy } = await createAction(first, { ...config, signer: voter.address });
    const sign = { policy, action, rentPayer: first };
    assert.throws(
      () => scoped.getPolicyActionInstruction({ ...sign, signers: [second, voter] }),
      controls,
    );
    await assert.rejects(verify({ policies: [policy] }), controls);
    const { policy: other } = await createAction(first);
    const collects = { ...other, config: { ...config, signer: first.address } };
    // The bot of one policy would have to agree before another is removed.
    const foreign = {
      ...other,
      rentCollector: bot.address,
      config: { ...config, signer: SYSTEM_PROGRAM },
    };
    await assert.rejects(verify({ policies: [collects] }), controls);
    await assert.rejects(verify({ policies: [other, foreign] }), controls);
    assert.throws(
      () => scoped.getPolicyActionInstruction({ ...sign, signers: [first], rentPayer: second }),
      invalid(/rentPayer is /),
    );
    assert.throws(
      () => scoped.getPolicyActionInstruction({ ...sign, signers: [] }),
      invalid(/signers.length is 0/),
    );
  });
});

test('SOL on a policy address goes to the rent collector when the policy is removed', async () => {
  const { chain, first, second, voter, createAction } = await createMultisig(0);
  const { action, policy } = await createAction(voter);
  const change = (action: Uint8Array) =>
    scoped.getPolicyActionInstruction({
      policy,
      action,
      signers: [first, second],
      rentPayer: voter,
    });
  await mustSend(chain, { payer: first }, [change(action)]);
  chain.svm.airdrop(policy.address, lamports(SOL));
  const before = chain.svm.getBalance(voter.address) ?? 0n;
  await mustSend(chain, { payer: first }, [change(scoped.getRemovePolicyAction(policy))]);
  assert.ok((chain.svm.getBalance(voter.address) ?? 0n) - before > SOL);
});

test('a policy for another vault acts for that vault only', async () => {
  const chain = await createChain();
  const { settings, vault: first, owner, bot, addPolicy } = await createScopedAccount(chain);
  const vault = await squads.deriveVault(settings, 200);
  chain.svm.airdrop(vault, lamports(SOL));
  const pay = (source: typeof vault) =>
    getTransferSolInstruction({
      source: createNoopSigner(source),
      destination: owner.address,
      amount: 1_000n,
    });
  const config: scoped.PolicyConfig = {
    vaultIndex: 200,
    signer: bot.address,
    rules: [
      {
        programAddress: SYSTEM_PROGRAM,
        accounts: [{ index: 0, allowed: [vault] }],
        data: [{ offset: 0, type: 'u32', comparison: '==', value: 2n }],
      },
    ],
    solAllowance: { lamports: 2_000n, periodSeconds: 3_600n },
    expiresAt: null,
  };
  const policy = await addPolicy(config);
  const input = { policy, signer: bot, instructions: [pay(vault)] };
  const before = chain.svm.getBalance(vault) ?? 0n;
  const execute = await scoped.getExecutePolicyInstructionAsync(input);
  assertSucceeds(await send(chain, { payer: bot }, [execute]));
  assert.equal(chain.svm.getBalance(vault), before - 1_000n);

  const attack = { policy: policy.address, signer: bot, ruleIndices: [0] };
  for (const [vaultIndex, source, error] of [
    [0, first, 'InvalidPayload'],
    [200, first, 'ProgramInteractionAccountConstraintViolated'],
    [200, vault, null],
  ] as const) {
    const call = raw.executeRaw({ ...attack, vaultIndex, instructions: [pay(source)] });
    assert.equal((await send(chain, { payer: bot }, [call])).error, error);
  }
  assert.equal(chain.svm.getBalance(first), SOL);

  const all = ['initiate', 'vote', 'execute'] as const;
  const signers = [{ key: owner.address, permissions: all }];
  const verify = (policies: scoped.Policy[]) =>
    scoped.verifySmartAccount(chain.rpc, {
      settings,
      signers,
      threshold: 1,
      timeLock: 0,
      policies,
    });
  await verify([policy]);
  const [rule] = config.rules;
  assert.ok(rule);
  const rules = [{ ...rule, accounts: [{ index: 0, allowed: [first] }] }];
  const wrong = { ...policy, config: { ...config, vaultIndex: 0, rules } };
  await assert.rejects(verify([wrong]), failure(/vault and rules/));
});
