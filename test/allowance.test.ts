/** Token allowances, mostly with a rule for transfers to anyone: only the allowance limits a thief. */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  type Address,
  address,
  createNoopSigner,
  type Instruction,
  lamports,
  type TransactionSigner,
} from '@solana/kit';
import {
  AccountState,
  AuthorityType,
  getApproveCheckedInstruction,
  getApproveInstruction,
  getCloseAccountInstruction,
  getSetAuthorityInstruction,
  getSyncNativeInstruction,
  getTokenDecoder,
  getTokenEncoder,
  getTransferCheckedInstruction,
  getTransferInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token';
import { getPayoutRuleAsync } from '../examples/payout.ts';
import * as scoped from '../src/index.ts';
import {
  getTokenTransferInstructionAsync,
  getTokenTransferRuleAsync,
} from '../src/transfer/index.ts';
import { controlOf, createScopedAccount, getUnchecked } from './support/account.ts';
import { REFUSED } from './support/attack.ts';
import { createChain, SOL, SYSTEM_PROGRAM, send, setAccount, setTime } from './support/chain.ts';
import { createMint, setTokens, TOKEN_2022, tokenAccountOf, tokensOf } from './support/market.ts';
import * as raw from './support/squads.ts';

const NO_ALLOWANCE = 'ProgramInteractionModifiedIllegalBalance';
const TOKEN_ALLOWANCE = 'ProgramInteractionInsufficientTokenAllowance';
const ILLEGAL_CHANGE = 'ProgramInteractionIllegalTokenAccountModification';
const WRAPPED_SOL = address('So11111111111111111111111111111111111111112');
const RENT = address('SysvarRent111111111111111111111111111111111');
const PERIOD_SECONDS = 3_600n;

async function createPayoutWorld(
  allowed: 'base' | 'quote' | 'both' | 'none',
  tokenProgram: Address,
) {
  const chain = await createChain();
  const account = await createScopedAccount(chain);
  const { vault, thief } = account;
  const mint = { authority: thief.address, decimals: 6, tokenProgram };
  const [baseMint, quoteMint] = [await createMint(chain, mint), await createMint(chain, mint)];
  for (const mint of [baseMint, quoteMint]) {
    await setTokens(chain, { owner: vault, mint, amount: 1_000n, tokenProgram });
    await setTokens(chain, { owner: thief.address, mint, amount: 0n, tokenProgram });
  }
  const accountOf = (owner: Address, mint = baseMint) =>
    scoped.deriveTokenAccount({ owner, mint, tokenProgram });
  const authority = createNoopSigner(vault);
  const transferTo = async (recipient: Address, amount: bigint) => {
    const [source, destination] = [await accountOf(vault), await accountOf(recipient)];
    const input = { source, destination, authority, amount };
    return getTransferInstruction(input, { programAddress: tokenProgram });
  };
  const transfer = (amount: bigint) => transferTo(thief.address, amount);
  const sources = [await accountOf(vault), await accountOf(vault, quoteMint)];
  const rule: scoped.InstructionRule = {
    programAddress: tokenProgram,
    accounts: [
      { index: 0, allowed: sources },
      { index: 2, allowed: [vault] },
    ],
    data: [{ offset: 0, type: 'u8', comparison: '==', value: 3n }],
  };
  const mints = { base: [baseMint], quote: [quoteMint], both: [quoteMint, baseMint], none: [] };
  const limit = { atoms: 100n, periodSeconds: PERIOD_SECONDS };
  const { policy, rawRun } = await account.limitBot({
    rules: [rule],
    solAllowance: { lamports: 1n, periodSeconds: PERIOD_SECONDS },
    tokenAllowances: mints[allowed].map((mint) => ({ mint, ...limit })),
  });
  const botSends = async (...instructions: Instruction[]) => {
    const ruleIndices = instructions.map(() => 0);
    return (await rawRun(instructions, ruleIndices)).error;
  };
  const left = () => tokensOf(chain, vault, baseMint, tokenProgram);
  return { ...account, chain, baseMint, policy, rule, transferTo, transfer, botSends, left };
}

for (const [name, tokenProgram] of [
  ['classic', TOKEN_PROGRAM_ADDRESS],
  ['Token-2022', TOKEN_2022],
] as const) {
  describe(`an allowance of a ${name} token`, () => {
    test('without one no token leaves the vault', async () => {
      const { transfer, botSends } = await createPayoutWorld('none', tokenProgram);
      assert.equal(await botSends(await transfer(1n)), NO_ALLOWANCE);
    });

    test('one for another token does not help', async () => {
      const { transfer, botSends } = await createPayoutWorld('quote', tokenProgram);
      assert.equal(await botSends(await transfer(1n)), NO_ALLOWANCE);
    });

    test('limits the sum per period, also within one call', async () => {
      const { transfer, botSends } = await createPayoutWorld('both', tokenProgram);
      assert.equal(await botSends(await transfer(60n), await transfer(41n)), TOKEN_ALLOWANCE);
      assert.equal(await botSends(await transfer(60n), await transfer(40n)), null);
      assert.equal(await botSends(await transfer(1n)), TOKEN_ALLOWANCE);
    });

    test('lets a thief take twice the amount around a reset, but no more', async () => {
      const { chain, transfer, botSends, left } = await createPayoutWorld('base', tokenProgram);
      const start = chain.svm.getClock().unixTimestamp;
      for (const window of [0n, 1n]) {
        setTime(chain.svm, start + PERIOD_SECONDS + window);
        assert.equal(await botSends(await transfer(100n)), null);
        assert.equal(await botSends(await transfer(1n)), TOKEN_ALLOWANCE);
      }
      setTime(chain.svm, start + 2n * PERIOD_SECONDS);
      assert.equal(await botSends(await transfer(1n)), TOKEN_ALLOWANCE);
      assert.equal(await left(), 800n);
    });

    test('is all that limits this rule', async () => {
      const { transfer, rule } = await createPayoutWorld('none', tokenProgram);
      // The destination, and the amount.
      assert.deepEqual(getUnchecked(await transfer(1n), rule), { accounts: [1], data: [[1, 8]] });
    });

    test('is verified, for any order of the mints', async () => {
      const { chain, settings, owner, policy } = await createPayoutWorld('both', tokenProgram);
      const { config } = policy;
      const verify = (changed: Partial<scoped.PolicyConfig>) =>
        scoped.verifySmartAccount(chain.rpc, {
          settings,
          ...controlOf(owner),
          policies: [{ ...policy, config: { ...config, ...changed } }],
        });
      const tokenAllowances = config.tokenAllowances ?? [];
      await verify({});
      await verify({ tokenAllowances: tokenAllowances.toReversed() });
      const [first, second] = tokenAllowances;
      assert.ok(first && second);
      for (const changed of [
        [first],
        [first, { ...second, atoms: 101n }],
        [first, { ...second, periodSeconds: 1n }],
        [first, { ...second, mint: TOKEN_2022 }],
      ]) {
        await assert.rejects(verify({ tokenAllowances: changed }), {
          code: 'VERIFICATION_FAILED',
          message: /allowance/,
        });
      }
    });

    test('is refused when malformed', async () => {
      const { policy, addPolicy } = await createPayoutWorld('both', tokenProgram);
      const { config } = policy;
      const [first] = config.tokenAllowances ?? [];
      assert.ok(first);
      for (const [message, tokenAllowances] of [
        [/tokenAllowances\[1\]\.mint/, [first, first]],
        [/tokenAllowances\[0\]\.mint/, [{ ...first, mint: SYSTEM_PROGRAM }]],
        [/tokenAllowances\[0\]\.atoms is 0/, [{ ...first, atoms: 0n }]],
        [/tokenAllowances\[0\]\.periodSeconds is 0/, [{ ...first, periodSeconds: 0n }]],
        [/tokenAllowances\.length is 10/, Array(10).fill(first)],
      ] as const) {
        const changed = { ...config, tokenAllowances };
        await assert.rejects(addPolicy(changed), { code: 'INVALID_INPUT', message });
      }
    });
  });

  test(`the payout rule of the guide pays one recipient a ${name} token, up to both limits`, async () => {
    const world = await createPayoutWorld('none', tokenProgram);
    const { chain, vault, baseMint: mint, owner, thief, limitBot, transferTo } = world;
    await setTokens(chain, { owner: owner.address, mint, amount: 0n, tokenProgram });
    const rule = await getPayoutRuleAsync({
      vault,
      mint,
      tokenProgram,
      recipient: owner.address,
      maxAtoms: 60n,
    });
    const { rawRun } = await limitBot({
      rules: [rule],
      solAllowance: { lamports: 1n, periodSeconds: PERIOD_SECONDS },
      tokenAllowances: [{ mint, atoms: 100n, periodSeconds: PERIOD_SECONDS }],
    });
    const pay = (amount: bigint, recipient = owner.address) => transferTo(recipient, amount);
    assert.deepEqual(getUnchecked(await pay(1n), rule), { accounts: [], data: [] });
    for (const [error, instruction] of [
      [REFUSED.account, await pay(1n, thief.address)],
      [REFUSED.data, await pay(61n)],
      [null, await pay(60n)],
      [TOKEN_ALLOWANCE, await pay(41n)],
    ] as const) {
      assert.equal((await rawRun([instruction], [0])).error, error);
    }
  });
}

describe('Squads does not see', async () => {
  const chain = await createChain();
  const { vault, thief, limitBot } = await createScopedAccount(chain);
  const authority = createNoopSigner(vault);
  const mint = await createMint(chain, { authority: thief.address, decimals: 6 });
  const allow = (tag: bigint, vaultIndex: number) =>
    limitBot({
      rules: [
        {
          programAddress: TOKEN_PROGRAM_ADDRESS,
          accounts: [{ index: vaultIndex, allowed: [vault] }],
          data: [{ offset: 0, type: 'u8', comparison: '==', value: tag }],
        },
      ],
      solAllowance: { lamports: 1n, periodSeconds: PERIOD_SECONDS },
    });
  const token = { owner: vault, state: AccountState.Initialized, closeAuthority: null };

  test('a new close authority, who takes wrapped SOL', async () => {
    const wrapped = await tokenAccountOf(vault, WRAPPED_SOL);
    const fields = { ...token, mint: WRAPPED_SOL, amount: SOL, isNative: 0n };
    const data = getTokenEncoder().encode({ ...fields, delegate: null, delegatedAmount: 0n });
    chain.svm.setAccount({
      address: wrapped,
      programAddress: TOKEN_PROGRAM_ADDRESS,
      data: new Uint8Array(data),
      lamports: lamports(SOL),
      executable: false,
      space: BigInt(data.length),
    });
    const { rawRun } = await allow(6n, 1);
    const change = { owned: wrapped, owner: authority, newAuthority: thief.address };
    const setAuthority = (authorityType: AuthorityType) =>
      rawRun([getSetAuthorityInstruction({ ...change, authorityType })], [0]);
    assert.equal((await setAuthority(AuthorityType.AccountOwner)).error, ILLEGAL_CHANGE);
    assert.equal((await setAuthority(AuthorityType.CloseAccount)).error, null);
    const close = { account: wrapped, destination: thief.address, owner: thief };
    const before = chain.svm.getBalance(thief.address) ?? 0n;
    const { error } = await send(chain, { payer: thief }, [getCloseAccountInstruction(close)]);
    assert.equal(error, null);
    assert.ok((chain.svm.getBalance(thief.address) ?? 0n) - before > SOL - 10_000n);
  });

  test('SOL sent to a wrapped SOL account, which SyncNative turns into tokens', async () => {
    const [source, destination] = await Promise.all(
      [vault, thief.address].map((owner) => tokenAccountOf(owner, WRAPPED_SOL)),
    );
    assert.ok(source && destination);
    const unsynced = 1_000n;
    for (const [address, owner, extra] of [
      [source, vault, unsynced],
      [destination, thief.address, 0n],
    ] as const) {
      const reserve = chain.svm.minimumBalanceForRentExemption(165n);
      const fields = { ...token, owner, mint: WRAPPED_SOL, amount: 0n, isNative: reserve };
      const data = getTokenEncoder().encode({ ...fields, delegate: null, delegatedAmount: 0n });
      chain.svm.setAccount({
        address,
        programAddress: TOKEN_PROGRAM_ADDRESS,
        data: new Uint8Array(data),
        lamports: lamports(reserve + extra),
        executable: false,
        space: 165n,
      });
    }
    const ruleOf = (tag: bigint, account: readonly [number, Address]): scoped.InstructionRule => ({
      programAddress: TOKEN_PROGRAM_ADDRESS,
      accounts: [
        { index: account[0], allowed: [account[1]] },
        { index: 2, allowed: [vault] },
      ],
      data: [{ offset: 0, type: 'u8', comparison: '==', value: tag }],
    });
    const { rawRun } = await limitBot({
      rules: [ruleOf(3n, [0, source]), ruleOf(17n, [0, source])],
      solAllowance: { lamports: 1n, periodSeconds: PERIOD_SECONDS },
    });
    const transfer = getTransferInstruction({ source, destination, authority, amount: unsynced });
    const sync = getSyncNativeInstruction({ account: source });
    // A rule has to pin the vault, so the call names it although the token program ignores it.
    const named = {
      ...sync,
      accounts: [raw.writable(source), raw.readonly(RENT), raw.readonly(vault)],
    };
    const { error } = await rawRun([named, transfer], [1, 0]);
    assert.equal(error, null);
    assert.equal(await tokensOf(chain, thief.address, WRAPPED_SOL), unsynced);
  });

  for (const [name, tag, vaultIndex] of [
    ['Approve', 4n, 2],
    ['ApproveChecked', 13n, 3],
  ] as const) {
    test(`a larger amount for an existing delegate, by ${name}`, async () => {
      const source = await tokenAccountOf(vault, mint);
      const { rawRun } = await allow(tag, vaultIndex);
      const approve = (amount: bigint) => {
        const input = { source, mint, delegate: thief.address, owner: authority, amount };
        const instruction =
          name === 'Approve'
            ? getApproveInstruction(input)
            : getApproveCheckedInstruction({ ...input, decimals: 6 });
        return rawRun([instruction], [0]);
      };
      await setTokens(chain, { owner: vault, mint, amount: 1_000n });
      assert.equal((await approve(1n)).error, ILLEGAL_CHANGE);
      const delegated = { delegate: thief.address, delegatedAmount: 1n };
      const fields = { ...token, ...delegated, mint, amount: 1_000n, isNative: null };
      setAccount(chain.svm, {
        address: source,
        programAddress: TOKEN_PROGRAM_ADDRESS,
        data: new Uint8Array(getTokenEncoder().encode(fields)),
      });
      assert.equal((await approve(1_000n)).error, null);
      const account = chain.svm.getAccount(source);
      assert.ok(account.exists);
      assert.equal(getTokenDecoder().decode(account.data).delegatedAmount, 1_000n);
    });
  }
});

/** What the issuer of a Token-2022 mint can do to a vault, as docs/security.md says. */
describe('extensions of a Token-2022 mint', async () => {
  const chain = await createChain();
  const { vault, thief: issuer, limitBot } = await createScopedAccount(chain);
  const entry = (type: number, value: Uint8Array) =>
    raw.concat(raw.u16(type), raw.u16(value.length), value);
  /** Type 1 is a mint, 2 an account. Extensions follow the 165 bytes of an account. */
  const extend = (address: Address, [type, entries]: [number, Uint8Array]) => {
    const account = chain.svm.getAccount(address);
    assert.ok(account.exists);
    const data = new Uint8Array(166 + entries.length);
    data.set(account.data);
    data.set([type], 165);
    data.set(entries, 166);
    setAccount(chain.svm, { address, programAddress: TOKEN_2022, data });
  };
  async function createExtended(ofMint: Uint8Array, ofAccount = new Uint8Array()) {
    const input = { authority: issuer.address, decimals: 6, tokenProgram: TOKEN_2022 };
    const mint = await createMint(chain, input);
    extend(mint, [1, ofMint]);
    const [source, destination] = await Promise.all(
      [vault, issuer.address].map((owner) => tokenAccountOf(owner, mint, TOKEN_2022)),
    );
    assert.ok(source && destination);
    for (const [owner, amount] of [
      [vault, 1_000n],
      [issuer.address, 0n],
    ] as const) {
      await setTokens(chain, { owner, mint, amount, tokenProgram: TOKEN_2022 });
    }
    for (const address of [source, destination]) extend(address, [2, ofAccount]);
    const transfer = (authority: TransactionSigner, amount: bigint) =>
      getTransferCheckedInstruction(
        { source, mint, destination, authority, amount, decimals: 6 },
        { programAddress: TOKEN_2022 },
      );
    const { rawRun } = await limitBot({
      rules: [
        {
          programAddress: TOKEN_2022,
          accounts: [{ index: 3, allowed: [vault] }],
          data: [{ offset: 0, type: 'u8', comparison: '==', value: 12n }],
        },
      ],
      solAllowance: { lamports: 1n, periodSeconds: PERIOD_SECONDS },
      tokenAllowances: [{ mint, atoms: 100n, periodSeconds: PERIOD_SECONDS }],
    });
    const botSends = async (amount: bigint) =>
      (await rawRun([transfer(createNoopSigner(vault), amount)], [0])).error;
    const amountIn = (address: Address) => {
      const account = chain.svm.getAccount(address);
      assert.ok(account.exists);
      return Buffer.from(account.data).readBigUInt64LE(64);
    };
    const balances = () => [amountIn(source), amountIn(destination)];
    return { mint, transfer, botSends, balances };
  }

  test('a permanent delegate takes everything without any policy', async () => {
    const { transfer, balances } = await createExtended(entry(12, raw.key(issuer.address)));
    const { error } = await send(chain, { payer: issuer }, [transfer(issuer, 1_000n)]);
    assert.equal(error, null);
    assert.deepEqual(balances(), [0n, 1_000n]);
  });

  test('a mint with a transfer fee refuses Transfer, which the rules in src/transfer use', async () => {
    const none = raw.concat(raw.u64(0), raw.u64(0), raw.u16(0));
    const keys = raw.concat(raw.key(issuer.address), raw.key(issuer.address));
    const config = entry(1, raw.concat(keys, raw.u64(0), none, none));
    const { mint, balances } = await createExtended(config, entry(2, raw.u64(0)));
    const target = { vault, mint, tokenProgram: TOKEN_2022 };
    const { rawRun } = await limitBot({
      rules: [
        await getTokenTransferRuleAsync({ ...target, recipients: [issuer.address], maxAtoms: 9n }),
      ],
      solAllowance: { lamports: 1n, periodSeconds: PERIOD_SECONDS },
      tokenAllowances: [{ mint, atoms: 100n, periodSeconds: PERIOD_SECONDS }],
    });
    const recipient = issuer.address;
    const pay = await getTokenTransferInstructionAsync({ ...target, recipient, atoms: 9n });
    const { error, logs } = await rawRun([pay], [0]);
    assert.notEqual(error, null);
    assert.match(logs.join(), /Mint required for this account to transfer tokens/);
    assert.deepEqual(balances(), [1_000n, 0n]);
  });

  test('a transfer fee counts against the allowance', async () => {
    const fee = raw.concat(raw.u64(0), raw.u64(1_000), raw.u16(1_000)); // 10%
    const authorities = raw.concat(raw.key(issuer.address), raw.key(issuer.address));
    const config = entry(1, raw.concat(authorities, raw.u64(0), fee, fee));
    const { botSends, balances } = await createExtended(config, entry(2, raw.u64(0)));
    assert.equal(await botSends(101n), TOKEN_ALLOWANCE);
    assert.equal(await botSends(100n), null);
    assert.deepEqual(balances(), [900n, 90n]);
  });

  test('a transfer hook blocks what the policy allows', async () => {
    const hook = entry(14, raw.concat(raw.key(issuer.address), raw.key(raw.SQUADS)));
    const { botSends, balances } = await createExtended(hook, entry(15, raw.u8(0)));
    assert.equal(await botSends(10n), 'InstructionError(0, MissingAccount)');
    assert.deepEqual(balances(), [1_000n, 0n]);
  });
});
