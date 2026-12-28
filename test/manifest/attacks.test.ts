/** The thief holds the bot key, or the watchdog key, and knows everything public. */
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { type Address, createNoopSigner, type Instruction, lamports } from '@solana/kit';
import { getAssignInstruction, getTransferSolInstruction } from '@solana-program/system';
import {
  AuthorityType,
  getApproveInstruction,
  getCloseAccountInstruction,
  getSetAuthorityInstruction,
  getTransferInstruction,
} from '@solana-program/token';
import { encodeRule } from '../../src/codec.ts';
import * as manifest from '../../src/manifest/index.ts';
import { getUnchecked, removePolicy } from '../support/account.ts';
import {
  type Attack,
  assertRefused,
  assertSucceeds,
  claim,
  createRawPolicy,
  type RawOrder,
  REFUSED,
  rawOrder,
  rawPlacement,
  refused,
  transferOut,
  withData,
} from '../support/attack.ts';
import { SYSTEM_PROGRAM, send } from '../support/chain.ts';
import {
  createMarket,
  MANIFEST,
  openGlobal,
  setTokens,
  tokenAccountOf,
} from '../support/market.ts';
import * as raw from '../support/squads.ts';
import { createWorld, ladder } from '../support/world.ts';

const CANCEL = 0;
const PLACE = 1;
const GLOBAL = 3;

after(() => {
  console.table(refused);
  console.log(`${refused.length} attacks refused`);
});

describe('money cannot leave the vault', async () => {
  const world = await createWorld();
  const { chain, bot, vault, target, baseMint, quoteMint } = world;
  const thief = world.thief.address;
  const vaultTokens = await tokenAccountOf(vault, baseMint);
  const thiefTokens = await tokenAccountOf(thief, baseMint);
  const asVault = createNoopSigner(vault);
  const amount = 1_000n;

  test('system and token instructions', async () => {
    const setAuthority = (authorityType: AuthorityType) =>
      getSetAuthorityInstruction({
        owned: vaultTokens,
        owner: asVault,
        authorityType,
        newAuthority: thief,
      });
    const approve = { source: vaultTokens, delegate: thief, owner: asVault, amount };
    const close = { account: vaultTokens, destination: thief, owner: asVault };
    const sendSol = { source: asVault, destination: thief, amount: lamports(amount) };
    const throughPolicy: [string, Instruction][] = [
      ['send SOL', getTransferSolInstruction(sendSol)],
      ['send tokens', await transferOut(world)],
      ['approve a delegate', getApproveInstruction(approve)],
      ['change the owner of the token account', setAuthority(AuthorityType.AccountOwner)],
      ['change the close authority', setAuthority(AuthorityType.CloseAccount)],
      ['close the token account', getCloseAccountInstruction(close)],
      [
        'give the vault to a program',
        getAssignInstruction({ account: asVault, programAddress: MANIFEST }),
      ],
    ];
    const botTokens = await tokenAccountOf(bot.address, baseMint);
    const topLevel = { source: vaultTokens, destination: botTokens, authority: bot, amount };
    const attacks: Attack[] = throughPolicy.map(([name, instruction]) => [
      name,
      REFUSED.program,
      claim(world, [[instruction], [CANCEL]]),
    ]);
    await setTokens(chain, { owner: vault, mint: baseMint, amount });
    await setTokens(chain, { owner: bot.address, mint: baseMint, amount: 0n });
    const wrongOwner = 'InstructionError(0, Custom(4))';
    attacks.push(['send tokens without Squads', wrongOwner, [getTransferInstruction(topLevel)]]);
    await assertRefused(world, { attacks });
  });

  test('other Manifest instructions', async () => {
    const claimSeat = manifest.getClaimSeatInstruction(target);
    const withdraw = await manifest.getWithdrawInstructionAsync({
      ...target,
      token: 'base',
      atoms: amount,
    });
    const deposit = await manifest.getDepositInstructionAsync({
      ...target,
      token: 'base',
      atoms: amount,
    });
    const [trader, market, tokens, marketVault, tokenProgram, mint] = withdraw.accounts ?? [];
    assert.ok(trader && market && tokens && marketVault && tokenProgram && mint);
    const quoteTokens = await tokenAccountOf(vault, quoteMint);
    const toThief = { ...tokens, address: thiefTokens };
    const swapAccounts = [
      ...(claimSeat.accounts ?? []),
      tokens,
      { ...tokens, address: quoteTokens },
      marketVault,
      tokenProgram,
    ];
    const swapData = raw.concat(raw.u8(4), raw.u64(amount), raw.u64(0), raw.u8(1), raw.u8(1));
    // Name, the error as a cancel, the error as a placement.
    const others: [string, string, string, Instruction][] = [
      [
        'withdraw to the thief',
        REFUSED.data,
        REFUSED.account,
        { ...withdraw, accounts: [trader, market, toThief, marketVault, tokenProgram, mint] },
      ],
      ['withdraw to the vault', REFUSED.data, REFUSED.account, withdraw],
      ['deposit', REFUSED.data, REFUSED.account, deposit],
      [
        'swap',
        REFUSED.data,
        REFUSED.account,
        { ...withdraw, accounts: swapAccounts, data: swapData },
      ],
      [
        'expand for 200 blocks',
        REFUSED.tooShort,
        REFUSED.tooShort,
        withData(claimSeat, raw.concat(raw.u8(5), raw.u32(200))),
      ],
      ['claim a seat', REFUSED.tooShort, REFUSED.tooShort, claimSeat],
    ];
    // Manifest ignores accounts it does not need, so a thief adds those that the rule asks for.
    const placeAccounts = world.place(ladder()).accounts ?? [];
    const attacks = others.flatMap(([name, asCancel, asPlacement, instruction]): Attack[] => {
      const { accounts = [] } = instruction;
      const padded = [...accounts, ...placeAccounts.slice(accounts.length)];
      return [
        [`${name}, claimed as a cancel`, asCancel, claim(world, [[instruction], [CANCEL]])],
        [
          `${name}, claimed as a placement`,
          asPlacement,
          claim(world, [[{ ...instruction, accounts: padded }], [PLACE]]),
        ],
      ];
    });
    const globalTrader = claim(world, [[withData(claimSeat, raw.u8(8))], [CANCEL]]);
    attacks.push(['become a global trader', REFUSED.tooShort, globalTrader]);
    await assertRefused(world, { attacks });
  });

  test('control: the bot places and cancels', async () => {
    assertSucceeds(await world.botSends([world.place(ladder())]));
    assertSucceeds(await world.botSends(world.cancels()));
  });
});

describe('the policy cannot be bypassed', async () => {
  const world = await createWorld();
  const { chain, vault, bot, owner, settings, botPolicy, watchdogPolicy } = world;
  const good = world.place(ladder());
  const out = await transferOut(world);

  test('accounts and programs', async () => {
    const [traderAccount, marketAccount, systemAccount] = good.accounts ?? [];
    assert.ok(traderAccount && marketAccount && systemAccount);
    const ownMarket = await createMarket(chain, { ...world, payer: world.thief });
    const claimPlace = (instruction: Instruction) => claim(world, [[instruction], [PLACE]]);
    const vaultOne = { policy: botPolicy, signer: bot, instructions: [good], ruleIndices: [PLACE] };
    await assertRefused(world, {
      attacks: [
        [
          "the thief's own market with the same tokens",
          REFUSED.account,
          claimPlace({
            ...good,
            accounts: [traderAccount, { ...marketAccount, address: ownMarket }, systemAccount],
          }),
        ],
        [
          'another program with the same bytes',
          REFUSED.program,
          claimPlace({ ...good, programAddress: SYSTEM_PROGRAM }),
        ],
        [
          'market and vault swapped',
          REFUSED.account,
          claimPlace({ ...good, accounts: [marketAccount, traderAccount, systemAccount] }),
        ],
        [
          'too few accounts',
          'InstructionError(0, ProgramFailedToComplete)',
          claimPlace({ ...good, accounts: [traderAccount] }),
        ],
        ['vault number 1', 'InvalidPayload', [raw.executeRaw({ ...vaultOne, vaultIndex: 1 })]],
      ],
    });
  });

  test('more instructions, wrong rules, other routes', async () => {
    const ownerRoute = { settings, instructions: [out] };
    const unsignedOwner = raw.executeAsSigner({ ...ownerRoute, signer: owner.address });
    const call = { policy: botPolicy, signer: bot, instructions: [out], ruleIndices: null };
    await assertRefused(world, {
      attacks: [
        [
          'a transfer behind an order',
          REFUSED.program,
          claim(world, [
            [good, out],
            [PLACE, CANCEL],
          ]),
        ],
        ['the same with one rule named', REFUSED.ruleCount, claim(world, [[good, out], [PLACE]])],
        ['no rule named', REFUSED.ruleCount, claim(world, [[out], null])],
        [
          'a rule that does not exist',
          'ProgramInteractionConstraintIndexOutOfBounds',
          claim(world, [[out], [2]]),
        ],
        [
          'a second policy call with a transfer',
          REFUSED.program,
          [...claim(world, [[good], [PLACE]]), ...claim(world, [[out], [CANCEL]])],
        ],
        ["the owner's route without his signature", 'MissingSignature', [unsignedOwner]],
        [
          "the owner's route from inside the policy",
          REFUSED.program,
          claim(world, [[unsignedOwner], [CANCEL]]),
        ],
        [
          "the owner's route signed by the bot",
          'NotASigner',
          [raw.executeAsSigner({ ...ownerRoute, signer: bot })],
        ],
        [
          "the watchdog's policy",
          'NotASigner',
          [raw.executeRaw({ ...call, policy: watchdogPolicy, ruleIndices: [0] })],
        ],
        [
          'the old sync instruction',
          'ConstraintRaw',
          [raw.executeRaw({ ...call, instructionName: 'execute_transaction_sync' })],
        ],
      ],
    });
  });

  test('policies and signers', async () => {
    const { SettingsAction } = raw;
    const noRules = raw.policyPayload({ rules: [] });
    const newPolicy = await raw.policyAddress(settings, 3);
    const change = (action: Buffer, touched: Address[] = []) => [
      raw.changeSettings({ settings, signer: bot, actions: [action], touched }),
    ];
    const loosen = { policy: botPolicy, payload: noRules, signer: bot.address };
    const create = { seed: 3, payload: noRules, signer: bot.address };
    const addBot = SettingsAction.addSigner(bot.address);
    const onPolicy = raw.changeSettings({ settings: botPolicy, signer: bot, actions: [addBot] });
    const asOwner = raw.changeSettings({ settings, signer: owner, actions: [addBot] });
    await assertRefused(world, {
      attacks: [
        [
          'loosen the policy',
          'NotASigner',
          change(SettingsAction.updatePolicy(loosen), [botPolicy]),
        ],
        ['create a policy', 'NotASigner', change(SettingsAction.createPolicy(create), [newPolicy])],
        ['become a signer', 'NotASigner', change(addBot)],
        [
          "remove the watchdog's policy",
          'NotASigner',
          change(SettingsAction.removePolicy(watchdogPolicy), [watchdogPolicy]),
        ],
        ['change settings on the policy account', 'ConstraintRaw', [onPolicy]],
        [
          'change settings from inside the policy',
          REFUSED.program,
          claim(world, [[asOwner], [CANCEL]]),
        ],
      ],
    });
    const actions = [SettingsAction.createPolicy(create)];
    const control = raw.changeSettings({ settings, signer: owner, actions, touched: [newPolicy] });
    const remove = removePolicy(owner, { ...world.policies.bot, address: newPolicy });
    assertSucceeds(await send(chain, { payer: owner }, [control, remove]));
  });

  test('stored transactions', async () => {
    const route = { policy: botPolicy, signer: bot, vault };
    const absurdOrders = Array.from({ length: 6 }, () => ({
      mantissa: 1_300_000_000,
      isBid: true,
    }));
    const absurd = withData(good, rawPlacement(absurdOrders));
    const noRule = { ...route, index: 1, instruction: out, ruleIndices: null };
    const [store] = (await raw.storedTransaction(noRule)).store;
    assert.ok(store);
    await assertRefused(world, {
      attacks: [['store a transfer without a rule', REFUSED.ruleCount, [store]]],
    });
    const rows: [string, string, Instruction, number][] = [
      ['execute a stored transfer', REFUSED.program, out, CANCEL],
      ['execute stored orders at an absurd price', REFUSED.data, absurd, PLACE],
    ];
    for (const [i, [name, error, instruction, rule]] of rows.entries()) {
      const input = { ...route, index: i + 1, instruction, ruleIndices: [rule] };
      const stored = await raw.storedTransaction(input);
      assertSucceeds(await send(chain, { payer: bot }, stored.store));
      await assertRefused(world, { attacks: [[name, error, [stored.execute]]] });
    }
    const input = { ...route, index: 3, instruction: good, ruleIndices: [PLACE] };
    const control = await raw.storedTransaction(input);
    assertSucceeds(await send(chain, { payer: bot }, [...control.store, control.execute]));
    assert.equal(world.view().orders.length, 6);
  });
});

test('what the rules leave open', async () => {
  const { target, place, botConfig, watchdogConfig } = await createWorld();
  const [cancel, placement] = botConfig.rules;
  const withdraw = watchdogConfig.rules[1];
  assert.ok(cancel && placement && withdraw);
  const order = { sequenceNumber: 1n, orderIndex: null };
  const cancelOne = manifest.getCancelOrderInstruction({ ...target, ...order });
  // The system program. The number of the order and the hint.
  assert.deepEqual(getUnchecked(cancelOne, cancel), {
    accounts: [2],
    data: [
      [6, 13],
      [15, 18],
    ],
  });
  // Behind the global accounts, which must be none, Manifest reads no others. Of each order the
  // lowest byte of the price and the side.
  assert.deepEqual(getUnchecked(place(ladder()), placement), {
    accounts: [2, 3, 5, 6, 7, 8],
    data: [0, 1, 2, 3, 4, 5].flatMap((i) => [
      [18 + 19 * i, 18 + 19 * i],
      [23 + 19 * i, 23 + 19 * i],
    ]),
  });
  const input = { ...target, token: 'base', atoms: 1n } as const;
  // Accounts of the market, which Manifest checks. The amount and the hint where
  // the vault's seat is, which it checks too.
  assert.deepEqual(getUnchecked(await manifest.getWithdrawInstructionAsync(input), withdraw), {
    accounts: [3, 4, 5],
    data: [[1, 9]],
  });
});

describe('prices and layouts are pinned', async () => {
  const world = await createWorld();
  const template = world.place(ladder());
  const claimData = (data: Buffer, rule = PLACE) =>
    claim(world, [[withData(template, data)], [rule]]);
  const six = (changed: RawOrder, position = 0): RawOrder[] =>
    Array.from({ length: 6 }, (_, i) => (i === position ? changed : {}));
  const positions = [0, 1, 2, 3, 4, 5];
  const lowest = Math.ceil(998_000_000 / 256) * 256;
  const highest = Math.floor(1_002_000_001 / 256) * 256 - 1;

  test('orders', async () => {
    const typeNames = ['Limit', 'ImmediateOrCancel', 'PostOnly', 'Global', 'Reverse'];
    const orderAttacks: [string, RawOrder[]][] = [
      ...positions.flatMap((i): [string, RawOrder[]][] => [
        [`order ${i + 1} buys 30% too high`, six({ mantissa: 1_300_000_000, isBid: true }, i)],
        [`order ${i + 1} sells 30% too low`, six({ mantissa: 700_000_000 }, i)],
      ]),
      ['one unit above the band', six({ mantissa: highest + 1 }, 5)],
      ['one unit below the band', six({ mantissa: lowest - 1 })],
      ...[-10, -8, -7, 0].map((exponent): [string, RawOrder[]] => [
        `the same digits with exponent ${exponent}`,
        six({ exponent }, 2),
      ]),
      ...typeNames.map((name, type): [string, RawOrder[]] => [
        `order type ${name}`,
        six({ type }, 5),
      ]),
      ['an unknown order type', six({ type: 6 }, 5)],
      ...[0, 9_999, 10_001, 75_536, 2 ** 24, 2 ** 32 - 1].map((spread): [string, RawOrder[]] => [
        `reverse spread ${spread}`,
        six({ spread }, 5),
      ]),
      ['one order above the cap', six({ baseAtoms: 500_001n }, 1)],
      ['7 orders', [...six({}), {}]],
      ['5 orders', six({}).slice(1)],
    ];
    const attacks = orderAttacks.map(
      ([name, orders]): Attack => [name, REFUSED.data, claimData(rawPlacement(orders))],
    );
    const hidden = raw.concat(rawPlacement(six({})), Buffer.alloc(19));
    const trailing = 'InstructionError(0, BorshIoError)';
    await assertRefused(world, {
      attacks: [...attacks, ['6 orders and a hidden one', trailing, claimData(hidden)]],
    });
  });

  test('shifted layouts', async () => {
    const absurd = rawOrder({ mantissa: 1_300_000_000, isBid: true });
    const oneOrder = raw.list([absurd]);
    const oneCancel = raw.concat(raw.u8(6), raw.u8(0), raw.u32(1), raw.u64(0));
    const orderHint = raw.concat(raw.u8(1), raw.u32(0));
    const traderHint = raw.concat(raw.u8(6), raw.u8(1), raw.u32(0), raw.u32(0));
    const orders = raw.list(positions.map(() => absurd));
    await assertRefused(world, {
      attacks: [
        [
          'an order behind a cancel',
          REFUSED.data,
          claimData(raw.concat(oneCancel, orderHint, oneOrder), CANCEL),
        ],
        [
          'a missing order hint that moves the order count',
          REFUSED.data,
          claimData(raw.concat(oneCancel, raw.u8(0), oneOrder), CANCEL),
        ],
        [
          'a trader hint that moves every price',
          REFUSED.data,
          claimData(raw.concat(traderHint, orders)),
        ],
      ],
    });
  });

  test('control: both ends of the band are allowed', async () => {
    const orders = [{ mantissa: lowest }, { mantissa: highest }, {}, {}, {}, {}];
    const instructions = claimData(rawPlacement(orders));
    assertSucceeds(await send(world.chain, { payer: world.bot }, instructions));
  });
});

describe('SOL of the vault', async () => {
  const world = await createWorld({ placementsPerPeriod: 3n });
  const { chain, svm, bot, vault, market } = world;
  const replace = async () => world.execute('bot', [...world.cancels(), world.place(ladder())]);

  test('a stranger takes all free blocks, so that a placement needs rent', async () => {
    const { freeBlocks } = world.view();
    const orders = Array.from({ length: freeBlocks }, () => ({ baseAtoms: 100n }));
    for (let i = 0; i < orders.length; i += 30) {
      const data = rawPlacement(orders.slice(i, i + 30));
      const fill = withData(manifest.getClaimSeatInstruction(world.thiefTarget), data);
      assertSucceeds(await send(chain, { payer: world.thief }, [fill]));
    }
    const attack = await world.execute('bot', [world.place(ladder())]);
    await assertRefused(world, {
      attacks: [['make the vault pay rent for the market', REFUSED.allowance, [attack]]],
    });
    const expand = manifest.getExpandMarketInstruction({ payer: bot, market, freeBlocks: 20 });
    assertSucceeds(await send(chain, { payer: bot }, [expand, attack]));
  });

  test('the allowance limits the number of placements', async () => {
    const lamportsBefore = svm.getBalance(vault) ?? 0n;
    const one = world.place(ladder(1_000n));
    await assertRefused(world, {
      attacks: [
        [
          '3 placements in one call with 2 left',
          REFUSED.allowance,
          [await world.execute('bot', [one, one, one])],
        ],
      ],
    });
    assertSucceeds(await send(chain, { payer: bot }, [await replace()]));
    assertSucceeds(await send(chain, { payer: bot }, [await replace()]));
    assert.equal(lamportsBefore - (svm.getBalance(vault) ?? 0n), 10_000n);
    const fourth = await replace();
    const gift = { source: bot, destination: vault, amount: lamports(100_000n) };
    await assertRefused(world, {
      attacks: [
        ['a 4th placement when 3 are allowed', REFUSED.allowance, [fourth]],
        [
          'the same after giving SOL to the vault',
          REFUSED.allowance,
          [getTransferSolInstruction(gift), fourth],
        ],
      ],
    });
  });

  test('control: cancels cost the vault nothing and need no allowance', async () => {
    const before = svm.getBalance(vault);
    assertSucceeds(await world.botSends(world.cancels()));
    assert.equal(svm.getBalance(vault), before);
  });
});

describe('global accounts and the watchdog key', async () => {
  const world = await createWorld();
  const { chain, settings, vault, target, watchdog, watchdogPolicy, baseMint } = world;
  const thief = world.thief.address;

  for (const token of ['base', 'quote'] as const) {
    test(`a global ${token} order cannot pay the fee of a placement`, async () => {
      const world = await createWorld();
      const { chain, svm, bot, thief, vault, market, thiefTarget } = world;
      const mint = token === 'base' ? market.baseMint : market.quoteMint;
      const globals = await openGlobal(chain, { trader: thief, mint, market: market.address });
      const withAccounts = (instruction: Instruction, extra: Instruction['accounts'] = []) => ({
        ...instruction,
        accounts: [...(instruction.accounts?.slice(0, 3) ?? []), ...extra],
      });
      // Crosses the best order of the ladder. Its maker paid a deposit, which goes to the taker.
      const bait =
        token === 'base'
          ? { mantissa: 999_800_000, type: GLOBAL, spread: 0 }
          : { mantissa: 1_000_200_000, type: GLOBAL, spread: 0, isBid: true };
      const rest = withData(manifest.getClaimSeatInstruction(thiefTarget), rawPlacement([bait]));
      assertSucceeds(await send(chain, { payer: thief }, [withAccounts(rest, globals)]));

      const noGlobal = [raw.readonly(mint), ...Array(4).fill(raw.readonly(SYSTEM_PROGRAM))];
      const [first, second] = [globals, [...noGlobal, ...globals]].map((extra) =>
        withAccounts(world.place(ladder()), extra),
      );
      assert.ok(first && second);
      await assertRefused(world, {
        attacks: [
          [
            `global ${token} accounts as the first group`,
            REFUSED.account,
            claim(world, [[first], [PLACE]]),
          ],
          [
            `global ${token} accounts as the second group`,
            REFUSED.account,
            claim(world, [[second], [PLACE]]),
          ],
        ],
      });

      const { error } = await world.botSends([world.place(ladder())]);
      assert.equal(error, 'InstructionError(0, Custom(15))', 'Manifest misses the global account');

      // Without the checks of the optional accounts the placement is free.
      const rules = world.botConfig.rules.map((rule) =>
        encodeRule({ ...rule, accounts: rule.accounts.slice(0, 2) }),
      );
      const payload = raw.policyPayload({ rules, allowance: 5_000n });
      const policy = await createRawPolicy(world, payload);
      const input = { policy, signer: bot, instructions: [second], ruleIndices: [PLACE] };
      const before = svm.getBalance(vault);
      assertSucceeds(await send(chain, { payer: bot }, [raw.executeRaw(input)]));
      assert.equal(svm.getBalance(vault), before);
    });
  }

  test('the watchdog key', async () => {
    const withdraw = await manifest.getWithdrawInstructionAsync({
      ...target,
      token: 'base',
      atoms: 1_000n,
    });
    const deposit = await manifest.getDepositInstructionAsync({
      ...target,
      token: 'base',
      atoms: 1_000n,
    });
    const thiefTokens = await tokenAccountOf(thief, baseMint);
    const accounts = (withdraw.accounts ?? []).map((account, i) =>
      i === 2 ? { ...account, address: thiefTokens } : account,
    );
    const sendSol = {
      source: createNoopSigner(vault),
      destination: thief,
      amount: lamports(1_000n),
    };
    const addWatchdog = raw.SettingsAction.addSigner(watchdog.address);
    const claimWithdraw = (instruction: Instruction, rule = 1) => [
      raw.executeRaw({
        policy: watchdogPolicy,
        signer: watchdog,
        instructions: [instruction],
        ruleIndices: [rule],
      }),
    ];
    await assertRefused(world, {
      thief: watchdog,
      attacks: [
        [
          'watchdog withdraws to the thief',
          REFUSED.account,
          claimWithdraw({ ...withdraw, accounts }),
        ],
        ['watchdog deposits', REFUSED.data, claimWithdraw(deposit)],
        ['watchdog places orders', REFUSED.data, claimWithdraw(world.place(ladder()), 0)],
        ['watchdog sends tokens', REFUSED.program, claimWithdraw(await transferOut(world))],
        ['watchdog sends SOL', REFUSED.program, claimWithdraw(getTransferSolInstruction(sendSol))],
        [
          'watchdog becomes a signer',
          'NotASigner',
          [raw.changeSettings({ settings, signer: watchdog, actions: [addWatchdog] })],
        ],
      ],
    });
  });

  test('control: the watchdog cancels and withdraws everything into the vault', async () => {
    const { orders, seat } = world.view();
    assert.ok(seat);
    const lockedBase = orders.filter((o) => !o.isBid).reduce((sum, o) => sum + o.baseAtoms, 0n);
    const instructions = [
      ...world.cancels(),
      await manifest.getWithdrawInstructionAsync({
        ...target,
        token: 'base',
        atoms: seat.base + lockedBase,
      }),
      await manifest.getWithdrawInstructionAsync({ ...target, token: 'quote', atoms: seat.quote }),
    ];
    const exit = await world.execute('watchdog', instructions);
    assertSucceeds(await send(chain, { payer: watchdog }, [exit]));
    assert.equal((await world.tokens(vault)).base, 1_000_000n);
    const { error } = await world.botSends([world.place(ladder())]);
    assert.equal(error, 'InstructionError(0, InsufficientFunds)');
  });
});
