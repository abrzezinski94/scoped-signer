/** Transfers from the vault to fixed wallets. */
import { AccountRole, type Address, type Instruction } from '@solana/kit';
import { concat, SYSTEM_PROGRAM, u8, u32, u64 } from '../codec.ts';
import { assertAddresses, assertIntegers, MAX_U64 } from '../errors.ts';
import type { InstructionRule } from '../rule.ts';
import { deriveTokenAccount, getRangeChecks } from '../venue.ts';

export interface TokenTransferTarget {
  vault: Address;
  mint: Address;
  /** The program that the mint belongs to. */
  tokenProgram: Address;
}

// Token program: 0 tag u8, 1 amount u64. System program: 0 tag u32, 4 lamports u64.
const TOKEN_TRANSFER = 3;
const SOL_TRANSFER = 2;

/**
 * Sends one token to the associated token accounts of `recipients`, at most `maxAtoms` each time.
 * `recipients` are wallets, not token accounts. The entry for the mint in `tokenAllowances` limits the
 * sum per period, and without one nothing leaves. Give the policy no rule that brings the same token
 * into the vault, such as a withdrawal from a venue: Squads compares balances before and after a
 * call, so a call that withdraws and pays the same amount passes any allowance.
 */
export async function getTokenTransferRuleAsync(
  input: TokenTransferTarget & { recipients: readonly Address[]; maxAtoms: bigint },
): Promise<InstructionRule> {
  const { vault, recipients, maxAtoms, tokenProgram } = input;
  assertRecipients(recipients);
  assertIntegers({ maxAtoms }, [1n, MAX_U64]);
  const range = { offset: 1, type: 'u64', min: 1n, max: maxAtoms } as const;
  const accountOf = (owner: Address) => deriveTokenAccount({ ...input, owner });
  return {
    programAddress: tokenProgram,
    accounts: [
      { index: 0, allowed: [await accountOf(vault)] },
      { index: 1, allowed: await Promise.all(recipients.map(accountOf)) },
      { index: 2, allowed: [vault] },
    ],
    data: [
      { offset: 0, type: 'u8', comparison: '==', value: BigInt(TOKEN_TRANSFER) },
      ...getRangeChecks(range),
    ],
  };
}

/** The token account of the recipient has to exist. */
export async function getTokenTransferInstructionAsync(
  input: TokenTransferTarget & { recipient: Address; atoms: bigint },
): Promise<Instruction> {
  const { vault, recipient, atoms, tokenProgram } = input;
  assertAddresses({ recipient });
  assertIntegers({ atoms }, [1n, MAX_U64]);
  const source = await deriveTokenAccount({ ...input, owner: vault });
  const destination = await deriveTokenAccount({ ...input, owner: recipient });
  return {
    programAddress: tokenProgram,
    accounts: [
      { address: source, role: AccountRole.WRITABLE },
      { address: destination, role: AccountRole.WRITABLE },
      { address: vault, role: AccountRole.READONLY_SIGNER },
    ],
    data: concat(u8(TOKEN_TRANSFER), u64(atoms)),
  };
}

/**
 * Sends SOL to `recipients`, at most `maxLamports` each time. The `solAllowance` of the policy limits
 * the sum per period, together with all other SOL that leaves the vault.
 */
export function getSolTransferRule(input: {
  vault: Address;
  recipients: readonly Address[];
  maxLamports: bigint;
}): InstructionRule {
  const { vault, recipients, maxLamports } = input;
  assertRecipients(recipients);
  assertIntegers({ maxLamports }, [1n, MAX_U64]);
  return {
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      { index: 0, allowed: [vault] },
      { index: 1, allowed: [...recipients] },
    ],
    data: [
      { offset: 0, type: 'u32', comparison: '==', value: BigInt(SOL_TRANSFER) },
      ...getRangeChecks({ offset: 4, type: 'u64', min: 1n, max: maxLamports }),
    ],
  };
}

export function getSolTransferInstruction(input: {
  vault: Address;
  recipient: Address;
  lamports: bigint;
}): Instruction {
  const { vault, recipient, lamports } = input;
  assertAddresses({ recipient });
  assertIntegers({ lamports }, [1n, MAX_U64]);
  return {
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      { address: vault, role: AccountRole.WRITABLE_SIGNER },
      { address: recipient, role: AccountRole.WRITABLE },
    ],
    data: concat(u32(SOL_TRANSFER), u64(lamports)),
  };
}

function assertRecipients(recipients: readonly Address[]): void {
  assertIntegers({ 'recipients.length': recipients.length }, [1, 255]);
  for (const [i, recipient] of recipients.entries()) {
    assertAddresses({ [`recipients[${i}]`]: recipient });
  }
}
