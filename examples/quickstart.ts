import { assertAccountExists, fetchEncodedAccount } from '@solana/kit';
import * as squads from '@sqds/smart-account-core';
import * as scoped from 'scoped-signer';
import * as manifest from 'scoped-signer/manifest';
import { bot, fundVault, marketAddress, now, owner, rpc, submit } from './setup.ts';

// Everything you decide. The library has no defaults for it.
const control = {
  signers: [{ key: owner.address, permissions: ['initiate', 'vote', 'execute'] }],
  threshold: 1,
  timeLock: 0,
} as const;
const limits = {
  priceBand: { min: '0.999', max: '1.001' },
  orderCount: 2,
  reverseSpread: 25_600, // in units of 1e-8: 0.0256%
};
const placementsPerDay = 4; // of `orderCount` orders each
const days = 30; // until the policy expires
const expiresAt = now + BigInt(days) * 86_400n;
const deposit = { baseAtoms: 100_000_000n, quoteAtoms: 100_000_000n };
const maxLossPercent = 5n; // of the deposit, in a day

// Owner: create, verify, then fund.
const programConfig = await fetchEncodedAccount(rpc, await squads.deriveProgramConfig());
assertAccountExists(programConfig);
const creation = await squads.buildCreateAccount({
  programConfig: { data: programConfig.data },
  creator: owner,
  ...control,
});
const signature = await submit(owner, [creation.instruction]);
const settings = await squads.resolveCreatedAccount(rpc, signature, creation.candidates);
const vault = await squads.deriveVault(settings, 0);
const market = await manifest.fetchMarket(rpc, marketAddress);
const target = { vault, market };
const rules = [
  manifest.getCancelOrderRule(target),
  manifest.getPlaceReverseOrdersRule({ ...target, ...limits, maxBaseAtomsPerOrder: 50_000_000n }),
];
const { lossQuoteAtoms: loss, depositQuoteAtoms: worth } = manifest.getLossBound({
  market,
  rules,
  ...deposit,
  fairPrice: '1',
  placementsPerPeriod: placementsPerDay,
  // All of them, if none is cancelled until the policy expires.
  restingOrders: days * placementsPerDay * limits.orderCount,
});
if (loss * 100n > worth * maxLossPercent) {
  throw new Error(`A thief could take ${loss} of ${worth} a day, above ${maxLossPercent}%`);
}
const lamports = BigInt(placementsPerDay) * manifest.PLACEMENT_FEE_LAMPORTS;
const solAllowance = { lamports, periodSeconds: 86_400n };
const { action, policy } = await scoped.getCreatePolicyActionAsync({
  settings,
  rentCollector: owner.address, // has to sign the removal too
  policySeed: await scoped.fetchNextPolicySeed(rpc, settings),
  config: { vaultIndex: 0, signer: bot.address, rules, expiresAt, solAllowance },
});
await submit(owner, [
  scoped.getPolicyActionInstruction({ policy, action, signers: [owner], rentPayer: owner }),
]);
await scoped.verifySmartAccount(rpc, { settings, ...control, policies: [policy] });
await scoped.verifyPrograms(rpc, [manifest.MANIFEST_BUILD]);
// 0.01 SOL for the seat and the placement fees, and both tokens to its associated token accounts.
// Not audited: send only what you can lose. Check both mints and their decimals first. The band
// does not protect once the fair price leaves it. The SOL allowance does not cap token losses, and
// orders outlive the policy.
await fundVault(vault);
const deposits = await Promise.all([
  manifest.getDepositInstructionAsync({ ...target, token: 'base', atoms: deposit.baseAtoms }),
  manifest.getDepositInstructionAsync({ ...target, token: 'quote', atoms: deposit.quoteAtoms }),
]);
await submit(owner, [
  await squads.buildVaultTransaction({
    account: await squads.fetchAccount(rpc, settings),
    vaultIndex: 0,
    signers: [owner],
    instructions: [manifest.getClaimSeatInstruction(target), ...deposits],
  }),
]);

// Bot: its own key and the policy, which the owner stored as text. It is no secret.
const botPolicy = scoped.parsePolicy(scoped.stringifyPolicy(policy));
const baseAtoms = 50_000_000n;
const orders = [
  { side: 'bid', price: '0.9998', baseAtoms },
  { side: 'ask', price: '1.0002', baseAtoms },
] as const;
const placement = manifest.getPlaceReverseOrdersInstruction({ ...target, ...limits, orders });
const call = { policy: botPolicy, signer: bot, instructions: [placement] };
await submit(bot, [
  manifest.getExpandMarketInstruction({ payer: bot, market, freeBlocks: orders.length + 5 }),
  await scoped.getExecutePolicyInstructionAsync(call),
]);
console.log(`The bot key placed ${orders.length} orders for the vault ${vault}`);
