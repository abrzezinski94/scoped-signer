import {
  AccountRole,
  type Address,
  downgradeRoleToNonSigner,
  type GetAccountInfoApi,
  type Instruction,
  isSignerRole,
  mergeRoles,
  parseBase64RpcAccount,
  type Rpc,
  type Slot,
  type TransactionSigner,
} from '@solana/kit';
import * as codec from './codec.ts';
import { concat, NONE, some, u8, vector } from './codec.ts';
import { assertAddresses, assertIntegers, MAX_I64, MAX_U64, ScopedSignerError } from './errors.ts';
import { assertRules, findMismatch, type InstructionRule, satisfiesRule } from './rule.ts';

export interface PolicyConfig {
  /** An account has 256 vaults, each with its own address. The key acts for this one only. */
  vaultIndex: number;
  signer: Address;
  rules: readonly InstructionRule[];
  /** SOL the vault may spend per period. It does not limit what bad trades lose. */
  solAllowance: { lamports: bigint; periodSeconds: bigint };
  /**
   * What may leave the vault's token accounts per period. Without an entry no call may lower a
   * token balance. Squads compares the balances before and after each call, so tokens that leave
   * and return inside one call are free. Periods are fixed windows: twice the amount can leave
   * around a reset. Tokens of both token programs count, but extensions of a Token-2022 mint can
   * let others move or block tokens without a call of the vault. The Squads build of `SQUADS_BUILD`
   * misses some changes of token accounts, so no rule may allow the token instructions
   * `SetAuthority`, `Approve`, `ApproveChecked`, `CloseAccount` and `SyncNative`. The reasons are in
   * docs/security.md.
   */
  tokenAllowances?: readonly TokenAllowance[];
  /** Unix seconds. From then on the key cannot cancel either, so give a watchdog null. */
  expiresAt: bigint | null;
}
/** Store it: the bot needs it to trade, and `verifySmartAccount` compares it with the chain. */
export interface Policy {
  settings: Address;
  address: Address;
  /** Pays the rent, gets it back, and has to sign the removal: without this key nobody can remove. */
  rentCollector: Address;
  config: PolicyConfig;
}
export interface TokenAllowance {
  mint: Address;
  atoms: bigint;
  periodSeconds: bigint;
}

/** First eight bytes of sha256("global:execute_settings_transaction_sync") and so on. */
const EXECUTE_SETTINGS_TRANSACTION_SYNC = new Uint8Array([138, 209, 64, 163, 79, 67, 233, 76]);
const EXECUTE_TRANSACTION_SYNC_V2 = new Uint8Array([90, 81, 187, 81, 39, 70, 128, 78]);

export async function assertPolicy(policy: Omit<Policy, 'address'>): Promise<void> {
  const { settings, rentCollector, config } = policy;
  assertAddresses({ settings, rentCollector, signer: config.signer });
  assertNoControl(config, [rentCollector]);
  assertLimits(config);
  const vault = await codec.deriveVault(settings, config.vaultIndex);
  for (const [i, { accounts }] of config.rules.entries()) {
    // Rules for another vault would show only when the key is needed. Squads aborts without a vault.
    if (!accounts.some(({ allowed }) => allowed.length === 1 && allowed[0] === vault)) {
      const message = `rules[${i}] does not pin an account to the vault ${vault}`;
      throw new ScopedSignerError('INVALID_INPUT', message);
    }
  }
}

/** The keys that control the account or remove the policy must not be the limited one. */
export function assertNoControl({ signer }: PolicyConfig, controllers: readonly Address[]): void {
  if (controllers.includes(signer)) {
    const message = `signer is ${signer}, which controls the account, expected another key`;
    throw new ScopedSignerError('INVALID_INPUT', message);
  }
}

/** What can be checked without deriving the vault. */
export function assertLimits(config: PolicyConfig): void {
  const { vaultIndex, rules, solAllowance, tokenAllowances = [], expiresAt } = config;
  assertIntegers({ vaultIndex }, [0, 255]);
  assertRules(rules);
  // Without an allowance Squads checks no balance at all.
  assertIntegers({ 'solAllowance.lamports': solAllowance.lamports }, [1n, MAX_U64]);
  assertIntegers({ 'solAllowance.periodSeconds': solAllowance.periodSeconds }, [1n, MAX_I64]);
  assertTokenAllowances(tokenAllowances);
  // The year 5138. Milliseconds would be far beyond, and the policy would never expire.
  if (expiresAt !== null) assertIntegers({ expiresAt }, [1n, 99_999_999_999n]);
}

/** Squads refuses more than ten allowances with the one for SOL, and two for the same mint. */
function assertTokenAllowances(allowances: readonly TokenAllowance[]): void {
  assertIntegers({ 'tokenAllowances.length': allowances.length }, [0, 9]);
  const mints = [codec.SYSTEM_PROGRAM, ...allowances.map(({ mint }) => mint)];
  for (const [i, { mint, atoms, periodSeconds }] of allowances.entries()) {
    const field = `tokenAllowances[${i}]`;
    assertAddresses({ [`${field}.mint`]: mint });
    if (mints.indexOf(mint) !== i + 1) {
      const message = `${field}.mint is ${mint}, expected a token without another allowance`;
      throw new ScopedSignerError('INVALID_INPUT', message);
    }
    assertIntegers({ [`${field}.atoms`]: atoms }, [1n, MAX_U64]);
    assertIntegers({ [`${field}.periodSeconds`]: periodSeconds }, [1n, MAX_I64]);
  }
}

/** Policies are numbered from 1. The next one must use this number. */
export async function fetchNextPolicySeed(
  rpc: Rpc<GetAccountInfoApi>,
  settings: Address,
): Promise<bigint> {
  const { data } = await fetchSettings(rpc, { settings });
  // 78 archival authority Option<Address>, which Squads always sets, 120 signer count u32,
  // 124 signers of 33 bytes, account utilization u8, policy seed Option<u64>
  const signerCount = codec.readInteger(data, { offset: 120, length: 4 }) ?? 0n;
  const seedOffset = 124 + 33 * Number(signerCount) + 1;
  const [hasArchivalAuthority, hasSeed] = [data[78], data[seedOffset]];
  const seed = hasSeed === 0 ? 0n : codec.readInteger(data, { offset: seedOffset + 1, length: 8 });
  const isKnown = hasArchivalAuthority === 1 && (hasSeed === 0 || hasSeed === 1);
  if (!isKnown || seed === undefined) {
    throw new ScopedSignerError('INVALID_INPUT', `settings ${settings} has an unknown layout`);
  }
  return seed + 1n;
}

export async function fetchSettings(
  rpc: Rpc<GetAccountInfoApi>,
  { settings, minContextSlot = 0n }: { settings: Address; minContextSlot?: Slot },
) {
  const { context, value } = await rpc
    .getAccountInfo(settings, { commitment: 'confirmed', encoding: 'base64', minContextSlot })
    .send();
  const account = parseBase64RpcAccount(settings, value);
  if (!account.exists)
    throw new ScopedSignerError('ACCOUNT_NOT_FOUND', `settings ${settings} not found`);
  const isSettings =
    account.programAddress === codec.SQUADS_PROGRAM && codec.hasType(account.data, codec.SETTINGS);
  if (!isSettings) {
    throw new ScopedSignerError(
      'INVALID_INPUT',
      `settings is ${settings}, not a Squads settings account`,
    );
  }
  return { data: account.data, slot: context.slot };
}

/**
 * The Squads settings action that creates the policy, encoded with Borsh, for
 * `getPolicyActionInstruction` or as the only action of a proposal. Whoever pays the rent when it is
 * executed becomes the rent collector: `verifySmartAccount` refuses another than the one named here.
 */
export async function getCreatePolicyActionAsync(input: {
  settings: Address;
  policySeed: bigint;
  rentCollector: Address;
  config: PolicyConfig;
}): Promise<{ action: Uint8Array; policy: Policy }> {
  const { settings, policySeed, rentCollector } = input;
  const config = structuredClone(input.config); // later changes must not reach the policy
  await assertPolicy({ settings, rentCollector, config });
  assertIntegers({ policySeed }, [1n, MAX_U64]);
  const { signersAndDelay, vaultAndRules, allowances, expiration } = encodePolicy(config);
  const startsNow = codec.i64(0n);
  const action = concat(
    u8(7), // create policy
    codec.u64(policySeed),
    vaultAndRules,
    vector(allowances.map(({ mint, period, limit }) => concat(mint, startsNow, period, limit))),
    signersAndDelay,
    NONE, // starts now
    expiration,
  );
  const address = await codec.derivePolicy(settings, policySeed);
  return { action, policy: { settings, address, rentCollector, config } };
}

/** The Squads settings action that removes the policy. The rent goes to the rent collector. */
export function getRemovePolicyAction(policy: Pick<Policy, 'address'>): Uint8Array {
  const removePolicy = u8(9);
  return concat(removePolicy, codec.key(policy.address));
}

/**
 * Executes the action at once. `signers` are signers of the account who reach its threshold and have
 * all three permissions together. Squads refuses this while the account has a time lock: use a
 * proposal then, or when the signers cannot sign one transaction.
 */
export function getPolicyActionInstruction(input: {
  policy: Policy;
  action: Uint8Array;
  signers: readonly TransactionSigner[];
  /** The rent collector of the policy. */
  rentPayer: TransactionSigner;
}): Instruction {
  const { policy, action, signers, rentPayer } = input;
  assertIntegers({ 'signers.length': signers.length }, [1, 255]);
  assertNoControl(
    policy.config,
    signers.map(({ address }) => address),
  );
  if (rentPayer.address !== policy.rentCollector) {
    const message = `rentPayer is ${rentPayer.address}, expected ${policy.rentCollector} of the policy`;
    throw new ScopedSignerError('INVALID_INPUT', message);
  }
  return {
    programAddress: codec.SQUADS_PROGRAM,
    accounts: [
      { address: policy.settings, role: AccountRole.WRITABLE },
      { address: rentPayer.address, role: AccountRole.WRITABLE_SIGNER, signer: rentPayer },
      { address: codec.SYSTEM_PROGRAM, role: AccountRole.READONLY },
      { address: codec.SQUADS_PROGRAM, role: AccountRole.READONLY },
      ...signers.map((signer) => ({
        address: signer.address,
        role: AccountRole.READONLY_SIGNER,
        signer,
      })),
      { address: policy.address, role: AccountRole.WRITABLE },
    ],
    data: concat(EXECUTE_SETTINGS_TRANSACTION_SYNC, u8(signers.length), vector([action]), NONE),
  };
}

/** The parts that the create action and the policy account have in common. */
export function encodePolicy(config: PolicyConfig) {
  const { signer, vaultIndex, rules, solAllowance, tokenAllowances = [], expiresAt } = config;
  const threshold = codec.u16(1);
  const noTimeLock = codec.u32(0);
  const programInteraction = u8(3);
  const unixTimestamp = u8(0);
  const [noPreHook, noPostHook] = [NONE, NONE];
  return {
    signersAndDelay: concat(
      vector([concat(codec.key(signer), codec.ALL_PERMISSIONS)]),
      threshold,
      noTimeLock,
    ),
    vaultAndRules: concat(
      concat(programInteraction, u8(vaultIndex)),
      concat(vector(rules.map(codec.encodeRule)), noPreHook, noPostHook),
    ),
    allowances: [
      { ...solAllowance, mint: codec.SYSTEM_PROGRAM, atoms: solAllowance.lamports }, // means SOL
      ...tokenAllowances,
    ]
      .map(encodeAllowance)
      .sort((a, b) => codec.compareBytes(a.mint, b.mint)),
    expiration: expiresAt === null ? NONE : some(concat(unixTimestamp, codec.i64(expiresAt))),
  };
}

function encodeAllowance({ mint, atoms, periodSeconds }: TokenAllowance) {
  const noExpiration = NONE;
  const customPeriod = u8(4);
  return {
    name: mint === codec.SYSTEM_PROGRAM ? 'SOL allowance' : `allowance of ${mint}`,
    mint: new Uint8Array(codec.key(mint)),
    period: concat(noExpiration, customPeriod, codec.i64(periodSeconds)),
    limit: codec.u64(atoms),
  };
}

/** Runs all instructions as the vault, or none. Each is checked on chain against one rule. */
export async function getExecutePolicyInstructionAsync(input: {
  policy: Policy;
  signer: TransactionSigner;
  instructions: readonly Instruction[];
}): Promise<Instruction> {
  const { policy, signer, instructions } = input;
  const { rules } = policy.config;
  assertIntegers({ vaultIndex: policy.config.vaultIndex }, [0, 255]);
  assertRules(rules);
  if (signer.address !== policy.config.signer) {
    const message = `signer is ${signer.address}, expected ${policy.config.signer} of the policy`;
    throw new ScopedSignerError('INVALID_INPUT', message);
  }
  assertIntegers({ 'instructions.length': instructions.length }, [1, 255]);
  const ruleIndices = instructions.map((instruction, i) => {
    const index = rules.findIndex((rule) => satisfiesRule(instruction, rule));
    if (index < 0) {
      const reasons = rules.map((rule, j) => `rules[${j}]: ${findMismatch(instruction, rule)}`);
      const message = `instructions[${i}] fits no rule. ${reasons.join('; ')}`;
      throw new ScopedSignerError('NO_MATCHING_RULE', message);
    }
    return u8(index);
  });
  const vault = await codec.deriveVault(policy.settings, policy.config.vaultIndex);
  const { accounts, data } = compile(instructions, vault);
  const vaultIndex = u8(policy.config.vaultIndex);
  const signerCount = u8(1);
  const policyPayload = u8(1);
  const programInteraction = u8(1);
  const synchronous = u8(1);
  const signerAccount = { address: signer.address, role: AccountRole.READONLY_SIGNER, signer };
  return {
    programAddress: codec.SQUADS_PROGRAM,
    accounts: [
      { address: policy.address, role: AccountRole.WRITABLE },
      { address: codec.SQUADS_PROGRAM, role: AccountRole.READONLY },
      signerAccount,
      ...accounts,
    ],
    data: concat(
      concat(EXECUTE_TRANSACTION_SYNC_V2, vaultIndex, signerCount, policyPayload),
      concat(programInteraction, some(vector(ruleIndices)), synchronous, vaultIndex),
      concat(codec.u32(data.length), data),
    ),
  };
}

/** Squads signs for the vault, so the vault is not a signer of the outer instruction. */
function compile(instructions: readonly Instruction[], vault: Address) {
  const roles = new Map<Address, AccountRole>();
  const indexOf = ({ address, role }: { address: Address; role: AccountRole }) => {
    if (isSignerRole(role) && address !== vault) {
      throw new ScopedSignerError(
        'INVALID_INPUT',
        `${address} signs an instruction, expected the vault`,
      );
    }
    const known = roles.get(address) ?? AccountRole.READONLY;
    roles.set(address, mergeRoles(known, downgradeRoleToNonSigner(role)));
    return u8([...roles.keys()].indexOf(address));
  };
  const compiled = instructions.map(({ programAddress, accounts = [], data = new Uint8Array() }) =>
    concat(
      indexOf({ address: programAddress, role: AccountRole.READONLY }),
      concat(u8(accounts.length), ...accounts.map(indexOf)),
      concat(codec.u16(data.length), data),
    ),
  );
  return {
    accounts: [...roles].map(([address, role]) => ({ address, role })),
    data: concat(u8(compiled.length), ...compiled),
  };
}
