import { isAddress } from '@solana/kit';

export type ScopedSignerErrorCode =
  | 'INVALID_INPUT'
  | 'NO_MATCHING_RULE'
  | 'ACCOUNT_NOT_FOUND'
  | 'UNSUPPORTED_MARKET'
  | 'VERIFICATION_FAILED';

export class ScopedSignerError extends Error {
  override readonly name = 'ScopedSignerError';
  readonly code: ScopedSignerErrorCode;

  constructor(code: ScopedSignerErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export const MAX_U16 = 0xffff;
export const MAX_U32 = 0xffff_ffff;
export const MAX_U64 = 2n ** 64n - 1n;
export const MAX_I64 = 2n ** 63n - 1n;

/** Checks every field, named by its key, for the type of the inclusive limits and their range. */
export function assertIntegers<T extends bigint | number>(
  fields: Record<string, T>,
  [min, max]: readonly [T, T],
): void {
  const expected = typeof min === 'bigint' ? 'a bigint' : 'an integer';
  for (const [field, value] of Object.entries(fields)) {
    const isExact = typeof value === 'bigint' || Number.isSafeInteger(value);
    if (typeof value !== typeof min || !isExact || value < min || value > max) {
      const message = `${field} is ${value}, expected ${expected} from ${min} to ${max}`;
      throw new ScopedSignerError('INVALID_INPUT', message);
    }
  }
}

/** For input that TypeScript did not check. */
export function assertAddresses(fields: Record<string, unknown>): void {
  for (const [field, value] of Object.entries(fields)) {
    const message = `${field} is ${value}, expected an address`;
    if (typeof value !== 'string' || !isAddress(value)) {
      throw new ScopedSignerError('INVALID_INPUT', message);
    }
  }
}

export function assertOneOf(fields: Record<string, string>, allowed: readonly string[]): void {
  for (const [field, value] of Object.entries(fields)) {
    if (!allowed.includes(value)) {
      const message = `${field} is "${value}", expected ${allowed.join(' or ')}`;
      throw new ScopedSignerError('INVALID_INPUT', message);
    }
  }
}
