import {
  AccountRole,
  type Address,
  getProgramDerivedAddress,
  type Instruction,
  type ReadonlyUint8Array,
  type TransactionSigner,
} from '@solana/kit';
import { concat, key, NONE, SYSTEM_PROGRAM, some, u8, u32, u64, vector } from '../codec.ts';
import {
  assertIntegers,
  assertOneOf,
  MAX_U16,
  MAX_U32,
  MAX_U64,
  ScopedSignerError,
} from '../errors.ts';
import { deriveTokenAccount, TOKEN_PROGRAM } from '../venue.ts';
import { MANIFEST_PROGRAM, type ManifestMarket } from './market.ts';
import { type MantissaBand, type PriceBand, toMantissa, toMantissaBand } from './price.ts';

export interface ManifestTarget {
  vault: Address;
  market: ManifestMarket;
}
export interface ManifestAmount {
  token: 'base' | 'quote';
  atoms: bigint;
}
export interface ManifestReverseOrder {
  side: 'bid' | 'ask';
  price: string;
  baseAtoms: bigint;
}

/**
 * What Manifest charges the vault for each instruction that places reverse or global orders. Limit,
 * immediate-or-cancel and post-only orders have no such fee, so the SOL allowance cannot limit their
 * number. Hence there are none here.
 */
export const PLACEMENT_FEE_LAMPORTS = 5_000n;
export const MAX_ORDERS = 10;
export const REVERSE_TIGHT = 5;
/** In units of 1e-8. A lower one lets rounding cost more than 390,625 quote atoms for each order. */
export const MIN_REVERSE_SPREAD = 256;
const CLAIM_SEAT = u8(1);
const DEPOSIT = u8(2);
export const WITHDRAW = u8(3);
const EXPAND = u8(5);
/** Instruction tag 6 without a trader hint. A hint would move everything behind it. */
export const BATCH_UPDATE = concat(u8(6), NONE);

/**
 * `priceBand` and `reverseSpread` are those of the rule, and `orders` has exactly its `orderCount`
 * entries. After a fill each order comes back on the other side, better by `reverseSpread`.
 */
export function getPlaceReverseOrdersInstruction(
  input: ManifestTarget & {
    priceBand: PriceBand;
    /** In units of 1e-8: 25_600 is 0.0256%. */
    reverseSpread: number;
    orders: readonly ManifestReverseOrder[];
  },
): Instruction {
  const { vault, market, priceBand, reverseSpread, orders } = input;
  assertIntegers({ reverseSpread }, [MIN_REVERSE_SPREAD, MAX_U16]);
  assertIntegers({ 'orders.length': orders.length }, [1, MAX_ORDERS]);
  const band = toMantissaBand(market, priceBand);
  const encodedOrders = orders.map((order, i) =>
    encodeOrder(order, { name: `orders[${i}]`, market, priceBand, reverseSpread, band }),
  );
  const noCancels = u32(0);
  const data = concat(BATCH_UPDATE, noCancels, vector(encodedOrders));
  const instruction = marketInstruction({ trader: signerOf(vault), market, data });
  return { ...instruction, accounts: [...instruction.accounts, ...withoutGlobals(market)] };
}

/**
 * Behind its three accounts Manifest reads two optional groups of five: a mint, its global account
 * and three more. It skips a group whose second account is no global account.
 */
function withoutGlobals({ baseMint }: ManifestMarket) {
  const mint = { address: baseMint, role: AccountRole.READONLY };
  const none = { address: SYSTEM_PROGRAM, role: AccountRole.READONLY };
  return [mint, none, none, none, none, mint, none];
}

function encodeOrder(
  { side, price, baseAtoms }: ManifestReverseOrder,
  input: {
    name: string;
    market: ManifestMarket;
    priceBand: PriceBand;
    reverseSpread: number;
    band: MantissaBand;
  },
): Uint8Array {
  const { name, market, priceBand, reverseSpread, band } = input;
  const { exponent, min, max } = band;
  assertOneOf({ [`${name}.side`]: side }, ['bid', 'ask']);
  assertIntegers({ [`${name}.baseAtoms`]: baseAtoms }, [1n, MAX_U64]);
  const rounding = side === 'bid' ? 'down' : 'up';
  const mantissa = toMantissa(price, { name: `${name}.price`, market, exponent, rounding });
  if (mantissa < min || mantissa > max) {
    const range = `${priceBand.min} to ${priceBand.max}, rounded inwards`;
    const message = `${name}.price is ${price}, expected ${range}`;
    throw new ScopedSignerError('INVALID_INPUT', message);
  }
  return concat(
    concat(u64(baseAtoms), u32(mantissa), u8(exponent & 0xff), u8(side === 'bid' ? 1 : 0)),
    concat(u32(reverseSpread), u8(REVERSE_TIGHT)),
  );
}

/**
 * `orderIndex` is where the order is: the offset of its 80-byte block in the market account, less
 * the 256 bytes of the header. With null, or with a wrong one, Manifest searches all orders of the
 * market, and a stranger can rest so many that the search runs out of compute units.
 */
export function getCancelOrderInstruction(
  input: ManifestTarget & { sequenceNumber: bigint; orderIndex: number | null },
): Instruction {
  const { vault, market, sequenceNumber } = input;
  const orderIndex = input.orderIndex === null ? MAX_U32 : input.orderIndex;
  assertIntegers({ sequenceNumber }, [0n, MAX_U64]);
  assertIntegers({ orderIndex }, [0, MAX_U32]);
  const cancel = concat(u64(sequenceNumber), some(u32(orderIndex)));
  const noOrders = u32(0);
  const data = concat(BATCH_UPDATE, vector([cancel]), noOrders);
  return marketInstruction({ trader: signerOf(vault), market, data });
}

export const getClaimSeatInstruction = ({ vault, market }: ManifestTarget): Instruction =>
  marketInstruction({ trader: signerOf(vault), market, data: CLAIM_SEAT });

/**
 * Send it in front of every placement. An order takes a free block, and Manifest then lets the
 * vault buy one if fewer than five are left. The SOL allowance refuses that only while less than
 * the rent of a block and the fee is left of it, 211,000 lamports on 26 December 2026. Otherwise
 * the vault pays, and the allowance for many placements is gone. So ask for five more than the
 * number of orders. The payer pays the rent, and anyone can make them pay again by filling free
 * blocks.
 */
export function getExpandMarketInstruction(input: {
  payer: TransactionSigner;
  market: ManifestMarket;
  freeBlocks: number;
}): Instruction {
  const { payer, market, freeBlocks } = input;
  assertIntegers({ freeBlocks }, [1, MAX_U32]);
  const trader = { ...signerOf(payer.address), signer: payer };
  return marketInstruction({ trader, market, data: concat(EXPAND, u32(freeBlocks)) });
}

const signerOf = (account: Address) =>
  ({ address: account, role: AccountRole.WRITABLE_SIGNER }) as const;

const marketInstruction = (input: {
  trader: ReturnType<typeof signerOf>;
  market: ManifestMarket;
  data: ReadonlyUint8Array;
}) => ({
  programAddress: MANIFEST_PROGRAM,
  accounts: [
    input.trader,
    { address: input.market.address, role: AccountRole.WRITABLE },
    { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
  ],
  data: input.data,
});

export const getDepositInstructionAsync = (
  input: ManifestTarget & ManifestAmount,
): Promise<Instruction> => transferInstruction({ ...input, tag: DEPOSIT });

export const getWithdrawInstructionAsync = (
  input: ManifestTarget & ManifestAmount,
): Promise<Instruction> => transferInstruction({ ...input, tag: WITHDRAW });

async function transferInstruction({
  vault,
  market,
  token,
  atoms,
  tag,
}: ManifestTarget & ManifestAmount & { tag: ReadonlyUint8Array }): Promise<Instruction> {
  assertOneOf({ token }, ['base', 'quote']);
  assertIntegers({ atoms }, [1n, MAX_U64]);
  const mint = token === 'base' ? market.baseMint : market.quoteMint;
  const seeds = ['vault', key(market.address), key(mint)];
  const [marketVault] = await getProgramDerivedAddress({ programAddress: MANIFEST_PROGRAM, seeds });
  return {
    programAddress: MANIFEST_PROGRAM,
    accounts: [
      signerOf(vault),
      { address: market.address, role: AccountRole.WRITABLE },
      {
        address: await deriveTokenAccount({ owner: vault, mint, tokenProgram: TOKEN_PROGRAM }),
        role: AccountRole.WRITABLE,
      },
      { address: marketVault, role: AccountRole.WRITABLE },
      { address: TOKEN_PROGRAM, role: AccountRole.READONLY },
      { address: mint, role: AccountRole.READONLY },
    ],
    data: concat(tag, u64(atoms), NONE),
  };
}
