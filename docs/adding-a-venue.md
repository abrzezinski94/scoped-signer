# Adding a venue

A venue is just a folder: functions that return an `InstructionRule` or an `Instruction`, plus tests
that attack them. There's nothing to register. Look at `src/manifest` for an example. What I say here
about other programs comes from their public source in December 2026, so check it against the build
you use.

A rule can compare accounts by position, and data at fixed offsets with constants. That's all. It
can't read a price, add numbers or look inside an account. Allowances compare the vault's balances
before and after a call.

Here's the smallest useful rule, for payouts. (For several recipients or SOL, use `src/transfer`.)

```ts
import type { Address } from '@solana/kit';
import { deriveTokenAccount, getRangeChecks, type InstructionRule } from 'scoped-signer';

/** Sends one token from the vault to one recipient, at most `maxAtoms` at once. */
export async function getPayoutRuleAsync(input: {
  vault: Address;
  mint: Address;
  tokenProgram: Address;
  recipient: Address;
  maxAtoms: bigint;
}): Promise<InstructionRule> {
  const { vault, mint, tokenProgram, recipient, maxAtoms } = input;
  const accountOf = (owner: Address) => deriveTokenAccount({ owner, mint, tokenProgram });
  return {
    programAddress: tokenProgram,
    accounts: [
      { index: 0, allowed: [await accountOf(vault)] },
      { index: 1, allowed: [await accountOf(recipient)] },
      { index: 2, allowed: [vault] },
    ],
    // Transfer: 0 tag u8, 1 amount u64
    data: [
      { offset: 0, type: 'u8', comparison: '==', value: 3n },
      ...getRangeChecks({ offset: 1, type: 'u64', min: 1n, max: maxAtoms }),
    ],
  };
}
```

## Answer first, from the program's source and its deployed build

1. **Is every price and amount at a fixed offset?** List and option fields move what comes after them.
   Pin them or give up. Prefer instructions with the numbers in front (Jupiter's `route_v2`, not
   `route`).
2. **Which values mean "no limit"?** Whirlpool treats a price limit of 0 as none, and an OpenBook
   market order ignores its price. Bound prices with `getRangeChecks`, with a `min` above 0 and a
   `max` below the highest number, and pin order types.
3. **Which bytes does the program ignore?** The Manifest build deployed in December 2026 reads a
   spread of 65,536 as 0. Its `main` branch refuses that since 11 December 2026. Compare all bytes.
4. **Where can the proceeds go?** Pin every account that receives tokens, optional ones too. Never
   allow `Approve`, `ApproveChecked`, `SetAuthority`, `CloseAccount` or `SyncNative` of a token
   program, and check that the venue doesn't call them as the vault. The deployed Squads build refuses
   a new delegate or owner, but [misses other changes](security.md#token-allowances).
5. **Which optional accounts exist?** Pin each one, or show in a test that it does no harm.
6. **Where do the tokens rest?** In the vault, they need a token allowance to leave. Inside the venue,
   Squads doesn't see them, so only your rule protects them. With Token-2022, check the
   [extensions of each mint](security.md#token-2022): a permanent delegate takes tokens without any
   rule, a hook can block the way out, and a transfer fee counts against the allowance.
7. **What does one action cost the vault, and who can refund it?** That cost is the only limit on
   repetition. If it's zero and the tokens rest in the venue, a thief repeats a small loss until
   nothing is left (for example post-only orders on an OpenBook v2 market without a maker fee). If a
   thief can bring the vault SOL in the same call, that hides the cost. On Manifest, filling or
   cancelling a global order pays the vault 5,000 lamports that were prepaid for it.
8. **Who gains from rounding?** One atom per fill is enough when strangers can repeat fills without
   the key. Find what stops it, and whether several orders can feed each other. On Manifest a tiny
   order and a large one with another spread could, so all orders have the same spread.
9. **Can a stranger make the way out fail?** They can fill the book until a search runs out of compute
   units, or change an order's number. A Manifest cancel can say where the order is, and then needs no
   search.
10. **Who else signs?** Only the vault can. If a step needs a new key, such as opening a position, the
    account's signers have to do it.

## Steps

1. Export a `ProgramBuild` with the slot and the hash, like `MANIFEST_BUILD`, for `verifyPrograms`,
   and add it to `scripts/programs.ts` for the tests. Programs that nobody can upgrade don't need one.
2. Write the instruction builder with its layout as a comment, and run it without a policy. If a
   generated client wants a signer for the vault, pass `createNoopSigner(vault)` of `@solana/kit`.
   Squads signs for the vault.
3. Write the rule. Pin the type, each length and option, the vault, the market and the destinations.
   Bound the price and the size. Signed numbers compare correctly only while both limits have the same
   sign.
4. Test the exact result of `getUnchecked(instruction, rule)` from `test/support/account.ts`, and
   explain every entry in a comment. It doesn't notice a limit on one side only, so also explain each
   `<=` without a `>=`, and each `>=` without a `<=`.
5. Write down the most a thief can take per period, rounding included, and test that they can't take
   more. A period is a fixed window, so count two: a token allowance lets twice its amount leave
   around a reset, for each policy that has one.

## Tests every venue needs

Copy `test/allowance.test.ts` to start. Run each test against the deployed program with `rawRun`, so
that only the chain refuses. You get it from `limitBot`, and that from `createScopedAccount` in
`test/support/account.ts`.

- Controls: each allowed action succeeds.
- Price on each side of the band, 0, and the highest value; size above the limit; other order types.
- Proceeds to the thief, through each account that can receive.
- Another market, another program, a token without an allowance, data cut short, optional fields set.
- The thief moves the market first, then uses the key at the edge of the band: the loss stays under
  the bound.
- The same trade repeated until the allowance ends, across a reset, and there and back in one call.
- Hundreds of fills by a stranger, with small orders and with orders of different settings.
- The way out while a stranger fills orders and floods the book.
- The rule without its most important check: the theft succeeds. Now you know the test can fail.

## Give up when

Some programs just don't fit. Walk away if:

- a price or a destination has no fixed offset, or depends on an account the rule can't pin;
- repetition is free, the tokens rest in the venue, and a round trip can lose money;
- the price leaves every useful band faster than the signers can replace the policy.
