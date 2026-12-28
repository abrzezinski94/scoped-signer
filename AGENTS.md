# Working on this repository

The library writes on-chain rules that limit what a stolen key can take. A wrong offset is a theft,
so evidence comes before code.

## Commands

- Node 22.18 or later: tests run TypeScript directly, and older versions fail with
  `ERR_UNKNOWN_FILE_EXTENSION`.
- `npm ci --ignore-scripts`, then once `npm run fetch-programs`. It downloads the deployed programs
  from a public RPC. If it reports another hash, a program was upgraded: stop and say so. Do not
  change the hash to get green. Another slot with the same hash is only an extension, which anyone
  can cause at present.
- Before each commit: `npm run lint && npm run typecheck && npm test`.

## Where things are

- `src/*.ts`: the core. It knows Squads and classic tokens. It names no venue.
- `src/transfer/`: tokens and SOL to fixed wallets. `src/manifest/`: the first venue. Others get
  their own folder and package export.
- `test/support/account.ts`: account, bot and thief for the tests of any venue. `squads.ts` there
  encodes Squads calls a second time on purpose: do not import `src` into it.
- `test/control.test.ts`: accounts of several signers, proposals and other vaults.
- The code in the README is parts of `examples/quickstart.ts`. A test compares them; change both.
- `README.md` is for a first visit. Limits and warnings go to `docs/security.md`, steps to
  `docs/operating.md`.

## No special case for one usage

The library is for everyone: signers, tokens, vaults and amounts are inputs, and what one user needs
belongs in an example. Security checks are not special cases.

## Never weaken

- No empty rule list, no rule without data checks or without an account pinned to the vault, no
  policy without a SOL allowance: Squads skips checks or aborts for each.
- `verifySmartAccount` compares whole accounts with rebuilt bytes, and refuses expired policies
  and approved proposals. New policy fields go into it in the same commit, and into the test that
  flips every byte.
- `satisfiesRule` has to decide like the program. The tests compare the two.
- `parsePolicy(stringifyPolicy(policy))` keeps every field. Another shape needs another `FORMAT`.
- No policy updates and no policies that change settings: stored transactions survive updates.
  `docs/operating.md` names one exception, for people and not for `src`: the same policy with an
  expiry in the past, when the rent collector is lost. Nothing can execute them then.
- Limits and who controls the account have no defaults. An omitted token allowance means that
  nothing leaves.
- One reverse spread for all orders of a rule, no global accounts in a placement, and a hint in
  every cancel. The tests in `test/manifest` show the theft or the blocked exit behind each. The
  core cannot compare the spreads of two rules; `getLossBound` does, but not those of two policies,
  so `docs/security.md` and the comments have to say that they must match.

## Changing rules or adding a venue

Follow [docs/adding-a-venue.md](docs/adding-a-venue.md). A security change is anything that alters
encoded bytes, a check, a limit, a pinned hash, verification or a claim in the README or `docs/`. It
needs:

1. an attack test that succeeds against the deployed program without the change;
2. the change;
3. the same attack refused with the exact error, and a control that still works.

If a test fails, find out why. Never loosen a check, an expected error or a loss bound to pass it.
Other bytes for the same rule are a breaking version: name it in `CHANGELOG.md`.

## Style

- At most two parameters, no `any`, no `!`, no casts but `as const`.
- Throw only `ScopedSignerError`, naming field, value and expected range. Do not catch.
- Only `fetch*` and `verify*` do I/O. No clock, environment or logging in `src`.
- A helper enters the core when two venues use it. No registry, base classes or plugins.

## Not here

- Private keys, signing or sending. Tests use throwaway keys.
- New runtime dependencies, or code copied from Squads or Manifest: their licences differ.
- Claims without a test, or words such as "secure" and "safe". A fact about another project needs
  its source and, if it can change, the date.
