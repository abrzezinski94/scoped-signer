import { assertIntegers, MAX_U32, MAX_U64, ScopedSignerError } from '../errors.ts';
import type { InstructionRule } from '../rule.ts';
import type { ManifestMarket } from './market.ts';
import { toMantissa } from './price.ts';
import { readPlacements } from './rules.ts';

/**
 * The most a thief with the bot key can take in one period, in quote atoms, while the fair price
 * stands still. It holds for one policy with the rules of this library, and takes the orders, bands
 * and spread from them. With two spreads a large order can refill a tiny one again and again, and
 * rounding can take more than this, so it refuses those. docs/security.md says what it does not
 * cover. The deposit is what `baseAtoms` and `quoteAtoms` are worth together at the fair price. The
 * loss is rounded up and never more than the deposit rounded up; the returned deposit is rounded
 * down.
 */
export function getLossBound(input: {
  market: ManifestMarket;
  /** All rules of the policy. */
  rules: readonly InstructionRule[];
  /** Whole quote tokens per whole base token. */
  fairPrice: string;
  /** The SOL allowance divided by `PLACEMENT_FEE_LAMPORTS`. */
  placementsPerPeriod: number;
  /** How many orders can be in the market when the period starts. */
  restingOrders: number;
  baseAtoms: bigint;
  quoteAtoms: bigint;
}): { lossQuoteAtoms: bigint; depositQuoteAtoms: bigint } {
  const { market, rules, placementsPerPeriod, restingOrders, baseAtoms, quoteAtoms } = input;
  assertIntegers({ placementsPerPeriod, restingOrders }, [0, MAX_U32]);
  assertIntegers({ baseAtoms, quoteAtoms }, [0n, MAX_U64]);
  const placements = readPlacements(rules, market);
  const spreads = [...new Set(placements.map(({ reverseSpread }) => reverseSpread))];
  const [reverseSpread] = spreads;
  if (reverseSpread === undefined || spreads.length > 1) {
    const found = `the reverse spreads ${spreads.join(', ') || 'none'}`;
    const message = `rules place orders on this market with ${found}, expected one`;
    throw new ScopedSignerError('INVALID_INPUT', message);
  }
  // A price has up to 40 decimals, so this scale holds it exactly.
  const digits = 40 + Math.max(0, market.baseDecimals - market.quoteDecimals);
  const scale = { name: 'fairPrice', market, exponent: -digits, rounding: 'up' } as const;
  const fair = toMantissa(input.fairPrice, scale);
  if (fair === 0n) throw new ScopedSignerError('INVALID_INPUT', 'fairPrice is 0, expected more');

  const one = 10n ** BigInt(digits);
  const deposit = quoteAtoms + (baseAtoms * fair + one - 1n) / one;
  const trades = placements.flatMap(({ band }) => {
    const bandScale = 10n ** BigInt(digits + band.exponent);
    const [lowest, highest] = [band.min * bandScale, band.max * bandScale];
    return [Number(highest - fair) / Number(highest), Number(fair - lowest) / Number(fair)];
  });
  const worstTrade = Math.max(...trades);
  // Periods are fixed windows, so a thief can use the end of one and the start of the next.
  const orderCount = Math.max(...placements.map(({ orderCount }) => orderCount));
  const newOrders = 2 * placementsPerPeriod * orderCount;
  // deposit * (1 - (1 - worstTrade) ** (newOrders + 1)), without losing the digits of a tiny
  // worstTrade. The one more is the trade of the orders that rest already.
  const byPrices = -Number(deposit) * Math.expm1((newOrders + 1) * Math.log1p(-worstTrade));
  const byRounding = ((newOrders + restingOrders) * 1e8) / reverseSpread;
  // This is floating point. The last factor is far more than its error.
  const loss = BigInt(Math.ceil((byPrices + byRounding) * (1 + 1e-12)));
  return {
    lossQuoteAtoms: loss < deposit ? loss : deposit,
    depositQuoteAtoms: quoteAtoms + (baseAtoms * fair) / one,
  };
}
