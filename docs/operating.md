# Operating

How to set up an account, run a bot on it, change it and stop it.

**Key stolen? Go to [Stop a stolen bot key](#stop-a-stolen-bot-key).**

A few words you'll see everywhere:

- **Account**: a [Squads](https://github.com/Squads-Protocol/smart-account-program) smart account. You
  find it by its settings address. Its money sits at another address, the **vault**.
- **Signers**: the keys that control the account. The **threshold** is how many of them must approve.
  The **time lock** is the wait between approval and execution.
- **Policy**: the on-chain record of what one more key, such as the bot key, may do with the vault. It
  has an allowance of SOL per period.
- **Rent collector**: the key that pays the rent of a policy and gets it back. It has to sign the
  removal of the policy.
- **Placement**: one instruction that places orders on Manifest, the order book.

## Before you fund

Go in this order. [examples/quickstart.ts](../examples/quickstart.ts) has the code for most of it. Its
keys, funding and `submit` come from `examples/setup.ts`, on a simulated chain on your computer. In
your own project you bring those yourself.

1. Create the account yourself, and find it through the signature of your own transaction, like the
   example does. Don't take over somebody else's: an earlier signer can leave a delegate on a token
   account of the vault, and `verifySmartAccount` doesn't see that.
2. Calculate the loss with `manifest.getLossBound`, and compare it with your deposit. Read
   [what the bound does not cover](security.md#what-the-bound-does-not-cover).
3. Create the policy of the bot, and one for a [watchdog](#set-up-a-watchdog). Pick a rent collector
   whose key you'll keep, and that can't refuse to sign. If one transaction isn't enough, see
   [Create a policy with a proposal](#create-a-policy-with-a-proposal).
4. After you've signed, call `verifySmartAccount` with both policies. A hardware wallet may show a
   policy only as bytes.
5. Call `verifyPrograms`. It checks that both programs are the tested builds.
6. Check both mints and their decimals, then send a test amount. Also send SOL for the seat on the
   market and for the placement fees. The example sends 0.01 SOL. This is an unaudited experiment and
   you use it at your own risk, so never send more than you can lose, now or later.
7. Let the watchdog cancel an order and withdraw one atom.
8. Send the rest.

Send money only to the vault address, never to the settings address or the address of a policy. Tokens
sent there may be lost, and so may SOL sent to the settings address. SOL on a policy address goes to
the rent collector when the policy is removed.

### Keep the keys that control the account

If you have fewer keys left than the threshold, everything in the account is lost. So keep more keys
than the threshold. If there's only one key, test its backup first.

A time lock also delays the removal of a policy, and so the stop of a stolen key.

### Set up a watchdog

A watchdog is a second limited key. It can cancel orders and withdraw tokens from the market into the
vault, and nothing else:

| Action                                                 | Bot key             | Watchdog key        |
| ------------------------------------------------------ | ------------------- | ------------------- |
| Send tokens or SOL, approve, close accounts            | no                  | no                  |
| Withdraw from the market                               | no                  | only into the vault |
| Deposit, swap, other markets or programs               | no                  | no                  |
| Change rules or signers                                | no                  | no                  |
| Orders outside the band, above the cap, of other types | no                  | no                  |
| Place orders                                           | up to the allowance | no                  |
| Cancel orders                                          | yes                 | yes                 |

1. Create a policy for it with the rules of `getCancelOrderRule` and `getWithdrawRuleAsync`. Give it
   an allowance of 1 lamport and `expiresAt: null`.
2. Keep its key on another machine than the bot key, and send it some SOL of its own for fees.
3. Let it cancel an order and withdraw one atom before you deposit more than a test amount.

### Create a policy with a proposal

`getPolicyActionInstruction` creates the policy in one transaction. That works when enough signers
sign it and the account has no time lock. Otherwise the signers have to vote on a proposal. Use
Squads' own tools for that:

1. `create_settings_transaction`, with the encoded `action` as the only entry of `actions`.
2. `create_proposal`.
3. `approve_proposal`, once for each signer who approves.
4. `execute_settings_transaction`, with the policy address as the last account, writable. The rent
   collector has to pay the rent in this step.

`test/support/squads.ts` shows the accounts of each instruction.

Keep only one policy creation pending. Squads numbers a policy when the proposal is executed. If you
built a second one before that, it fails or lands at another address than its `policy` says.

### Large policies

With a priority fee, the policy of the example fits into a version 0 transaction with up to 5 orders
per placement. With 6 it needs version 1.

If a policy with many orders and further rules can't be created, request a larger heap with
`setTransactionMessageHeapSize`, or RequestHeapFrame in version 0.

## While the bot runs

### Store and verify the policy

Store the `policy` that `getCreatePolicyActionAsync` returns. The bot needs it to trade and to verify.
Write it with `stringifyPolicy` and read it with `parsePolicy`, because `JSON.stringify` alone fails
on its bigints.

There's no secret in it, but `verifySmartAccount` is only as good as this file. Keep a copy with the
signers.

Call `verifySmartAccount` each time the bot starts. It believes your RPC node, and a node that leaves
out accounts hides policies and proposals.

It also throws while a proposal of the account is approved but not executed, because one key can
execute it. So a bot that verifies at its start has to wait during a time lock. Cancel approved
proposals that you no longer want. Some of them stay executable even after the signers have changed.

### When verifyPrograms throws

Call `verifyPrograms(rpc, [manifest.MANIFEST_BUILD])` together with `verifySmartAccount`, and also on
a timer.

- `VERIFICATION_FAILED` or `ACCOUNT_NOT_FOUND`: a program isn't the tested build. Cancel all orders,
  and stop until this library was tested against the new build.
- An error of the RPC node: you know nothing yet. Try again.

### Place orders

Every placement has exactly `orderCount` orders.

Put `getExpandMarketInstruction` in front of each placement, and ask for five blocks more than you
place orders. Manifest stores each order in a block, and the bot pays the rent for new ones. A
stranger can force that for next to nothing, so keep little SOL on the bot key and watch what it
spends.

Never keep global orders for this vault on this market. Those are Manifest orders whose tokens stay
outside the market. Cancelling one pays its prepaid fee back to the vault, and gives a thief one more
placement.

### Replace orders

1. Read the numbers of your orders and the balance in the market, from Manifest's SDK or your indexer.
   This library doesn't read them.
2. Make a cancel for each old order with `getCancelOrderInstruction`. Give each one its `orderIndex`,
   the position of the order in the market. With `null` a stranger can block the cancel by filling the
   market with tens of thousands of tiny orders. The rent for that was about 7 SOL on 26 December
   2026, and it falls when Solana lowers rent.
3. Send the cancels and the placement in one call: `instructions: [...cancels, placement]`. They
   happen together or not at all.
4. If a cancel fails because of an old number, read the numbers again and retry. An order that is
   filled completely comes back under a new number.
5. If the call fails for any other reason, send the cancels alone at once. The old orders are still in
   the market. Cancels need neither allowance nor SOL of the vault.

Why the placement in such a call can fail:

- The allowance is used up.
- The vault has too little SOL for the fee.
- An order crosses a global order, which anyone can place with one atom. Quote without crossing it, or
  fill it from another wallet. The policy keeps the accounts for global orders out on purpose: filling
  one pays the vault the 5,000 lamports that its maker had prepaid. That offsets the fee that limits
  the placements.

With one placement rule, up to 11 cancels fit into one call with a placement. For more, request a
larger heap, or split the cancels. A heap of 64 KiB is enough for 50.

## Change something

### Before a policy expires

An expired policy can't cancel any more, so its orders stay in the market. Cancel all orders and
replace the policy before that happens.

### Move the price band

1. Create a second policy with the new band.
2. Verify the account with both policies.
3. Remove the first policy.
4. Cancel the orders that were placed under it. They still rest at the old prices.

Give both policies the same `reverseSpread`. The period of the move has the allowance of both. See
[what the bound does not cover](security.md#what-the-bound-does-not-cover).

Don't update a policy instead. A transaction that was approved under the older rules survives an
update.

### Give up a rent collector

Nobody can remove a policy without the key of its rent collector. So before you give up that key,
remove its policies and create them again with another one.

### Upgrade this library

1. Let the new version verify your stored policies.
2. Let it build a placement and a cancel for them, without sending.
3. If one of them fails, stay on the old version until you have replaced the policies.

The tests pin only the bytes of the Manifest rules. If those change, it's a breaking version, and
[CHANGELOG.md](../CHANGELOG.md) says so.

## Stop a stolen bot key

1. Remove the policy of the bot key with your signers. Use `getRemovePolicyAction`, and execute it as
   you executed the creation. If the signers are slow to reach, or a time lock makes you wait, start
   with step 2.
2. Withdraw what is free with the watchdog key: `getWithdrawInstructionAsync`, sent through
   `getExecutePolicyInstructionAsync`.
3. Cancel each order in its own transaction: `getCancelOrderInstruction` with its `orderIndex`.
4. Read the order numbers again. Repeat step 3 until no order is left.
5. Withdraw the rest.

Don't let the watchdog call `verifySmartAccount` first. An approved removal that waits for its time
lock makes it throw.

Once all orders are cancelled and the free funds are withdrawn, the bot key has nothing to trade.

A stranger can delay the cancels by filling the orders, which gives them new numbers. That costs the
stranger transaction fees and the reverse spread. It's why you withdraw first and cancel one by one.

### If the rent collector is lost or refuses

You can't remove the policy without that key. It stops when it expires. To stop it sooner:

1. Let the signers update the policy with Squads' `PolicyUpdate`. Keep the same signer, rules and
   allowances. Set an expiry that is in the past, but later than the creation of the policy. We tested
   this with the deployed build. The announced upgrade of Squads changes the encoding of the action.
2. Cancel the orders and withdraw with the watchdog key.
3. Move the money to a new account. This one doesn't verify any more.

The expiry stops the old key at once, also for transactions that it stored before. There's a test for
this. An update that only changes the rules doesn't stop those. No other key gains anything.

Never put in another signer or empty rules. That key alone could then empty the vault.
