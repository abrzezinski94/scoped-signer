# scoped-signer

Give your bot a key that can only do what you allow.

Your bot needs a private key on some server. If that server gets hacked, whoever has the key has your
money. This library lets you hand out keys that can only do a few things. For example: it can trade
but not withdraw, or it can pay only these three wallets, up to 200 USDC a day.

The rules live on chain, in a [Squads][squads] smart account. Even if a hacker owns your server, the
Squads program refuses every call that breaks them. If you know Turnkey policies, it's that idea, but
on chain and with nobody else signing for you.

> [!WARNING]
> This is an experiment and it hasn't been audited yet, so start with money you can afford to lose.
> [What we checked, and what we didn't](docs/internal-review.md).

## How it works

1. You make a Squads smart account. Your money sits in its vault, and you stay the owner.
2. You pick rules for the bot's key: which program, which accounts, which amounts.
3. Your wallet approves the rules once. Then `verifySmartAccount` reads them back from the chain, so
   you know they are really there before you send any money.
4. The bot signs with its own key. If the call fits the rules and the allowance, it runs. If
   not, it fails.

You need TypeScript and `@solana/kit`. The library only builds instructions and checks accounts. It
never signs or sends anything for you.

## What you can do with it

| You want a key that can...                         | How                                                          |
| -------------------------------------------------- | ------------------------------------------------------------ |
| send tokens or SOL, but only to wallets you picked | built in                                                     |
| place and cancel orders on [Manifest][manifest]    | built in                                                     |
| pull the plug: cancel and move money to the vault  | built in, for Manifest                                       |
| do something in another program                    | [write your own rule](docs/adding-a-venue.md), from 25 lines |

Here is a key that can pay your team, at most 50 USDC at a time and 200 USDC a day:

```js
import { getTokenTransferRuleAsync } from 'scoped-signer/transfer';

// `vault` is the vault of your smart account, `recipients` are plain wallets.
const usdc = { vault, mint: USDC, tokenProgram: TOKEN_PROGRAM };
const rule = await getTokenTransferRuleAsync({ ...usdc, recipients, maxAtoms: 50_000_000n });
const tokenAllowances = [{ mint: USDC, atoms: 200_000_000n, periodSeconds: 86_400n }];
```

Put both into a policy, the way the [example](#example) below does it. Every policy also needs a
`solAllowance`; 1 lamport is fine if you only send tokens. If somebody steals this key, they can still
only pay your team. But they can do it too early and too often: up to the limit, every day, until you
remove the key or the vault is empty.

Two small print items. The limit resets once a day, so two days' worth can leave around the reset. And
give payouts [a policy of their own](docs/security.md#transfers-to-fixed-wallets), or the limit may
not hold.

## So what can a thief do?

Say someone steals the key of a trading bot set up like the example below:

| They try to...                         | Result                                     |
| -------------------------------------- | ------------------------------------------ |
| send tokens or SOL out of your vault   | nope                                       |
| withdraw from the market               | nope                                       |
| swap, or use another market or program | nope                                       |
| change the rules                       | nope                                       |
| trade outside your price range         | nope                                       |
| place bad orders inside your limits    | yes, up to 8 a day here, 16 around a reset |
| cancel your orders                     | yes                                        |
| take the SOL on the bot key itself     | yes, so keep little there                  |

So they can't withdraw, but they can make bad trades on purpose, even with themselves, and each order
can fill many times. If the market price leaves your range, that can cost you most of the money.
[How much they can burn](docs/security.md#how-much-a-thief-can-take) depends on your limits, so do the
math before you deposit.

The tests try these attacks against the real programs, on a fake chain on your laptop.

A few honest limits:

- Rules don't know the market price. You set a fixed price range, which works for pairs that stay
  close together, like USDC/USDT. For SOL/USDC you'd have to update the range all the time.
- Every action goes through Squads. That's fine for a bot that moves its orders a few times an hour.
  It's not for one that requotes every second.
- Squads and Manifest can be upgraded, and an upgrade could break the rules. The library can tell you
  when that happens. Squads also has fixes waiting that weren't live yet on 26 December 2026:
  [details](docs/security.md#the-programs).

## Add a kill switch

The rules don't stop a thief, they slow them down. Use that time. Put a second key on another machine
that can only cancel orders and move the money back to your vault. When something looks off, it pulls
the plug, and then you remove the stolen key with your own wallet.

Good reasons to pull it:

- you lost more than X today
- there's an order your bot didn't send
- your bot went quiet
- the price is close to the edge of your range
- Squads or Manifest changed its program

You get the rules for both keys. The script that watches is up to you:
[how to set it up](docs/operating.md#set-up-a-watchdog) and
[what to do when a key is stolen](docs/operating.md#stop-a-stolen-bot-key).

Cheap habits that help too: keep only what the bot needs in there, one account per bot, small limits
first, and let the key expire after a few days (cancel its orders first, an expired key can't).

### An idea: a program that checks every trade

Want "never sell below the oracle price" or "never lose more than X a day"? Fixed rules can't do that,
but your own small program can. Let the key call only that program. It makes the trade, looks at the
balances before and after, and fails if you got a bad deal. It needs a fresh price
it can trust, and it has to check every token account the trade can touch. This is not in the library, and that
program would need its own audit. But the building blocks are here.

## Install

You need Node 22.18 or later. It's not on npm yet, so grab it from here:

```sh
npm install git+https://github.com/abrzezinski94/scoped-signer.git @solana/kit@^8.6.0 @sqds/smart-account-core
```

`@sqds/smart-account-core` is the Squads SDK. You need it once, to create the account. npm builds this
package while installing, so don't use `--ignore-scripts`.

## Example

A trading bot on Manifest. It may place two orders at a time, four times a day, at prices from 0.999
to 1.001. This is the short version of [examples/quickstart.ts](examples/quickstart.ts):

```ts
import * as scoped from 'scoped-signer';
import * as manifest from 'scoped-signer/manifest';

// ... `settings` is the address of your account, and `control` lists the keys that control it.
// `target` is its vault and the market to trade on. `submit` signs and sends.
const limits = {
  priceBand: { min: '0.999', max: '1.001' },
  orderCount: 2,
  reverseSpread: 25_600, // in units of 1e-8: 0.0256%
};
const placementsPerDay = 4; // of `orderCount` orders each
// ... The rules: cancel orders, and place orders inside these limits.
const rules = [
  manifest.getCancelOrderRule(target),
  manifest.getPlaceReverseOrdersRule({ ...target, ...limits, maxBaseAtomsPerOrder: 50_000_000n }),
];
// ... Manifest charges a fee for each placement, so an allowance of SOL limits their number.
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
// ... Now send money to the vault and deposit it. This is experimental and unaudited. Use it at your
// own risk, and send only what you can lose. After that the bot trades with its own key.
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
```

`reverseSpread` is a Manifest thing: when an order fills, Manifest puts the proceeds back on the other
side, at a price that's better for you by this much.

Want to see it run? Clone the repo. It uses a fake chain and throwaway keys, so no real money is involved:

```sh
npm ci --ignore-scripts
npm run fetch-programs
npm run quickstart
```

`fetch-programs` downloads the real Squads and Manifest programs from mainnet and checks their hashes.
Set `RPC_URL` if you want to use your own node.

## Read more

- [Operating](docs/operating.md): set it up, run it, change it, and what to do when things go wrong
- [Security](docs/security.md): what a thief can take, and what the rules don't see
- [Adding a venue](docs/adding-a-venue.md): write rules for another program
- [Internal review](docs/internal-review.md): what we tested and what is still open
- [SECURITY.md](SECURITY.md): found a hole? Please tell me privately

**Want to add a protocol or fork it?** Go for it. Start with [Adding a venue](docs/adding-a-venue.md),
and point your coding agent at [AGENTS.md](AGENTS.md): it has the house rules and the commands.

Ideas, questions and rules for other programs are welcome. Open an issue.

## License

MIT, so do what you like with it, at your own risk. Not affiliated with Squads or Manifest, just built
on top of them. None of their code is copied or shipped here.

[squads]: https://github.com/Squads-Protocol/smart-account-program
[manifest]: https://github.com/Bonasa-Tech/manifest
