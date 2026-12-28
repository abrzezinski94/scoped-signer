import type { Address } from '@solana/kit';
import { deriveTokenAccount, getRangeChecks, type InstructionRule } from 'scoped-signer';

/** Sends one token from the vault to one recipient, at most `maxAtoms` at once. */
export async function getPayoutRuleAsync(input: {
  vault: Address;
  mint: Address;
  tokenProgram: Address;
  recipient: Address;
  maxAtoms: bigint;
}): Promise<InstructionRule> {
  const { vault, mint, tokenProgram, recipient, maxAtoms } = input;
  const accountOf = (owner: Address) => deriveTokenAccount({ owner, mint, tokenProgram });
  return {
    programAddress: tokenProgram,
    accounts: [
      { index: 0, allowed: [await accountOf(vault)] },
      { index: 1, allowed: [await accountOf(recipient)] },
      { index: 2, allowed: [vault] },
    ],
    // Transfer: 0 tag u8, 1 amount u64
    data: [
      { offset: 0, type: 'u8', comparison: '==', value: 3n },
      ...getRangeChecks({ offset: 1, type: 'u64', min: 1n, max: maxAtoms }),
    ],
  };
}
