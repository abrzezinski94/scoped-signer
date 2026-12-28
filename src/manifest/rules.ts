import { concat, readInteger, SYSTEM_PROGRAM, u32 } from '../codec.ts';
import { assertIntegers, MAX_U16, MAX_U64 } from '../errors.ts';
import type { DataCheck, InstructionRule } from '../rule.ts';
import { deriveTokenAccount, getRangeChecks, TOKEN_PROGRAM } from '../venue.ts';
import {
  BATCH_UPDATE,
  MAX_ORDERS,
  type ManifestTarget,
  MIN_REVERSE_SPREAD,
  REVERSE_TIGHT,
  WITHDRAW,
} from './instructions.ts';
import { MANIFEST_PROGRAM, type ManifestMarket } from './market.ts';
import { MANTISSA_STEP, type MantissaBand, type PriceBand, toMantissaBand } from './price.ts';

/*
 * Batch update data. Pinning every count and option in front of a price keeps the offsets fixed.
 *
 *   orders:  0 tag, 1 trader hint, 2 cancel count u32, 6 order count u32, 10 + 19 * i order
 *   order:   0 base atoms u64, 8 mantissa u32, 12 exponent i8, 13 is bid, 14 spread u32, 18 type
 *   cancel:  0 tag, 1 trader hint, 2 cancel count u32, 6 number u64, 14 has a hint, 15 hint u32,
 *            19 order count u32
 */
const FIRST_ORDER = 10;
const ORDER_LENGTH = 19;
/** The upper three mantissa bytes and the exponent byte, compared as one u32. */
const PRICE = 9;
const SPREAD = 14;
const ORDER_TYPE = 18;

/**
 * Exactly `orderCount` ReverseTight orders inside the band, and no cancel. All have the same
 * `reverseSpread`, which limits what rounding costs to 1e8 / reverseSpread quote atoms for each
 * order. Give every placement rule of the policy, and every policy for the market, the same one: only
 * `getLossBound` checks that, for the rules it gets. With two, a large order can refill a small one
 * again and again, and rounding can take more than the bound.
 */
export function getPlaceReverseOrdersRule(
  input: ManifestTarget & {
    priceBand: PriceBand;
    orderCount: number;
    maxBaseAtomsPerOrder: bigint;
    /** In units of 1e-8: 25_600 is 0.0256%. */
    reverseSpread: number;
  },
): InstructionRule {
  const { market, priceBand, orderCount, maxBaseAtomsPerOrder, reverseSpread } = input;
  assertIntegers({ orderCount }, [1, MAX_ORDERS]);
  assertIntegers({ maxBaseAtomsPerOrder }, [1n, MAX_U64]);
  assertIntegers({ reverseSpread }, [MIN_REVERSE_SPREAD, MAX_U16]);
  const { exponent, min, max } = toMantissaBand(market, priceBand);
  // The u32 at PRICE is the upper three mantissa bytes below the exponent byte. Both limits have the
  // same exponent byte, so two comparisons pin the exponent and bound the price.
  const word = (mantissa: bigint) => (BigInt(exponent & 0xff) << 24n) + mantissa / MANTISSA_STEP;
  const orderChecks = (order: number): DataCheck[] => [
    { offset: order, type: 'u64', comparison: '<=', value: maxBaseAtomsPerOrder },
    ...getRangeChecks({ offset: order + PRICE, type: 'u32', min: word(min), max: word(max) }),
    { offset: order + SPREAD, type: 'u32', comparison: '==', value: BigInt(reverseSpread) },
    { offset: order + ORDER_TYPE, type: 'u8', comparison: '==', value: BigInt(REVERSE_TIGHT) },
  ];
  const header = concat(BATCH_UPDATE, u32(0), u32(orderCount));
  const orderOffsets = Array.from({ length: orderCount }, (_, i) => FIRST_ORDER + ORDER_LENGTH * i);
  const rule = ruleFor(input, [
    { offset: 0, type: 'bytes', comparison: '==', value: header },
    ...orderOffsets.flatMap(orderChecks),
  ]);
  // An order that fills a global order gets its maker's deposit, which hides the placement fee from
  // the allowance. So both places where Manifest looks for a global account must hold none.
  const noGlobals = [4, 9].map((index) => ({ index, allowed: [SYSTEM_PROGRAM] }));
  return { ...rule, accounts: [...rule.accounts, ...noGlobals] };
}

/**
 * What the rules of `getPlaceReverseOrdersRule` for this market allow, read from the checks of
 * their first order: all orders of a rule have the same. Other rules are left out.
 */
export function readPlacements(
  rules: readonly InstructionRule[],
  market: ManifestMarket,
): { orderCount: number; reverseSpread: number; band: MantissaBand }[] {
  return rules.flatMap(({ programAddress, accounts, data }) => {
    const isForMarket = accounts.some((a) => a.index === 1 && a.allowed.includes(market.address));
    if (programAddress !== MANIFEST_PROGRAM || !isForMarket) return [];
    const valueAt = (at: number, comparison: DataCheck['comparison']) =>
      data.find((check) => check.offset === at && check.comparison === comparison)?.value;
    const header = valueAt(0, '==');
    const lowest = valueAt(FIRST_ORDER + PRICE, '>=');
    const highest = valueAt(FIRST_ORDER + PRICE, '<=');
    const spread = valueAt(FIRST_ORDER + SPREAD, '==');
    if (typeof header !== 'object' || typeof lowest !== 'bigint') return [];
    if (typeof highest !== 'bigint' || typeof spread !== 'bigint') return [];
    const orderCount = Number(readInteger(header, { offset: 6, length: 4 }));
    const exponent = Number(BigInt.asIntN(8, lowest >> 24n));
    const min = BigInt.asUintN(24, lowest) * MANTISSA_STEP;
    const max = (BigInt.asUintN(24, highest) + 1n) * MANTISSA_STEP - 1n;
    return { orderCount, reverseSpread: Number(spread), band: { exponent, min, max } };
  });
}

/**
 * Exactly one cancel and no order. It always has a hint, whose length would otherwise move the order
 * count. Never keep global orders for this vault on this market: a thief who cancels one gets the
 * vault its prepaid fee back, and with it one more placement.
 */
export const getCancelOrderRule = (input: ManifestTarget): InstructionRule =>
  ruleFor(input, [
    { offset: 0, type: 'bytes', comparison: '==', value: concat(BATCH_UPDATE, u32(1)) },
    { offset: 14, type: 'u8', comparison: '==', value: 1n },
    { offset: 19, type: 'u32', comparison: '==', value: 0n },
  ]);

/** Any amount, but only into the vault's own associated token accounts. */
export async function getWithdrawRuleAsync(input: ManifestTarget): Promise<InstructionRule> {
  const { baseMint, quoteMint } = input.market;
  const mints = [baseMint, quoteMint];
  const allowed = await Promise.all(
    mints.map((mint) =>
      deriveTokenAccount({ owner: input.vault, mint, tokenProgram: TOKEN_PROGRAM }),
    ),
  );
  const rule = ruleFor(input, [{ offset: 0, type: 'bytes', comparison: '==', value: WITHDRAW }]);
  return { ...rule, accounts: [...rule.accounts, { index: 2, allowed }] };
}

const ruleFor = (
  { vault, market }: ManifestTarget,
  data: readonly DataCheck[],
): InstructionRule => ({
  programAddress: MANIFEST_PROGRAM,
  accounts: [
    { index: 0, allowed: [vault] },
    { index: 1, allowed: [market.address] },
  ],
  data,
});
