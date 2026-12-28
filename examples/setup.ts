/**
 * Everything the quick start leaves to you, here for a chain inside this process: throwaway keys, a
 * new market of two test tokens, and the deployed programs. On mainnet `owner` is a hardware wallet
 * and `rpc` comes from `createSolanaRpc`.
 */
import {
  type Address,
  generateKeyPairSigner,
  type Instruction,
  lamports,
  type Signature,
} from '@solana/kit';
import * as squads from '@sqds/smart-account-core';
import { createChain, SOL } from '../test/support/chain.ts';
import { createMarket, createMint, setTokens } from '../test/support/market.ts';

const chain = await createChain();
export const { rpc } = chain;
export const owner = await generateKeyPairSigner();
export const bot = await generateKeyPairSigner();
for (const { address } of [owner, bot]) chain.svm.airdrop(address, lamports(10n * SOL));

const mintOptions = { authority: owner.address, decimals: 6 };
const baseMint = await createMint(chain, mintOptions);
const quoteMint = await createMint(chain, mintOptions);
export const marketAddress = await createMarket(chain, { payer: owner, baseMint, quoteMint });
/** Unix seconds. */
export const now = chain.svm.getClock().unixTimestamp;

export async function fundVault(vault: Address): Promise<void> {
  chain.svm.airdrop(vault, lamports(SOL / 100n));
  for (const mint of [baseMint, quoteMint]) {
    await setTokens(chain, { owner: vault, mint, amount: 100_000_000n });
  }
}

export async function submit(
  feePayer: squads.SendSigner & { address: Address },
  instructions: readonly Instruction[],
): Promise<Signature> {
  const outcome = await squads.send(rpc, { feePayer, instructions });
  if (outcome.status !== 'confirmed') throw new Error(JSON.stringify(outcome));
  return outcome.signature;
}
