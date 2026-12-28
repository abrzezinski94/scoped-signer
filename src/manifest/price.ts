import { MAX_U32, ScopedSignerError } from '../errors.ts';
import type { ManifestMarket } from './market.ts';

/**
 * Whole quote tokens per whole base token, as decimals such as "0.9985". The policy compares in
 * steps of 256 mantissa units, so both limits move inwards, by less than a millionth of `max` at
 * usual prices. An order exactly at a limit can be refused.
 */
export interface PriceBand {
  min: string;
  max: string;
}

/** Manifest's price is mantissa * 10^exponent, in quote atoms per base atom. */
export interface MantissaBand {
  exponent: number;
  min: bigint;
  max: bigint;
}

const MIN_EXPONENT = -18;
/** Manifest refuses a larger exponent for ReverseTight orders. */
const MAX_EXPONENT = 0;
/** The rule on chain does not see the lowest byte of a mantissa. */
export const MANTISSA_STEP = 256n;

export function toMantissa(
  price: string,
  scale: { name: string; market: ManifestMarket; exponent: number; rounding: 'down' | 'up' },
): bigint {
  // A number would be turned into a string, perhaps after it lost digits.
  const text = typeof price === 'string' ? price : '';
  const [, whole, fraction = ''] = /^(\d{1,40})(?:\.(\d{1,40}))?$/.exec(text) ?? [];
  if (whole === undefined) {
    const message = `${scale.name} is "${price}", expected a decimal string like "0.9985"`;
    throw new ScopedSignerError('INVALID_INPUT', message);
  }
  const { baseDecimals, quoteDecimals } = scale.market;
  const power = quoteDecimals - baseDecimals - fraction.length - scale.exponent;
  const digits = BigInt(whole + fraction);
  if (power >= 0) return digits * 10n ** BigInt(power);
  const divisor = 10n ** BigInt(-power);
  return (scale.rounding === 'down' ? digits : digits + divisor - 1n) / divisor;
}

/** Takes the smallest exponent that lets `max` fit into u32, and rounds the band inwards. */
export function toMantissaBand(market: ManifestMarket, priceBand: PriceBand): MantissaBand {
  let exponent = MIN_EXPONENT;
  const mantissaOf = (limit: 'min' | 'max', rounding: 'down' | 'up') =>
    toMantissa(priceBand[limit], { name: `priceBand.${limit}`, market, exponent, rounding });
  while (mantissaOf('max', 'down') > MAX_U32) exponent += 1;
  const lowest = mantissaOf('min', 'up');
  const min = ((lowest + MANTISSA_STEP - 1n) / MANTISSA_STEP) * MANTISSA_STEP;
  const max = ((mantissaOf('max', 'down') + 1n) / MANTISSA_STEP) * MANTISSA_STEP - 1n;
  if (exponent > MAX_EXPONENT || min === 0n || min > max) {
    const range = `priceBand is ${priceBand.min} to ${priceBand.max}`;
    throw new ScopedSignerError('INVALID_INPUT', `${range}, which is empty or not representable`);
  }
  return { exponent, min, max };
}
