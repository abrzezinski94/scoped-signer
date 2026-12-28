/** What more than one venue needs to write its rules. */
import { type Address, address, getProgramDerivedAddress } from '@solana/kit';
import { key } from './codec.ts';
import { assertIntegers, assertOneOf, MAX_U16, ScopedSignerError } from './errors.ts';
import { BYTE_LENGTH, type DataCheck, highestOf } from './rule.ts';

export const TOKEN_PROGRAM = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
export const TOKEN_2022_PROGRAM = address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
const ASSOCIATED_TOKEN_PROGRAM = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');

/**
 * The associated token account. `tokenProgram` is the program that the mint belongs to, and with the
 * other one the address is another. Squads compares balances for these two only.
 */
export async function deriveTokenAccount(input: {
  owner: Address;
  mint: Address;
  tokenProgram: Address;
}): Promise<Address> {
  const { owner, mint, tokenProgram } = input;
  assertOneOf({ tokenProgram }, [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]);
  const seeds = [key(owner), key(tokenProgram), key(mint)];
  const program = { programAddress: ASSOCIATED_TOKEN_PROGRAM, seeds };
  return (await getProgramDerivedAddress(program))[0];
}

/**
 * Bounds a price from both sides. One side alone is a trap: programs read 0 or the highest number
 * as "no limit", and a price that is good for a sale is bad for a purchase. This function does not
 * know which values mean that to the venue, and accepts them: choose `min` and `max` that exclude
 * them.
 */
export function getRangeChecks(range: {
  offset: number;
  type: 'u8' | 'u16' | 'u32' | 'u64' | 'u128';
  min: bigint;
  max: bigint;
}): DataCheck[] {
  const { offset, type, min, max } = range;
  assertIntegers({ offset }, [0, MAX_U16]);
  assertOneOf({ type }, Object.keys(BYTE_LENGTH));
  assertIntegers({ min, max }, [0n, highestOf(type)]);
  if (min > max) throw new ScopedSignerError('INVALID_INPUT', `min is ${min}, above max ${max}`);
  return [
    { offset, type, comparison: '>=', value: min },
    { offset, type, comparison: '<=', value: max },
  ];
}
