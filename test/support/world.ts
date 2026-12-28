/** A funded smart account on a fresh market, limited bot and watchdog keys, and a thief with own funds. */
import type { Address, Instruction } from '@solana/kit';
import * as scoped from '../../src/index.ts';
import * as manifest from '../../src/manifest/index.ts';
import { createScopedAccount } from './account.ts';
import { createChain, fundedSigner, mustSend, send } from './chain.ts';
import { createMarket, createMint, readMarket, setTokens, tokensOf } from './market.ts';

export const PRICE_BAND = { min: '0.998', max: '1.002' };
export const PERIOD_SECONDS = 3_600n;

export interface WorldOptions {
  baseDecimals?: number;
  quoteDecimals?: number;
  priceBand?: manifest.PriceBand;
  orderCount?: number;
  maxBaseAtomsPerOrder?: bigint;
  reverseSpread?: number;
  placementsPerPeriod?: bigint;
  deposit?: { base: bigint; quote: bigint };
  /** Bought by the thief in advance. */
  freeBlocks?: number;
}
export type World = Awaited<ReturnType<typeof createWorld>>;

export async function createWorld(options: WorldOptions = {}) {
  const chain = await createChain();
  const { svm, rpc } = chain;
  const account = await createScopedAccount(chain);
  const { owner, bot, thief, settings, vault, addPolicy, ownerRuns, limitBot } = account;
  const watchdog = await fundedSigner(svm);
  const {
    baseDecimals = 8,
    quoteDecimals = 8,
    deposit = { base: 1_000_000n, quote: 1_000_000n },
    freeBlocks = 60,
  } = options;
  const baseMint = await createMint(chain, { authority: thief.address, decimals: baseDecimals });
  const quoteMint = await createMint(chain, { authority: thief.address, decimals: quoteDecimals });
  const marketAddress = await createMarket(chain, { payer: thief, baseMint, quoteMint });
  const market = await manifest.fetchMarket(rpc, marketAddress);

  const target = { vault, market };
  const { priceBand = PRICE_BAND, reverseSpread = 10_000 } = options;
  const rules = [
    manifest.getCancelOrderRule(target),
    manifest.getPlaceReverseOrdersRule({
      ...target,
      priceBand,
      orderCount: options.orderCount ?? 6,
      maxBaseAtomsPerOrder: options.maxBaseAtomsPerOrder ?? 500_000n,
      reverseSpread,
    }),
  ];
  const allowanceOf = (placements: bigint) => ({
    lamports: placements * manifest.PLACEMENT_FEE_LAMPORTS,
    periodSeconds: PERIOD_SECONDS,
  });
  const botConfig: scoped.PolicyConfig = {
    vaultIndex: 0,
    signer: bot.address,
    rules,
    solAllowance: allowanceOf(options.placementsPerPeriod ?? 20n),
    expiresAt: null,
  };
  const watchdogConfig: scoped.PolicyConfig = {
    vaultIndex: 0,
    signer: watchdog.address,
    rules: [manifest.getCancelOrderRule(target), await manifest.getWithdrawRuleAsync(target)],
    solAllowance: { lamports: 1n, periodSeconds: PERIOD_SECONDS },
    expiresAt: null,
  };
  const policies = { bot: await addPolicy(botConfig), watchdog: await addPolicy(watchdogConfig) };
  const [botPolicy, watchdogPolicy] = [policies.bot.address, policies.watchdog.address];

  for (const mint of [baseMint, quoteMint]) {
    await setTokens(chain, { owner: thief.address, mint, amount: 10n ** 15n });
  }
  await setTokens(chain, { owner: vault, mint: baseMint, amount: deposit.base });
  await setTokens(chain, { owner: vault, mint: quoteMint, amount: deposit.quote });

  const thiefTarget = { vault: thief.address, market };
  await mustSend(chain, { payer: thief }, [
    ...(freeBlocks > 0
      ? [manifest.getExpandMarketInstruction({ payer: thief, market, freeBlocks })]
      : []),
    manifest.getClaimSeatInstruction(thiefTarget),
    await manifest.getDepositInstructionAsync({ ...thiefTarget, token: 'base', atoms: 10n ** 14n }),
    await manifest.getDepositInstructionAsync({
      ...thiefTarget,
      token: 'quote',
      atoms: 10n ** 14n,
    }),
  ]);
  const opened = await ownerRuns([
    manifest.getClaimSeatInstruction(target),
    await manifest.getDepositInstructionAsync({ ...target, token: 'base', atoms: deposit.base }),
    await manifest.getDepositInstructionAsync({ ...target, token: 'quote', atoms: deposit.quote }),
  ]);
  if (opened.error) throw new Error(`${opened.error}\n${opened.logs.join('\n')}`);

  const signers = { bot, watchdog };
  const execute = (key: keyof typeof signers, instructions: readonly Instruction[]) =>
    scoped.getExecutePolicyInstructionAsync({
      policy: policies[key],
      signer: signers[key],
      instructions,
    });
  return {
    chain,
    svm,
    rpc,
    owner,
    bot,
    watchdog,
    thief,
    market,
    settings,
    vault,
    target,
    thiefTarget,
    priceBand,
    botConfig,
    watchdogConfig,
    policies,
    botPolicy,
    watchdogPolicy,
    addPolicy,
    ownerRuns,
    limitBot,
    execute,
    baseMint,
    quoteMint,
    view: (trader: Address = vault) => readMarket(chain, marketAddress, trader),
    tokens: async (holder: Address) => ({
      base: await tokensOf(chain, holder, baseMint),
      quote: await tokensOf(chain, holder, quoteMint),
    }),
    /** Tokens in the vault, on the seat and locked in orders. */
    holdings: async () => {
      const { orders, seat } = readMarket(chain, marketAddress, vault);
      const locked = { base: 0n, quote: 0n };
      for (const { isBid, baseAtoms, price } of orders) {
        if (isBid) locked.quote += (baseAtoms * price + 10n ** 18n - 1n) / 10n ** 18n;
        else locked.base += baseAtoms;
      }
      const base = await tokensOf(chain, vault, baseMint);
      const quote = await tokensOf(chain, vault, quoteMint);
      return {
        base: base + locked.base + (seat?.base ?? 0n),
        quote: quote + locked.quote + (seat?.quote ?? 0n),
      };
    },
    place: (orders: readonly manifest.ManifestReverseOrder[]) =>
      manifest.getPlaceReverseOrdersInstruction({ ...target, priceBand, reverseSpread, orders }),
    cancels: (trader: Address = vault) =>
      readMarket(chain, marketAddress, trader).orders.map(({ sequenceNumber }) =>
        manifest.getCancelOrderInstruction({
          vault: trader,
          market,
          sequenceNumber,
          orderIndex: null,
        }),
      ),
    botSends: async (instructions: readonly Instruction[]) =>
      send(chain, { payer: bot }, [await execute('bot', instructions)]),
  };
}

/** Three bids and three asks around 1, 1 to 5 basis points away. */
export function ladder(baseAtoms = 100_000n): manifest.ManifestReverseOrder[] {
  const bids = ['0.9999', '0.9998', '0.9995'];
  const asks = ['1.0001', '1.0002', '1.0005'];
  return [
    ...bids.map((price) => ({ side: 'bid' as const, price, baseAtoms })),
    ...asks.map((price) => ({ side: 'ask' as const, price, baseAtoms })),
  ];
}
