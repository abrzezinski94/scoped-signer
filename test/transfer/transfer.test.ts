/** Ready-made transfers against the deployed Squads program: only the recipients get anything. */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { type Address, createNoopSigner, type Instruction } from '@solana/kit';
import { getTransferSolInstruction, TRANSFER_SOL_DISCRIMINATOR } from '@solana-program/system';
import {
  AuthorityType,
  getApproveInstruction,
  getCloseAccountInstruction,
  getSetAuthorityInstruction,
  getTokenDecoder,
  getTransferCheckedInstruction,
  getTransferInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token';
import * as scoped from '../../src/index.ts';
import * as manifest from '../../src/manifest/index.ts';
import * as transfer from '../../src/transfer/index.ts';
import { createScopedAccount, getUnchecked } from '../support/account.ts';
import { REFUSED } from '../support/attack.ts';
import { createChain, fundedSigner, SOL, send, setTime } from '../support/chain.ts';
import { createMint, setTokens, TOKEN_2022, tokenAccountOf, tokensOf } from '../support/market.ts';
import { concat, u8, u32, u64 } from '../support/squads.ts';
import { createWorld as createManifestWorld } from '../support/world.ts';

const PERIOD_SECONDS = 3_600n;
const TOKEN_ALLOWANCE = 'ProgramInteractionInsufficientTokenAllowance';
const NO_ALLOWANCE = 'ProgramInteractionModifiedIllegalBalance';

async function createRecipients() {
  const chain = await createChain();
  const account = await createScopedAccount(chain);
  const others = [await fundedSigner(chain.svm), await fundedSigner(chain.svm)] as const;
  const recipients = others.map(({ address }) => address);
  return { ...account, chain, others, recipients };
}

for (const [name, tokenProgram] of [
  ['classic', TOKEN_PROGRAM_ADDRESS],
  ['Token-2022', TOKEN_2022],
] as const) {
  describe(`transfers of a ${name} token`, () => {
    async function createWorld(options: { allowance: boolean } = { allowance: true }) {
      const world = await createRecipients();
      const { chain, vault, thief, recipients, limitBot } = world;
      const input = { authority: thief.address, decimals: 6, tokenProgram };
      const [mint, otherMint] = [await createMint(chain, input), await createMint(chain, input)];
      for (const owner of [vault, thief.address, ...recipients]) {
        const amount = owner === vault ? 1_000n : 0n;
        for (const held of [mint, otherMint]) {
          await setTokens(chain, { owner, mint: held, amount, tokenProgram });
        }
      }
      const target = { vault, mint, tokenProgram };
      const rule = await transfer.getTokenTransferRuleAsync({
        ...target,
        recipients,
        maxAtoms: 60n,
      });
      const atoms = 100n;
      const { policy, rawRun } = await limitBot({
        rules: [rule],
        solAllowance: { lamports: 1n, periodSeconds: PERIOD_SECONDS },
        tokenAllowances: options.allowance ? [{ mint, atoms, periodSeconds: PERIOD_SECONDS }] : [],
      });
      const botSends = async (...instructions: Instruction[]) =>
        (
          await rawRun(
            instructions,
            instructions.map(() => 0),
          )
        ).error;
      const pay = (recipient: Address, atoms: bigint) =>
        transfer.getTokenTransferInstructionAsync({ ...target, recipient, atoms });
      const has = (owner: Address) => tokensOf(chain, owner, mint, tokenProgram);
      return { ...world, mint, otherMint, target, rule, policy, botSends, pay, has };
    }

    test('reach each recipient, through the call that the library builds', async () => {
      const { chain, bot, policy, recipients, pay, has } = await createWorld();
      for (const recipient of recipients) {
        const instructions = [await pay(recipient, 50n)];
        const call = { policy, signer: bot, instructions };
        const run = await scoped.getExecutePolicyInstructionAsync(call);
        assert.equal((await send(chain, { payer: bot }, [run])).error, null);
        assert.equal(await has(recipient), 50n);
      }
    });

    test('are encoded as the client of the token program does', async () => {
      const { vault, mint, recipients, rule, pay } = await createWorld();
      const [recipient] = recipients;
      assert.ok(recipient);
      const instruction = await pay(recipient, 60n);
      const expected = getTransferInstruction(
        {
          source: await tokenAccountOf(vault, mint, tokenProgram),
          destination: await tokenAccountOf(recipient, mint, tokenProgram),
          authority: createNoopSigner(vault),
          amount: 60n,
        },
        { programAddress: tokenProgram },
      );
      assert.equal(instruction.programAddress, expected.programAddress);
      assert.deepEqual(Buffer.from(instruction.data ?? []), Buffer.from(expected.data));
      const plain = ({ accounts = [] }: Instruction) =>
        accounts.map(({ address, role }) => ({ address, role }));
      assert.deepEqual(plain(instruction), plain(expected));
      assert.deepEqual(getUnchecked(instruction, rule), { accounts: [], data: [] });
    });

    test('reach nobody else, in no other way', async () => {
      const world = await createWorld();
      const { vault, thief, mint, otherMint, recipients, target, botSends, pay, has } = world;
      const [recipient] = recipients;
      assert.ok(recipient);
      const source = await tokenAccountOf(vault, mint, tokenProgram);
      const stolen = await tokenAccountOf(thief.address, mint, tokenProgram);
      const authority = createNoopSigner(vault);
      const program = { programAddress: tokenProgram };
      const otherToken = await transfer.getTokenTransferInstructionAsync({
        ...target,
        mint: otherMint,
        recipient,
        atoms: 1n,
      });
      const paid = await pay(recipient, 1n);
      const withData = (data: Uint8Array): Instruction => ({ ...paid, data });
      const checked = { source, mint, destination: stolen, authority, amount: 1n, decimals: 6 };
      const close = { account: source, destination: recipient, owner: authority };
      for (const [attack, error, ...instructions] of [
        ['to a stranger', REFUSED.account, await pay(thief.address, 1n)],
        ['behind a good one', REFUSED.account, paid, await pay(thief.address, 1n)],
        ['another token', REFUSED.account, otherToken],
        ['more than the limit', REFUSED.data, await pay(recipient, 61n)],
        ['nothing', REFUSED.data, withData(concat(u8(3), u64(0)))],
        ['the highest number', REFUSED.data, withData(concat(u8(3), u64(2n ** 64n - 1n)))],
        ['data cut short', REFUSED.tooShort, withData(concat(u8(3), u32(1)))],
        ['TransferChecked', REFUSED.account, getTransferCheckedInstruction(checked, program)],
        [
          'a delegate',
          REFUSED.account,
          getApproveInstruction(
            { source, delegate: thief.address, owner: authority, amount: 1n },
            program,
          ),
        ],
        ['a closed account', REFUSED.account, getCloseAccountInstruction(close, program)],
        [
          'SOL',
          REFUSED.program,
          transfer.getSolTransferInstruction({ vault, recipient, lamports: 1n }),
        ],
      ] as const) {
        assert.equal(await botSends(...instructions), error, attack);
        assert.equal(await has(vault), 1_000n, attack);
      }
      // The accounts of a transfer with another instruction: only the tag stops it.
      for (const tag of [4, 6, 8, 9, 12, 17]) {
        assert.equal(await botSends(withData(concat(u8(tag), u64(1)))), REFUSED.data, `tag ${tag}`);
      }
    });

    test('stop at the allowance, twice of which can leave around a reset', async () => {
      const { chain, vault, recipients, botSends, pay, has } = await createWorld();
      const [first, second] = recipients;
      assert.ok(first && second);
      const start = chain.svm.getClock().unixTimestamp;
      for (const window of [0n, 1n]) {
        setTime(chain.svm, start + PERIOD_SECONDS + window);
        assert.equal(await botSends(await pay(first, 60n), await pay(second, 40n)), null);
        assert.equal(await botSends(await pay(first, 1n)), TOKEN_ALLOWANCE);
      }
      assert.equal(await has(vault), 800n);
    });

    if (tokenProgram === TOKEN_PROGRAM_ADDRESS) {
      test('follow the token account when its owner gave it away', async () => {
        const { chain, others, thief, mint, recipients, botSends, pay } = await createWorld();
        const [owner] = others;
        const [recipient] = recipients;
        assert.ok(recipient);
        const owned = await tokenAccountOf(recipient, mint);
        const authorityType = AuthorityType.AccountOwner;
        const change = { owned, owner, authorityType, newAuthority: thief.address };
        const give = getSetAuthorityInstruction(change);
        assert.equal((await send(chain, { payer: owner }, [give])).error, null);
        assert.equal(await botSends(await pay(recipient, 60n)), null);
        const account = chain.svm.getAccount(owned);
        assert.ok(account.exists);
        const { owner: holder, amount } = getTokenDecoder().decode(account.data);
        assert.deepEqual([holder, amount], [thief.address, 60n]);
      });
    }

    test('need an allowance', async () => {
      const { recipients, botSends, pay } = await createWorld({ allowance: false });
      const [recipient] = recipients;
      assert.ok(recipient);
      assert.equal(await botSends(await pay(recipient, 1n)), NO_ALLOWANCE);
    });

    test('would reach a thief without the check of the recipient', async () => {
      const { mint, thief, rule, limitBot, pay, has } = await createWorld();
      const accounts = rule.accounts.filter(({ index }) => index !== 1);
      const { rawRun } = await limitBot({
        rules: [{ ...rule, accounts }],
        solAllowance: { lamports: 1n, periodSeconds: PERIOD_SECONDS },
        tokenAllowances: [{ mint, atoms: 100n, periodSeconds: PERIOD_SECONDS }],
      });
      assert.equal((await rawRun([await pay(thief.address, 60n)], [0])).error, null);
      assert.equal(await has(thief.address), 60n);
    });
  });
}

describe('transfers of SOL', () => {
  async function createWorld() {
    const world = await createRecipients();
    const { chain, vault, recipients, limitBot } = world;
    const maxLamports = SOL / 10n;
    const rule = transfer.getSolTransferRule({ vault, recipients, maxLamports });
    const solAllowance = { lamports: SOL / 5n, periodSeconds: PERIOD_SECONDS };
    const { policy, rawRun } = await limitBot({ rules: [rule], solAllowance });
    const botSends = async (...instructions: Instruction[]) =>
      (
        await rawRun(
          instructions,
          instructions.map(() => 0),
        )
      ).error;
    const pay = (recipient: Address, lamports: bigint) =>
      transfer.getSolTransferInstruction({ vault, recipient, lamports });
    const has = (owner: Address) => chain.svm.getBalance(owner) ?? 0n;
    return { ...world, maxLamports, rule, policy, solAllowance, botSends, pay, has };
  }

  test('reach each recipient, through the call that the library builds', async () => {
    const { chain, bot, policy, recipients, maxLamports, rule, pay, has } = await createWorld();
    for (const recipient of recipients) {
      const before = has(recipient);
      const instruction = pay(recipient, maxLamports);
      assert.deepEqual(getUnchecked(instruction, rule), { accounts: [], data: [] });
      const call = { policy, signer: bot, instructions: [instruction] };
      const run = await scoped.getExecutePolicyInstructionAsync(call);
      assert.equal((await send(chain, { payer: bot }, [run])).error, null);
      assert.equal(has(recipient) - before, maxLamports);
    }
  });

  test('are encoded as the client of the system program does', async () => {
    const { vault, recipients, pay } = await createWorld();
    const [recipient] = recipients;
    assert.ok(recipient);
    const source = createNoopSigner(vault);
    const expected = getTransferSolInstruction({ source, destination: recipient, amount: 5n });
    assert.equal(TRANSFER_SOL_DISCRIMINATOR, 2);
    const { programAddress, accounts = [], data } = pay(recipient, 5n);
    assert.equal(programAddress, expected.programAddress);
    assert.deepEqual(Buffer.from(data ?? []), Buffer.from(expected.data));
    assert.deepEqual(
      accounts.map(({ address, role }) => [address, role]),
      expected.accounts.map(({ address, role }) => [address, role]),
    );
  });

  test('reach nobody else, in no other way', async () => {
    const { vault, thief, recipients, maxLamports, botSends, pay, has } = await createWorld();
    const [recipient] = recipients;
    assert.ok(recipient);
    const before = has(vault);
    const withData = (data: Uint8Array): Instruction => ({ ...pay(recipient, 1n), data });
    for (const [attack, error, ...instructions] of [
      ['to a stranger', REFUSED.account, pay(thief.address, 1n)],
      ['behind a good one', REFUSED.account, pay(recipient, 1n), pay(thief.address, 1n)],
      ['more than the limit', REFUSED.data, pay(recipient, maxLamports + 1n)],
      ['nothing', REFUSED.data, withData(concat(u32(2), u64(0)))],
      ['data cut short', REFUSED.tooShort, withData(concat(u32(2), u32(1)))],
      ['another owner of the vault', REFUSED.data, withData(concat(u32(1), u64(1), u64(0)))],
      ['more space for the vault', REFUSED.data, withData(concat(u32(8), u64(1)))],
    ] as const) {
      assert.equal(await botSends(...instructions), error, attack);
      assert.equal(has(vault), before, attack);
    }
  });

  test('stop at the allowance, twice of which can leave around a reset', async () => {
    const world = await createWorld();
    const { chain, vault, recipients, maxLamports, solAllowance, botSends, pay, has } = world;
    const [first, second] = recipients;
    assert.ok(first && second);
    const before = has(vault);
    const start = chain.svm.getClock().unixTimestamp;
    for (const window of [0n, 1n]) {
      setTime(chain.svm, start + PERIOD_SECONDS + window);
      assert.equal(await botSends(pay(first, maxLamports), pay(second, maxLamports)), null);
      assert.equal(await botSends(pay(first, 1n)), REFUSED.allowance);
    }
    assert.equal(before - has(vault), 2n * solAllowance.lamports);
  });

  test('would reach a thief without the check of the recipient', async () => {
    const { thief, rule, solAllowance, limitBot, pay, has } = await createWorld();
    const accounts = rule.accounts.filter(({ index }) => index !== 1);
    const { rawRun } = await limitBot({ rules: [{ ...rule, accounts }], solAllowance });
    const before = has(thief.address);
    assert.equal((await rawRun([pay(thief.address, 5n)], [0])).error, null);
    assert.equal(has(thief.address) - before, 5n);
  });
});

test('wrong input names the field', async () => {
  const { vault, recipients } = await createRecipients();
  const [recipient] = recipients;
  assert.ok(recipient);
  const token = { vault, mint: recipient, tokenProgram: TOKEN_PROGRAM_ADDRESS };
  const invalid = (message: RegExp) => ({ code: 'INVALID_INPUT', message });
  const bad = Object.assign([recipient], { 0: 'x' });
  for (const [message, changed] of [
    [/recipients\.length is 0/, { recipients: [] }],
    [/recipients\[0\] is x/, { recipients: bad }],
    [/max(Atoms|Lamports) is 0/, { maxAtoms: 0n, maxLamports: 0n }],
    [
      /max(Atoms|Lamports) is 18446744073709551616/,
      { maxAtoms: 2n ** 64n, maxLamports: 2n ** 64n },
    ],
  ] as const) {
    const input = { vault, recipients, maxAtoms: 1n, maxLamports: 1n, ...changed };
    assert.throws(() => transfer.getSolTransferRule(input), invalid(message));
    const rule = transfer.getTokenTransferRuleAsync({ ...token, ...input });
    await assert.rejects(rule, invalid(message));
  }
  for (const amount of [0n, 2n ** 64n]) {
    const sol = { vault, recipient, lamports: amount };
    assert.throws(() => transfer.getSolTransferInstruction(sol), invalid(/lamports is /));
    const pay = transfer.getTokenTransferInstructionAsync({ ...token, recipient, atoms: amount });
    await assert.rejects(pay, invalid(/atoms is /));
  }
});

test('a withdrawal in the same policy switches the allowance off, as docs/security.md warns', async () => {
  const { chain, target, vault, baseMint: mint, limitBot, tokens } = await createManifestWorld();
  const recipient = (await fundedSigner(chain.svm)).address;
  await setTokens(chain, { owner: recipient, mint, amount: 0n });
  const token = { vault, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS };
  const payout = { ...token, recipients: [recipient], maxAtoms: 1_000n };
  const { rawRun } = await limitBot({
    rules: [
      await manifest.getWithdrawRuleAsync(target),
      await transfer.getTokenTransferRuleAsync(payout),
    ],
    solAllowance: { lamports: 1n, periodSeconds: PERIOD_SECONDS },
    tokenAllowances: [{ mint, atoms: 100n, periodSeconds: PERIOD_SECONDS }],
  });
  const pay = await transfer.getTokenTransferInstructionAsync({
    ...token,
    recipient,
    atoms: 1_000n,
  });
  const withdrawal = { ...target, token: 'base', atoms: 1_000n } as const;
  const withdraw = await manifest.getWithdrawInstructionAsync(withdrawal);
  for (let i = 0; i < 3; i++) assert.equal((await rawRun([withdraw, pay], [0, 1])).error, null);
  assert.equal((await tokens(recipient)).base, 3_000n);
});
