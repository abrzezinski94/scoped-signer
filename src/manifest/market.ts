import {
  type Address,
  address,
  type GetAccountInfoApi,
  getAddressDecoder,
  parseBase64RpcAccount,
  type Rpc,
} from '@solana/kit';
import { hasType } from '../codec.ts';
import { ScopedSignerError } from '../errors.ts';
import type { ProgramBuild } from '../programs.ts';
import { TOKEN_PROGRAM } from '../venue.ts';

export const MANIFEST_PROGRAM = address('MNFSTqtC93rEfYHB6hF82sKdZpUDFWkViLByLd1k1Ms');
/** For `verifyPrograms`. On mainnet on 25 December 2026. */
export const MANIFEST_BUILD: ProgramBuild = {
  programAddress: MANIFEST_PROGRAM,
  slot: 479_472_220n,
  sha256: '454080a079294d3ced955fc749ebc64adb718d9c99a906391041eb4fc70ee8b5',
};
const MARKET = new Uint8Array([240, 175, 97, 143, 147, 159, 113, 67]);

export interface ManifestMarket {
  address: Address;
  baseMint: Address;
  quoteMint: Address;
  baseDecimals: number;
  quoteDecimals: number;
}

/** Refuses Token-2022 mints, whose extensions can move or block tokens. */
export async function fetchMarket(
  rpc: Rpc<GetAccountInfoApi>,
  marketAddress: Address,
): Promise<ManifestMarket> {
  const { data } = await fetchAccountOf(rpc, { address: marketAddress, program: MANIFEST_PROGRAM });
  // 0 type, 9 base decimals u8, 10 quote decimals u8, 16 base mint, 48 quote mint
  const [baseDecimals, quoteDecimals] = data.slice(9, 11);
  if (!hasType(data, MARKET) || baseDecimals === undefined || quoteDecimals === undefined) {
    throw new ScopedSignerError('UNSUPPORTED_MARKET', `${marketAddress} is not a Manifest market`);
  }
  const baseMint = getAddressDecoder().decode(data, 16);
  const quoteMint = getAddressDecoder().decode(data, 48);
  await fetchAccountOf(rpc, { address: baseMint, program: TOKEN_PROGRAM });
  await fetchAccountOf(rpc, { address: quoteMint, program: TOKEN_PROGRAM });
  return { address: marketAddress, baseMint, quoteMint, baseDecimals, quoteDecimals };
}

async function fetchAccountOf(
  rpc: Rpc<GetAccountInfoApi>,
  { address, program }: { address: Address; program: Address },
) {
  // Enough for the fields of a market. Its orders follow, often hundreds of kilobytes.
  const dataSlice = { offset: 0, length: 80 };
  const config = { commitment: 'confirmed', encoding: 'base64', dataSlice } as const;
  const { value } = await rpc.getAccountInfo(address, config).send();
  const account = parseBase64RpcAccount(address, value);
  if (!account.exists) throw new ScopedSignerError('ACCOUNT_NOT_FOUND', `${address} not found`);
  if (account.programAddress !== program) {
    const message = `${address} belongs to ${account.programAddress}, expected ${program}`;
    throw new ScopedSignerError('UNSUPPORTED_MARKET', message);
  }
  return account;
}
