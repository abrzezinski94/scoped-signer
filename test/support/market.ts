/** Creates Manifest markets and reads the orders and the seat of one trader. */
import {
  type Address,
  address,
  generateKeyPairSigner,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Instruction,
  type TransactionSigner,
} from '@solana/kit';
import {
  AccountState,
  findAssociatedTokenPda,
  getMintEncoder,
  getTokenDecoder,
  getTokenEncoder,
  TOKEN_PROGRAM_ADDRESS,
} from '@solana-program/token';
import { PROGRAMS } from '../../scripts/programs.ts';
import { type Chain, mustSend, SYSTEM_PROGRAM, setAccount } from './chain.ts';
import { concat, pays, readonly, u8, u64, writable } from './squads.ts';

export const MANIFEST = PROGRAMS.manifest.programAddress;
export const TOKEN_2022 = address('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
const NIL = 0xffff_ffff;
const HEADER = 256;

export async function createMint(
  { svm }: Chain,
  input: { authority: Address; decimals: number; tokenProgram?: Address },
) {
  const { address: mint } = await generateKeyPairSigner();
  const { authority, decimals, tokenProgram = TOKEN_PROGRAM_ADDRESS } = input;
  const fields = { mintAuthority: authority, supply: 0n, decimals, isInitialized: true };
  const data = getMintEncoder().encode({ ...fields, freezeAuthority: null });
  setAccount(svm, {
    address: mint,
    programAddress: tokenProgram,
    data: new Uint8Array(data),
  });
  return mint;
}

export async function tokenAccountOf(
  owner: Address,
  mint: Address,
  tokenProgram: Address = TOKEN_PROGRAM_ADDRESS,
): Promise<Address> {
  const [found] = await findAssociatedTokenPda({ owner, mint, tokenProgram });
  return found;
}

export async function setTokens(
  { svm }: Chain,
  input: { owner: Address; mint: Address; amount: bigint; tokenProgram?: Address },
): Promise<void> {
  const { owner, mint, amount, tokenProgram = TOKEN_PROGRAM_ADDRESS } = input;
  const data = getTokenEncoder().encode({
    mint,
    owner,
    amount,
    delegate: null,
    state: AccountState.Initialized,
    isNative: null,
    delegatedAmount: 0n,
    closeAuthority: null,
  });
  setAccount(svm, {
    address: await tokenAccountOf(owner, mint, tokenProgram),
    programAddress: tokenProgram,
    data: new Uint8Array(data),
  });
}

export async function tokensOf(
  { svm }: Chain,
  ...holding: Parameters<typeof tokenAccountOf>
): Promise<bigint> {
  const account = svm.getAccount(await tokenAccountOf(...holding));
  return account.exists ? getTokenDecoder().decode(account.data).amount : 0n;
}

async function derive(name: string, ...keys: Address[]): Promise<Address> {
  const seeds = [name, ...keys.map((key) => getAddressEncoder().encode(key))];
  return (await getProgramDerivedAddress({ programAddress: MANIFEST, seeds }))[0];
}

export async function createMarket(
  chain: Chain,
  input: { payer: TransactionSigner; baseMint: Address; quoteMint: Address },
): Promise<Address> {
  const { payer, baseMint, quoteMint } = input;
  const { address: market } = await generateKeyPairSigner();
  setAccount(chain.svm, {
    address: market,
    programAddress: MANIFEST,
    data: new Uint8Array(HEADER),
  });
  const createMarketInstruction: Instruction = {
    programAddress: MANIFEST,
    accounts: [
      pays(payer),
      writable(market),
      readonly(SYSTEM_PROGRAM),
      readonly(baseMint),
      readonly(quoteMint),
      writable(await derive('vault', market, baseMint)),
      writable(await derive('vault', market, quoteMint)),
      readonly(TOKEN_PROGRAM_ADDRESS),
      readonly(TOKEN_2022),
    ],
    data: new Uint8Array([0]),
  };
  await mustSend(chain, { payer }, [createMarketInstruction]);
  return market;
}

/** Backs global orders of `trader`, and returns the accounts that fill such orders on a market. */
export async function openGlobal(
  chain: Chain,
  input: { trader: TransactionSigner; mint: Address; market: Address },
) {
  const { trader, mint, market } = input;
  const global = writable(await derive('global', mint));
  const globalVault = writable(await derive('global-vault', mint));
  const tokens = writable(await tokenAccountOf(trader.address, mint));
  const [system, tokenProgram] = [readonly(SYSTEM_PROGRAM), readonly(TOKEN_PROGRAM_ADDRESS)];
  const asTrader = (accounts: Instruction['accounts'], data: Uint8Array): Instruction => ({
    programAddress: MANIFEST,
    accounts: [pays(trader), global, ...(accounts ?? [])],
    data,
  });
  await mustSend(chain, { payer: trader }, [
    asTrader([system, readonly(mint), globalVault, tokenProgram], u8(7)), // create
    asTrader([system], u8(8)), // add trader
    asTrader([readonly(mint), globalVault, tokens, tokenProgram], concat(u8(9), u64(1_000_000))),
  ]);
  const marketVault = writable(await derive('vault', market, mint));
  return [readonly(mint), global, globalVault, marketVault, tokenProgram];
}

export interface RestingOrder {
  /** Offset of its block behind the header. */
  index: number;
  sequenceNumber: bigint;
  isBid: boolean;
  baseAtoms: bigint;
  /** quote atoms per base atom, times 10^18 */
  price: bigint;
}
export interface TraderView {
  orders: RestingOrder[];
  seat: { base: bigint; quote: bigint } | null;
  freeBlocks: number;
}

export function readMarket({ svm }: Chain, market: Address, trader: Address): TraderView {
  const account = svm.getAccount(market);
  if (!account.exists) throw new Error(`market ${market} does not exist`);
  const data = Buffer.from(account.data);
  const blocks = data.subarray(HEADER);
  const traverse = (index: number): number[] =>
    index === NIL
      ? []
      : [
          index,
          ...traverse(blocks.readUInt32LE(index)),
          ...traverse(blocks.readUInt32LE(index + 4)),
        ];
  const traderBytes = getAddressEncoder().encode(trader);
  const seat = traverse(data.readUInt32LE(172)).find((index) =>
    blocks.subarray(index + 16, index + 48).equals(new Uint8Array(traderBytes)),
  );
  const ordersOf = (root: number, isBid: boolean): RestingOrder[] =>
    traverse(root)
      .filter((index) => blocks.readUInt32LE(index + 48) === seat)
      .map((index) => ({
        index,
        price: blocks.readBigUInt64LE(index + 16) + (blocks.readBigUInt64LE(index + 24) << 64n),
        baseAtoms: blocks.readBigUInt64LE(index + 32),
        sequenceNumber: blocks.readBigUInt64LE(index + 40),
        isBid,
      }));
  let freeBlocks = 0;
  for (let i = data.readUInt32LE(176); i !== NIL; i = blocks.readUInt32LE(i)) freeBlocks += 1;
  return {
    orders: [...ordersOf(data.readUInt32LE(156), true), ...ordersOf(data.readUInt32LE(164), false)],
    seat:
      seat === undefined
        ? null
        : { base: blocks.readBigUInt64LE(seat + 48), quote: blocks.readBigUInt64LE(seat + 56) },
    freeBlocks,
  };
}
