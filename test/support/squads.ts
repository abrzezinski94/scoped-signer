/**
 * Squads instructions as a thief would build them: nothing is checked before sending. Written apart
 * from `src`, so that a mistake there cannot hide here.
 */
import { createHash } from 'node:crypto';
import {
  AccountRole,
  type Address,
  downgradeRoleToNonSigner,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Instruction,
  isWritableRole,
  mergeRoles,
  type ReadonlyUint8Array,
  type TransactionSigner,
} from '@solana/kit';
import { PROGRAMS } from '../../scripts/programs.ts';
import { SYSTEM_PROGRAM } from './chain.ts';

export const SQUADS = PROGRAMS.squads.programAddress;

const integer = (length: number) => (value: bigint | number) => {
  const bytes = Buffer.alloc(length);
  for (let i = 0, rest = BigInt(value); i < length; i += 1, rest >>= 8n) {
    bytes[i] = Number(rest & 0xffn);
  }
  return bytes;
};
export const u8 = integer(1);
export const u16 = integer(2);
export const u32 = integer(4);
export const u64 = integer(8);
export const u128 = integer(16);
export const key = (address: Address) => Buffer.from(getAddressEncoder().encode(address));
export const concat = (...parts: ReadonlyUint8Array[]) =>
  Buffer.concat(parts.map((part) => new Uint8Array(part)));
export const list = (items: ReadonlyUint8Array[]) => concat(u32(items.length), ...items);
const tag = (name: string) => createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
const signerEntry = (address: Address) => concat(key(address), u8(7));
const NONE = u8(0);

const derive = async (...seeds: ReadonlyUint8Array[]) => {
  const input = { programAddress: SQUADS, seeds: [Buffer.from('smart_account'), ...seeds] };
  return (await getProgramDerivedAddress(input))[0];
};
const transactionAddress = (policy: Address, index: number) =>
  derive(key(policy), Buffer.from('transaction'), u64(index));
const proposalAddress = (policy: Address, index: number) =>
  derive(key(policy), Buffer.from('transaction'), u64(index), Buffer.from('proposal'));
export const policyAddress = (settings: Address, seed: number) =>
  derive(Buffer.from('policy'), key(settings), u64(seed));
export const spendingLimitAddress = (settings: Address, seed: Address) =>
  derive(key(settings), Buffer.from('spending_limit'), key(seed));

export const readonly = (address: Address) => ({ address, role: AccountRole.READONLY });
export const writable = (address: Address) => ({ address, role: AccountRole.WRITABLE });
export const signs = (signer: TransactionSigner) => ({
  address: signer.address,
  role: AccountRole.READONLY_SIGNER,
  signer,
});
export const pays = (signer: TransactionSigner) => ({
  ...signs(signer),
  role: AccountRole.WRITABLE_SIGNER,
});

function compile(instructions: readonly Instruction[]) {
  const roles = new Map<Address, AccountRole>();
  const indexOf = (address: Address, role: AccountRole) => {
    const known = roles.get(address) ?? AccountRole.READONLY;
    roles.set(address, mergeRoles(known, downgradeRoleToNonSigner(role)));
    return [...roles.keys()].indexOf(address);
  };
  const compiled = instructions.map(
    ({ programAddress, accounts = [], data = new Uint8Array() }) => {
      const indices = accounts.map(({ address, role }) => indexOf(address, role));
      const program = indexOf(programAddress, AccountRole.READONLY);
      return concat(u8(program), u8(indices.length), Buffer.from(indices), u16(data.length), data);
    },
  );
  return {
    accounts: [...roles].map(([address, role]) => ({ address, role })),
    data: concat(u8(compiled.length), ...compiled),
  };
}

/** Executes as the vault under a policy. `ruleIndices` null names no rule at all. */
export function executeRaw(input: {
  policy: Address;
  signer: TransactionSigner;
  instructions: readonly Instruction[];
  ruleIndices: number[] | null;
  /** Claimed in the call. The policy names its own. */
  vaultIndex?: number;
  instructionName?: 'execute_transaction_sync' | 'execute_transaction_sync_v2';
}): Instruction {
  const { policy, signer, instructions, ruleIndices, vaultIndex = 0 } = input;
  const inner = compile(instructions);
  const indices = ruleIndices ? concat(u8(1), list(ruleIndices.map(u8))) : NONE;
  const payload = concat(u8(1), u8(1), indices, u8(1), u8(vaultIndex));
  const name = input.instructionName ?? 'execute_transaction_sync_v2';
  const isLegacy = name === 'execute_transaction_sync';
  return {
    programAddress: SQUADS,
    accounts: [writable(policy), readonly(SQUADS), signs(signer), ...inner.accounts],
    data: concat(
      concat(tag(name), u8(0), u8(1), isLegacy ? NONE.subarray(1) : payload),
      concat(u32(inner.data.length), inner.data),
    ),
  };
}

/** The owner's route: any instruction as the vault. */
export function executeAsSigner(input: {
  settings: Address;
  signer: TransactionSigner | Address;
  instructions: readonly Instruction[];
}): Instruction {
  const { settings, signer, instructions } = input;
  const inner = compile(instructions);
  return {
    programAddress: SQUADS,
    accounts: [
      writable(settings),
      readonly(SQUADS),
      typeof signer === 'string' ? readonly(signer) : signs(signer),
      ...inner.accounts,
    ],
    data: concat(
      concat(tag('execute_transaction_sync_v2'), u8(0), u8(1), u8(0)),
      concat(u32(inner.data.length), inner.data),
    ),
  };
}

/**
 * A program interaction payload without the checks of `getCreatePolicyActionAsync`. The merged
 * upgrade of Squads (4bc535c) still creates policies from it, but an update then needs tag 4 and a
 * compact format, so `updatePolicy` fails with InvalidPolicyPayload.
 */
export const policyPayload = (input: { rules: ReadonlyUint8Array[]; allowance?: bigint }) => {
  const allowance = input.allowance
    ? [concat(key(SYSTEM_PROGRAM), u64(0), NONE, u8(4), u64(3_600), u64(input.allowance))]
    : [];
  return concat(u8(3), u8(0), list(input.rules), NONE, NONE, list(allowance));
};
export const SettingsAction = {
  addSigner: (signer: Address) => concat(u8(0), signerEntry(signer)),
  removeSigner: (signer: Address) => concat(u8(1), key(signer)),
  addSpendingLimit: (input: { seed: Address; signer: Address; lamports: bigint }) =>
    concat(
      concat(u8(4), key(input.seed), u8(0), key(SYSTEM_PROGRAM), u64(input.lamports), u8(1)),
      concat(list([key(input.signer)]), list([]), u64(2n ** 63n - 1n)),
    ),
  createPolicy: (input: { seed: number; payload: Buffer; signer: Address }) =>
    concat(
      concat(u8(7), u64(input.seed), input.payload, list([signerEntry(input.signer)])),
      concat(u16(1), u32(0), NONE, NONE),
    ),
  updatePolicy: (input: {
    policy: Address;
    payload: ReadonlyUint8Array;
    signer: Address;
    expiresAt?: bigint;
  }) =>
    concat(
      concat(u8(8), key(input.policy), list([signerEntry(input.signer)])),
      concat(u16(1), u32(0), input.payload),
      input.expiresAt === undefined ? NONE : concat(u8(1), u8(0), u64(input.expiresAt)),
    ),
  removePolicy: (policy: Address) => concat(u8(9), key(policy)),
};

export function changeSettings(input: {
  settings: Address;
  signer: TransactionSigner;
  payer?: TransactionSigner;
  actions: Buffer[];
  touched?: Address[];
}): Instruction {
  const { settings, signer, payer = signer, actions, touched = [] } = input;
  return {
    programAddress: SQUADS,
    accounts: [
      writable(settings),
      pays(payer),
      readonly(SYSTEM_PROGRAM),
      readonly(SQUADS),
      signs(signer),
      ...touched.map(writable),
    ],
    data: concat(tag('execute_settings_transaction_sync'), u8(1), list(actions), NONE),
  };
}

export function useSpendingLimit(input: {
  settings: Address;
  signer: TransactionSigner;
  spendingLimit: Address;
  vault: Address;
  destination: Address;
  lamports: bigint;
}): Instruction {
  const { settings, signer, spendingLimit, vault, destination, lamports } = input;
  const noTokenAccounts = Array(5).fill(readonly(SQUADS));
  return {
    programAddress: SQUADS,
    accounts: [
      readonly(settings),
      signs(signer),
      writable(spendingLimit),
      writable(vault),
      writable(destination),
      readonly(SYSTEM_PROGRAM),
      ...noTokenAccounts,
    ],
    data: concat(tag('use_spending_limit'), u64(lamports), u8(9), NONE),
  };
}

/** The route of a multisig: store a settings action, propose it, approve it, execute it. */
export async function proposedAction(input: {
  settings: Address;
  index: number;
  action: ReadonlyUint8Array;
  signers: readonly [TransactionSigner, ...TransactionSigner[]];
  rentPayer: TransactionSigner;
  touched: Address;
}) {
  const { settings, index, action, signers, rentPayer, touched } = input;
  const [creator] = signers;
  const transaction = await transactionAddress(settings, index);
  const proposal = await proposalAddress(settings, index);
  const programs = [readonly(SYSTEM_PROGRAM), readonly(SQUADS)];
  const vote = (name: 'approve_proposal' | 'cancel_proposal') =>
    signers.map((signer) => ({
      programAddress: SQUADS,
      accounts: [readonly(settings), pays(signer), writable(proposal), ...programs],
      data: concat(tag(name), NONE),
    }));
  const approve: Instruction[] = [
    {
      programAddress: SQUADS,
      accounts: [
        writable(settings),
        writable(transaction),
        signs(creator),
        pays(creator),
        ...programs,
      ],
      data: concat(tag('create_settings_transaction'), list([action]), NONE),
    },
    {
      programAddress: SQUADS,
      accounts: [
        readonly(settings),
        writable(proposal),
        signs(creator),
        pays(creator),
        ...programs,
      ],
      data: concat(tag('create_proposal'), u64(index), NONE),
    },
    ...vote('approve_proposal'),
  ];
  const execute: Instruction = {
    programAddress: SQUADS,
    accounts: [
      ...[writable(settings), signs(creator), writable(proposal), readonly(transaction)],
      ...[pays(rentPayer), ...programs, writable(touched)],
    ],
    data: tag('execute_settings_transaction'),
  };
  return { approve, execute, cancel: vote('cancel_proposal') };
}

/**
 * The slow route: store a transaction, propose it, approve it, execute it. `policy` can also be the
 * settings account; then `ruleIndices` is left out, and further signers can approve.
 */
export async function storedTransaction(input: {
  policy: Address;
  approvers?: TransactionSigner[];
  signer: TransactionSigner;
  index: number;
  vault: Address;
  instruction: Instruction;
  ruleIndices?: number[] | null;
}) {
  const { policy, signer, index, vault, instruction, ruleIndices } = input;
  const { approvers = [signer] } = input;
  const inner = compile([instruction]).accounts;
  const rank = ({ address, role }: (typeof inner)[number]) =>
    address === vault ? 0 : isWritableRole(role) ? 1 : 2;
  const accounts = inner
    .map((account) => (account.address === vault ? writable(vault) : account))
    .sort((a, b) => rank(a) - rank(b));
  const position = (address: Address) =>
    accounts.findIndex((account) => account.address === address);
  const data = instruction.data ?? new Uint8Array();
  const metas = instruction.accounts ?? [];
  const message = concat(
    concat(u8(1), u8(1), u8(accounts.filter((account) => rank(account) === 1).length)),
    concat(u8(accounts.length), ...accounts.map(({ address }) => key(address))),
    concat(u8(1), u8(position(instruction.programAddress)), u8(metas.length)),
    concat(
      Buffer.from(metas.map(({ address }) => position(address))),
      u16(data.length),
      data,
      NONE,
    ),
  );
  const indices = ruleIndices ? concat(u8(1), list(ruleIndices.map(u8))) : NONE;
  const payload = ruleIndices === undefined ? u8(0) : concat(u8(1), u8(1), indices, u8(0));
  const transaction = await transactionAddress(policy, index);
  const proposal = await proposalAddress(policy, index);
  const programs = [readonly(SYSTEM_PROGRAM), readonly(SQUADS)];
  const store: Instruction[] = [
    {
      programAddress: SQUADS,
      accounts: [writable(policy), writable(transaction), signs(signer), pays(signer), ...programs],
      data: concat(
        concat(tag('create_transaction'), payload),
        concat(u8(0), u8(0), u32(message.length), message, NONE),
      ),
    },
    {
      programAddress: SQUADS,
      accounts: [readonly(policy), writable(proposal), signs(signer), pays(signer), ...programs],
      data: concat(tag('create_proposal'), u64(index), NONE),
    },
    ...approvers.map((approver) => ({
      programAddress: SQUADS,
      accounts: [readonly(policy), pays(approver), writable(proposal), ...programs],
      data: concat(tag('approve_proposal'), NONE),
    })),
  ];
  const execute: Instruction = {
    programAddress: SQUADS,
    accounts: [
      writable(policy),
      writable(proposal),
      readonly(transaction),
      signs(signer),
      readonly(SQUADS),
      ...accounts,
    ],
    data: tag('execute_transaction'),
  };
  return { store, execute };
}
