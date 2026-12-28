import {
  type Address,
  address,
  assertAccountExists,
  fetchEncodedAccount,
  type GetAccountInfoApi,
  type GetProgramAccountsApi,
  getI64Decoder,
  parseBase64RpcAccount,
  type ReadonlyUint8Array,
  type Rpc,
  type Slot,
} from '@solana/kit';
import * as codec from './codec.ts';
import { concat, FALSE, key, u16, u32, u64 } from './codec.ts';
import {
  assertAddresses,
  assertIntegers,
  assertOneOf,
  MAX_U16,
  MAX_U32,
  ScopedSignerError,
} from './errors.ts';
import {
  assertNoControl,
  assertPolicy,
  encodePolicy,
  fetchSettings,
  type Policy,
} from './policy.ts';

const CLOCK = address('SysvarC1ock11111111111111111111111111111111');

export interface AccountSigner {
  key: Address;
  permissions: readonly ('initiate' | 'vote' | 'execute')[];
}

export interface ExpectedAccount {
  settings: Address;
  /** Every key that controls the account. The names are those of `buildCreateAccount` of Squads. */
  signers: readonly AccountSigner[];
  /** How many signers have to approve. */
  threshold: number;
  /** Seconds between approval and execution. */
  timeLock: number;
  policies: readonly Policy[];
}

/**
 * Throws unless exactly these signers control the account, under this threshold and time lock, exactly
 * these policies exist, none of them expired, and no approved proposal waits: one key could execute
 * it. It believes what the RPC calls confirmed, and a node that leaves out an account hides it. It
 * cannot see what an earlier signer did to token accounts: use an account that you created. If an RPC
 * node is behind, or the account changes meanwhile, the call throws: try again.
 */
export async function verifySmartAccount(
  rpc: Rpc<GetAccountInfoApi & GetProgramAccountsApi>,
  expected: ExpectedAccount,
): Promise<void> {
  const { settings, signers, policies } = expected;
  assertArray({ policies });
  const fields = settingsFields(expected);
  const before = await fetchSettings(rpc, { settings });
  const rentCollectors = policies.map(({ rentCollector }) => rentCollector);
  const controllers = [...signers.map(({ key }) => key), ...rentCollectors];
  for (const policy of policies) {
    assertNoControl(policy.config, controllers);
    await assertPolicy({ ...policy, settings });
  }
  compare(before.data, { name: 'settings', fields });

  // Not older than the settings: from then on nobody but the signers could add a policy.
  const attached = await fetchAttachedAccounts(rpc, { settings, minContextSlot: before.slot });
  for (const { address, data } of attached.accounts) {
    const isSpendingLimit = codec.hasType(data, codec.SPENDING_LIMIT);
    check(!isSpendingLimit, `spending limit ${address} can send money out`);
    const isExpected = policies.some((policy) => policy.address === address);
    check(isExpected || !codec.hasType(data, codec.POLICY), `policy ${address} is not expected`);
    const isPending = codec.hasType(data, codec.PROPOSAL) && !HARMLESS_STATUS.includes(data[80]);
    check(!isPending, `proposal ${address} is approved, execute or cancel it`);
  }
  // Otherwise a proposal could change the signers after the first read and be done before the second.
  const after = await fetchSettings(rpc, { settings, minContextSlot: attached.slot });
  const isUnchanged = codec.isSameBytes(before.data, after.data);
  check(isUnchanged, 'settings changed while they were read, try again');
  // Not older than the policies: an earlier clock would let an expired one pass.
  const now = await fetchTime(rpc, attached.slot);
  for (const expectedPolicy of policies) {
    const { settings: account, address, config } = expectedPolicy;
    check(account === settings, `policy ${address} is for the account ${account}`);
    const policy = attached.accounts.find((account) => account.address === address);
    check(policy !== undefined, `policy ${address} does not exist`);
    compare(policy.data, { name: `policy ${address}`, fields: policyFields(expectedPolicy) });
    check(config.expiresAt === null || config.expiresAt > now, `policy ${address} expired`);
  }
}

/** Unix seconds, as Squads reads them. */
async function fetchTime(rpc: Rpc<GetAccountInfoApi>, minContextSlot: Slot): Promise<bigint> {
  const config = { commitment: 'confirmed', minContextSlot } as const;
  const clock = await fetchEncodedAccount(rpc, CLOCK, config);
  assertAccountExists(clock);
  return getI64Decoder().decode(clock.data, 32);
}

function assertArray(fields: Record<string, unknown>): void {
  for (const [field, value] of Object.entries(fields)) {
    const message = `${field} is ${value}, expected an array`;
    if (!Array.isArray(value)) throw new ScopedSignerError('INVALID_INPUT', message);
  }
}

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new ScopedSignerError('VERIFICATION_FAILED', message);
}

/** Policies, spending limits and proposals hold the settings address right behind their type. */
async function fetchAttachedAccounts(
  rpc: Rpc<GetProgramAccountsApi>,
  { settings, minContextSlot }: { settings: Address; minContextSlot: Slot },
) {
  const { context, value } = await rpc
    .getProgramAccounts(codec.SQUADS_PROGRAM, {
      commitment: 'confirmed',
      encoding: 'base64',
      minContextSlot,
      withContext: true,
      filters: [{ memcmp: { offset: 8n, bytes: settings, encoding: 'base58' } }],
    })
    .send();
  const accounts = value.map(({ pubkey, account }) => parseBase64RpcAccount(pubkey, account));
  return { accounts, slot: context.slot };
}

/** The bytes a field must have, or its length if it may have any value. */
type Field = readonly [name: string, expected: ReadonlyUint8Array | number];

function compare(
  data: ReadonlyUint8Array,
  { name, fields }: { name: string; fields: readonly Field[] },
): void {
  let offset = 0;
  for (const [field, expected] of fields) {
    const length = typeof expected === 'number' ? expected : expected.length;
    const actual = data.slice(offset, offset + length);
    const matches =
      typeof expected === 'number' ? actual.length === length : codec.isSameBytes(actual, expected);
    check(matches, `${name}: ${field} differs from the expected value`);
    offset += length;
  }
}

/**
 * Draft, active, rejected, executed and cancelled. Also a stale proposal runs once it is approved,
 * unless it changes the settings; that one can be cancelled too. A stale active one cannot be approved.
 */
const HARMLESS_STATUS: readonly (number | undefined)[] = [0, 1, 2, 5, 6];

/** Stored transactions of a policy stay executable after an update, which leaves this trace. */
const NOTHING_STALE: Field = ['stale transaction index', u64(0n)];

function settingsFields({ signers, threshold, timeLock }: ExpectedAccount): Field[] {
  assertArray({ signers });
  assertIntegers({ 'signers.length': signers.length }, [1, MAX_U16]);
  const signerList = codec.vector(signers.map(encodeSigner).sort(codec.compareBytes));
  for (const [i, { key: address }] of signers.entries()) {
    if (signers.findIndex((signer) => signer.key === address) !== i) {
      const message = `signers[${i}].key is ${address}, expected another key`;
      throw new ScopedSignerError('INVALID_INPUT', message);
    }
  }
  const voters = signers.filter(({ permissions }) => permissions.includes('vote'));
  assertIntegers({ threshold }, [1, voters.length]);
  assertIntegers({ timeLock }, [0, MAX_U32]);
  return [
    ['type', codec.SETTINGS],
    ['account number', 16],
    ['authority', key(codec.SYSTEM_PROGRAM)],
    ['threshold', u16(threshold)],
    ['time lock', u32(timeLock)],
    ['transaction index and stale transaction index', 8 + 8],
    ['archival authority', codec.some(key(codec.SYSTEM_PROGRAM))],
    ['archivable after and bump', 8 + 1],
    ['signer list', signerList],
  ];
}

function encodeSigner({ key: address, permissions }: AccountSigner, i: number): Uint8Array {
  assertAddresses({ [`signers[${i}].key`]: address });
  assertArray({ [`signers[${i}].permissions`]: permissions });
  for (const [j, permission] of permissions.entries()) {
    const field = `signers[${i}].permissions[${j}]`;
    assertOneOf({ [field]: permission }, Object.keys(codec.PERMISSION));
  }
  const bits = permissions.reduce((mask, permission) => mask | codec.PERMISSION[permission], 0);
  return concat(key(address), codec.u8(bits));
}

function policyFields({ settings, rentCollector, config }: Policy): Field[] {
  const { signersAndDelay, vaultAndRules, allowances, expiration } = encodePolicy(config);
  const noAccumulation = FALSE;
  const noLimitPerUse = u64(0n);
  const noExactAmount = FALSE;
  const allowanceFields = allowances.flatMap(({ name, mint, period, limit }): Field[] => [
    [`${name} mint`, mint],
    [`${name} start`, 8],
    [`${name} period`, period],
    [name, concat(noAccumulation, limit, noLimitPerUse, noExactAmount)],
    [`${name} use`, 8 + 8],
  ]);
  return [
    ['type and settings', concat(codec.POLICY, key(settings))],
    ['seed, bump and transaction index', 8 + 1 + 8],
    NOTHING_STALE,
    ['signer', signersAndDelay],
    ['vault and rules', vaultAndRules],
    ['allowance count', u32(allowances.length)],
    ...allowanceFields,
    ['start', 8],
    ['expiration', expiration],
    ['rent collector', key(rentCollector)],
  ];
}
