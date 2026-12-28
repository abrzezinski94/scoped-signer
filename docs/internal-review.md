# Internal review, December 2026

This is our own homework, not an audit.

On 26 December 2026 the code went through several rounds of review, before its first public commit.
Each round looked at new code and at the fixes from the round before, so the last fixes got no round
of their own. The versions from back then aren't in the public history.

The rounds covered: reading the Squads source of the deployed build, a random search for losses on
Manifest, a second encoder to compare with this one, set-up and emergencies, mutation testing, and
following the guides literally. Findings with an effect on chain have a test against the
pinned programs in LiteSVM. Severities are our own judgement, and small stuff isn't listed.

## Found and fixed

- **Rounding.** With spread 0, a stranger could drain resting orders, even after the policy was gone
  (high). You could also write orders with two spreads, although no rule allows them.
- **Checks that said yes too easily.** `verifySmartAccount` passed while an approved proposal could
  add a signer (high). It also accepted expired policies, a clock from a node that was behind, and
  rules for the vault of another account.
- **Checks that said no too often.** An account whose signers had changed once never verified again.
  Anyone could make `verifyPrograms` fail by extending a program, and it stopped bots over a venue
  they didn't use.
- **Bad math about losses.** The example left out rounding over all orders of a period, counted 2
  resting orders where 240 are possible, and added base and quote atoms (up to 2x wrong with other
  decimals). `getLossBound` believed the caller instead of reading the rules, and was too low by one
  part in a million. The quick start never compared the loss with the deposit.
- **Blocked cancels.** Worthless orders of a stranger blocked every cancel without a hint.
- **The rest.** Nothing told you about program upgrades; now `verifyPrograms` does. A `bytes` check
  that was no `Uint8Array` was written as other bytes.

## Still there, so watch out

These are documented, not fixed. You have to avoid them yourself:

- **Different spreads in one policy** break the loss bound (high). `getLossBound` refuses such rules,
  but the core doesn't know Manifest and still creates the policy if you never call it.
- **[Different spreads in two policies](security.md#what-the-bound-does-not-cover)** on one market do
  the same (high), and nothing checks that.
- **[A withdrawal rule next to a transfer rule](security.md#transfers-to-fixed-wallets)** in one
  policy switches the allowance off (high).
- **[A lost or hostile rent collector](operating.md#if-the-rent-collector-is-lost-or-refuses)** blocks
  the removal of a policy (medium).
- **[Losing the only owner key](operating.md#keep-the-keys-that-control-the-account)** loses
  everything (medium). A second signer can help.
- **[Two pending policy creations](operating.md#create-a-policy-with-a-proposal)**: the second lands
  at another address (medium).
- **[The issuer of a Token-2022 mint](security.md#token-2022)** can empty or block a vault (medium).
- **[Cancelling a global order](operating.md#place-orders)** gives a thief one more placement (low).
- **[A new close authority or a larger delegated amount](security.md#token-allowances)** goes unseen
  by Squads (low).
- **[An extended program](security.md#verifyprograms)** makes each check download 10 MiB instead of 2
  MB (low).

The rounding problems need orders so small that the spread earns less than one atom, and only a stolen
key would place those. Manifest isn't at fault, and normal orders gain from every round trip.

## Not covered

- **The transfer rules, mostly.** `src/transfer` came after the rounds above. They got one round
  of attacks on 27 December 2026. Nothing got past the recipients or, in a policy of their own, past
  the allowance. That round did find the withdrawal rule problem above, now documented and tested.
- **Long use on mainnet.** Only one small trial so far. A bot key placed and replaced orders on a
  Manifest market, a second key cancelled and withdrew to the vault, and the owner took everything
  home. The verify functions used a real RPC node. 23 thefts were refused, but only in simulations
  against the live programs. We didn't test congestion, larger amounts or hardware wallets.
- **The next Squads build.** Merged on 11 December 2026, not deployed on 26 December 2026. A local
  build failed 8 of 210 tests in an earlier suite, before the transfer rules: four because it closes
  gaps that the tests show, three because the action that updates a policy has a new encoding, and one
  because more cancels fit into a call. Once it's deployed, `verifyPrograms` throws, and the new build
  has to be tested and pinned.
- **Other versions of Manifest.** The deployed build is
  [verified](https://verify.osec.io/status/MNFSTqtC93rEfYHB6hF82sKdZpUDFWkViLByLd1k1Ms) as commit
  `c4082019`, and we checked our facts in that source on 26 December 2026. Earlier rounds may have
  read a newer commit of `main`.
- **The Squads SDK, Solana Kit and rules for other venues.**
