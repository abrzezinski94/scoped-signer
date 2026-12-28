# Security

What a stolen bot key can cost you, and what the checks can't see. "The thief" has your bot key, "a
stranger" is anyone else on the network.

No audit yet, but here is [what we checked ourselves](internal-review.md). Most limits
here have tests, which run the deployed programs on a simulated chain,
[LiteSVM](https://github.com/LiteSVM/litesvm). Facts about Squads and Manifest are from 26 December
2026.

## What the policy limits

The bot trades on [Manifest](https://github.com/Bonasa-Tech/manifest), an on-chain order book. The
policy allows just one layout of its order instruction, so every price sits at a known position, and
limits each one.

Only ReverseTight orders are allowed. When one fills, Manifest puts the proceeds on the other side of
the book, at a price better for the vault by `reverseSpread`. The policy fixes that spread, but
doesn't check the new price.

Why no ordinary orders? Manifest charges a fee only for reverse or global ones. Limit,
immediate-or-cancel and post-only orders cost at most some rent, so the SOL allowance couldn't limit
their number.

The price band is fixed. The further the fair price leaves the band, the more a thief can take, up to
most of the money. So pick pairs that stay in a range, or have signers who can replace the policy in
time.

## How much a thief can take

Manifest charges the vault 5,000 lamports per placement, which is one instruction with `orderCount`
orders. The SOL allowance pays for that, so `N = floor(allowance / 5000)` placements fit into a
period. That limits their number, not the tokens they lose.

Each order can fill many times. The formula assumes that every order can trade everything the vault
holds, and that the next one starts with the proceeds.

Amounts are in quote atoms, the smallest unit of the token that prices are given in. `min` and `max`
are the ends of the band, `fair` is the fair price. The worst single trade costs this part of the
money:

```
e = max(1 - fair/max, 1 - min/fair)
```

If the fair price is inside the band, and none of the [exclusions](#what-the-bound-does-not-cover)
applies, a thief takes at most the sum of these two in each period:

```
bad prices   deposit * (1 - (1 - e)^(2 * N * orderCount + 1))
rounding     2 * N * orderCount * 1e8 / reverseSpread, and 1e8 / reverseSpread for each resting order
```

Resting orders were in the market before the period. Their one more trade is the `+ 1`. It's `2 * N`
because periods are fixed windows: a thief can use the end of one and the start of the next.

`manifest.getLossBound` does this math for you. It reads the rules of your policy and returns:

- `lossQuoteAtoms`, the sum, rounded up. It can be a little above the formula.
- `depositQuoteAtoms`, what the deposit is worth, rounded down.

Compare the two before you deposit. The [quick start](../examples/quickstart.ts) stops when the loss
is above your limit.

### Rounding

Each full fill of an order can cost the vault one atom. A stranger can repeat that for a transaction
fee until nothing is left of the order. They need no key and no new placement, and it works even after
you removed the policy.

An order worth more than `1e8 / reverseSpread` quote atoms gains more from the spread than it can lose
to rounding.

### Example

Say the band is 0.1% to each side, with 4 placements a day of 2 orders each. Bad prices cost up to
1.7% with the fair price in the middle of the band, and 3.4% at its edge.

Now add rounding. In two periods the thief places 16 orders. The quick start also counts 240 resting
orders: every order of 30 days, if none was cancelled. Rounded up, in quote atoms:

| `reverseSpread`  | 16 new orders | 16 new and 240 resting orders |
| ---------------- | ------------- | ----------------------------- |
| 3,072 (0.003%)   | 520,834       | 8,333,334                     |
| 25,600 (0.0256%) | 62,500        | 1,000,000                     |

With 6 decimals, 1,000,000 atoms are 1 quote token. With 8 decimals they're 0.01. The more a quote
atom is worth, the larger your spread has to be: at 3,072, one test loses 240,000 of 2,500,000 atoms
to rounding alone. Fewer or cancelled orders lose less.

### What the bound does not cover

- **A fair price outside the band.** `e` grows with the distance.
- **A fair price that moves while orders rest.** They fill at their old price and come back after each
  fill, so every swing can cost money, even without a thief.
- **A second policy.** It has its own allowance. So moving the band with a new policy gives that
  period `N` more placements.
- **Different reverse spreads on one market.** A thief can place a tiny order that a large one refills
  again and again, and [rounding](#rounding) can then take more than the bound. Give all rules and
  policies the same `reverseSpread`. `getLossBound` refuses rules with different ones, but nothing
  compares two policies. To change the spread, remove the old policy and cancel its orders first.
- **An upgrade of Manifest that drops the fee.** Then nothing limits the number of placements.

## What verification sees

You tell `verifySmartAccount` what to expect: the signers, their permissions, the threshold, the time
lock and all policies ([what these words mean](operating.md)). It throws if anything in the Squads
account differs. It also throws when:

- a policy has expired;
- a proposal is approved but not executed. That's a change or payment the signers voted for, and one
  key can still execute it.

It doesn't see:

- **What your RPC node hides.** If it leaves out accounts, you miss policies and proposals.
- **What an earlier signer did to a token account.** They can leave a delegate there, a key that may
  spend tokens. So create the account yourself.
- **A mistake in the policy you give it.** It compares, it doesn't judge.

## The programs

Squads and Manifest enforce the rules, and both can be upgraded. On 26 December 2026 each upgrade key
was a multisig without a time lock: 3 of 5 signers for Squads and 4 of 5 for Manifest. So an upgrade
can take effect at once and make every rule useless.

The tests cover only these builds:

- Squads, `SMRTzfY6DfH5ik3TKiyLFfXexV8uSG3d2UksSCYdunG`, sha256
  `1cacfe2080faabf33a02ea285b6f8c8182358d3c6e40e3e7375ad0d7baa58cd4`
- Manifest, `MNFSTqtC93rEfYHB6hF82sKdZpUDFWkViLByLd1k1Ms`, sha256
  `454080a079294d3ced955fc749ebc64adb718d9c99a906391041eb4fc70ee8b5`

That's without trailing zeros, same as `solana-verify get-program-hash <address>`.

### What is reviewed and deployed

As of 26 December 2026, for Squads:

- The deployed build is commit `0e51082`, on mainnet since 31 August 2026
  ([verified build][squads-build]).
- The two reports in that commit, by OtterSec and Certora, are from reviews in December 2024 to
  January 2025, before the program had policies.
- OtterSec reviewed the policies between August and December 2025 ([report][ottersec]). The fixes
  after the first of these reviews, merged in September 2025, are deployed. [Pull request 21][pr21],
  also in the report, isn't.
- Offside Labs reviewed a newer version of the policies from October 2025 to February 2026
  ([report][offside]). It has 3 medium, 4 low and 13 informational findings, 12 of the 20 marked as
  fixed. Those fixes weren't deployed.
- All of this was [merged into `main`][merge] on 11 December 2026, and Squads
  [announces the upgrade][upgrade].
- We found no published report that names the deployed commit.

Manifest: the deployed build is commit `c4082019`, on mainnet since 9 December 2026
([verified build][manifest-build]).

### verifyPrograms

`verifyPrograms(rpc, [manifest.MANIFEST_BUILD])` throws if Squads or Manifest is another build at the
moment you call it. [What to do then](operating.md#when-verifyprograms-throws).

It reads the slot of the last deployment, and compares the hash only when that slot has changed. At
present anyone can change the slot by extending a program, for the rent of the added bytes. From then
on each call downloads up to 10 MiB per program, which is 14 MB as base64.

## Other venues

You can [write rules for other programs](adding-a-venue.md). The library checks their form, not what a
thief can do with them.

A rule works when every price, amount and destination has a fixed place in the instruction. When the
market moves, only your signers can change the limits.

Give `verifyPrograms` the build of every program that your rules allow.

### Token allowances

By default no call may lower a token balance of the vault. To allow it, add the token to the policy's
`tokenAllowances`. The Manifest rules don't need that.

- An entry limits what a call takes out in the end, not what it trades on the way.
- A thief can take `2 * atoms` around a reset, and as much again for each other policy with an entry.
- Squads doesn't see tokens inside a venue.

Never allow these token instructions. The deployed Squads build misses what they can do:

- `SetAuthority` can set a new close authority, a key that may close a token account. That key can
  take wrapped SOL ([fix][fix-close]).
- `Approve` and `ApproveChecked` can raise the amount of an existing delegate ([fix][fix-delegate]).
- `CloseAccount` can be the first half of a trick: the account is opened again for another token, and
  the balance of the first token is gone ([fix][fix-mint]).
- `SyncNative`, if there's also a way to move wrapped SOL. It turns SOL sent to a wrapped SOL account
  into tokens, and a transfer in the same call can take them, even without an entry ([fix][fix-sync]).

The fixes are in Squads' `main` branch, but weren't deployed on 26 December 2026. The Offside Labs
report describes three of these, and more that aren't deployed yet.

### Transfers to fixed wallets

`scoped-signer/transfer` pins the recipients and limits each transfer. The allowance limits the sum,
as long as these rules have their own policy:

- **Never put them into one policy with a rule that brings tokens into the vault**, such as
  `getWithdrawRuleAsync`. Squads compares balances before and after a call. Withdraw 1,000 and pay
  1,000 in one call, and Squads sees no change, so the allowance doesn't count. Only your recipients
  can be paid, but without a limit.
- Don't mix a SOL transfer with Manifest placements either. Its allowance would also pay for
  placements: 0.2 SOL buys 40,000.

Also good to know:

- A thief can send the whole allowance to the allowed wallets at once. Check who controls them.
- A recipient is a wallet. Tokens go to its associated token account, which has to exist. With classic
  tokens a recipient can give that account to somebody else, who then gets the tokens.
- The rules use `Transfer`. Token-2022 mints with a transfer fee, a transfer hook or a pause switch
  refuse it, so you can't send those tokens with these rules.
- The SOL allowance counts all SOL that leaves the vault in the end, not only transfers.

### Token-2022

Allowances work here too, but the Manifest rules refuse these tokens. Check the mint's extensions
first:

- A permanent delegate can empty the vault without any policy.
- A transfer hook can block every transfer.
- Transfer fees count against the allowance. It limits what leaves the vault, not what arrives.

[squads-build]: https://verify.osec.io/status/SMRTzfY6DfH5ik3TKiyLFfXexV8uSG3d2UksSCYdunG
[manifest-build]: https://verify.osec.io/status/MNFSTqtC93rEfYHB6hF82sKdZpUDFWkViLByLd1k1Ms
[ottersec]: https://github.com/Squads-Protocol/smart-account-program/blob/4bc535c8c03f5ef2608773250655280122630172/audits/ottersec_smart_account_policies_audit_2025-12.pdf
[offside]: https://github.com/Squads-Protocol/smart-account-program/blob/4bc535c8c03f5ef2608773250655280122630172/audits/offside_smart_account_policies_audit_2026-02.pdf
[pr21]: https://github.com/Squads-Protocol/smart-account-program/pull/21
[merge]: https://github.com/Squads-Protocol/smart-account-program/pull/14
[upgrade]: https://github.com/Squads-Protocol/smart-account-program#readme
[fix-close]: https://github.com/Squads-Protocol/smart-account-program/commit/ecbd65dc60fda9570e063b01c5d9805720f0df1f
[fix-delegate]: https://github.com/Squads-Protocol/smart-account-program/commit/62b47cc7a80a1725727751bf8aa8d59b8aef8e15
[fix-mint]: https://github.com/Squads-Protocol/smart-account-program/commit/45f180d8333c1ff63f0e24e1445ce7769733126a
[fix-sync]: https://github.com/Squads-Protocol/smart-account-program/commit/1e78d959f409eb66bbfd80971c153d3dea52c981
