/** What docs/security.md says about losses: the bound, and what lies outside of it. */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Instruction } from '@solana/kit';
import { encodeRule } from '../../src/codec.ts';
import * as scoped from '../../src/index.ts';
import * as manifest from '../../src/manifest/index.ts';
import { removePolicy } from '../support/account.ts';
import {
  assertSucceeds,
  claim,
  createRawPolicy,
  type RawOrder,
  REFUSED,
  rawPlacement,
  withData,
} from '../support/attack.ts';
import { send, setTime } from '../support/chain.ts';
import { openGlobal, setTokens, tokenAccountOf } from '../support/market.ts';
import { createRandom } from '../support/random.ts';
import * as raw from '../support/squads.ts';
import { createWorld, ladder, PERIOD_SECONDS, type World } from '../support/world.ts';

const MIN = 0.998;
const MAX = 1.002;
/** The first and the last mantissa that the rule allows, with exponent -9. */
const LOWEST = 998_000_128n;
const HIGHEST = 1_001_999_871n;
const UNIT = 1_000_000_000n;
const EVERYTHING = 10n ** 9n;
const DEPOSIT = { base: 100_000_000n, quote: 100_000_000n };
const IMMEDIATE_OR_CANCEL = 1;
const POST_ONLY = 2;
const GLOBAL = 3;

const worthOf = async ({ holdings }: World, fair: number) => {
  const { base, quote } = await holdings();
  return Number(base) * fair + Number(quote);
};

const thiefPlaces = ({ chain, thief, thiefTarget }: World, orders: RawOrder[]) => {
  const placement = withData(manifest.getClaimSeatInstruction(thiefTarget), rawPlacement(orders));
  return send(chain, { payer: thief }, [placement]);
};

/** The thief waits at both ends of the band. */
const setTrap = async (world: World) => {
  const order = { baseAtoms: 10n ** 11n, type: POST_ONLY, spread: 0 };
  const bid = { ...order, mantissa: Number(LOWEST), isBid: true };
  const ask = { ...order, mantissa: Number(HIGHEST) };
  assertSucceeds(await thiefPlaces(world, [bid, ask]));
};

/** One placement that sells everything at the lower end, buys at the upper end, and so on. */
async function steal(world: World, orderCount: number) {
  let { base, quote } = await world.holdings();
  const orders: manifest.ManifestReverseOrder[] = [];
  let isSale = base >= quote;
  for (let i = 0; i < orderCount; i += 1, isSale = !isSale) {
    const baseAtoms = isSale ? base : (quote * UNIT) / HIGHEST - 1n;
    if (isSale) {
      orders.push({ side: 'ask', price: '0.998000128', baseAtoms });
      base = 0n;
      quote += (baseAtoms * LOWEST) / UNIT;
    } else {
      orders.push({ side: 'bid', price: '1.001999871', baseAtoms });
      base += baseAtoms;
      quote -= (baseAtoms * HIGHEST) / UNIT + 1n;
    }
  }
  return world.botSends([world.place(orders)]);
}

describe('loss inside the band', () => {
  for (const [fair, orderCount] of [
    [1, 1],
    [1, 2],
    [1, 10],
    [0.9985, 6],
    [1.0015, 6],
  ] as const) {
    test(`stays under the bound at a fair price of ${fair} with ${orderCount} orders`, async () => {
      const placements = 4;
      const world = await createWorld({
        placementsPerPeriod: BigInt(placements),
        orderCount,
        maxBaseAtomsPerOrder: EVERYTHING,
        reverseSpread: 256,
        deposit: DEPOSIT,
      });
      const start = world.svm.getClock().unixTimestamp;
      const deposit = await worthOf(world, fair);
      await setTrap(world);
      for (const window of [0n, 1n]) {
        setTime(world.svm, start + PERIOD_SECONDS + window);
        for (let i = 0; i < placements; i += 1) assertSucceeds(await steal(world, orderCount));
        const { error } = await steal(world, orderCount);
        assert.equal(error, REFUSED.allowance);
      }
      const loss = deposit - (await worthOf(world, fair));
      const edge = Math.max(1 - fair / MAX, 1 - MIN / fair);
      const bound = deposit * (1 - (1 - edge) ** (2 * placements * orderCount + 1));
      const basisPoints = (part: number) => ((part / deposit) * 10_000).toFixed(1);
      console.log(
        `fair ${fair}, ${orderCount} orders: lost ${basisPoints(loss)} bp, bound ${basisPoints(bound)} bp`,
      );
      assert.ok(loss > 0 && loss < bound, `${loss} is not below ${bound}`);
      const { market, priceBand } = world;
      const limits = { orderCount, reverseSpread: 65_535, maxBaseAtomsPerOrder: 1n };
      const funds = { baseAtoms: DEPOSIT.base, quoteAtoms: DEPOSIT.quote, restingOrders: 0 };
      const rules = [manifest.getPlaceReverseOrdersRule({ ...world.target, ...limits, priceBand })];
      const placementsPerPeriod = placements;
      const input = { market, rules, fairPrice: `${fair}`, placementsPerPeriod, ...funds };
      const rounding = Math.ceil((2 * placements * orderCount * 1e8) / limits.reverseSpread);
      const difference = Number(manifest.getLossBound(input).lossQuoteAtoms) - bound - rounding;
      assert.ok(Math.abs(difference) < deposit / 1e5, `${difference}`);
      assert.ok(loss > bound / 3, 'the thief did not try hard enough');
    });
  }

  test('an order that rests since an earlier period adds one turnover', async () => {
    const world = await createWorld({
      placementsPerPeriod: 1n,
      orderCount: 1,
      maxBaseAtomsPerOrder: EVERYTHING,
      reverseSpread: 256,
      deposit: { base: 200_000_000n, quote: 1_000n },
    });
    const start = world.svm.getClock().unixTimestamp;
    assertSucceeds(await steal(world, 1)); // rests, because the trap is not set yet
    const deposit = await worthOf(world, 1);

    setTime(world.svm, start + 2n * PERIOD_SECONDS - 1n);
    const take = { baseAtoms: EVERYTHING, type: IMMEDIATE_OR_CANCEL, spread: 0 };
    assertSucceeds(await thiefPlaces(world, [{ ...take, mantissa: Number(LOWEST), isBid: true }]));
    assertSucceeds(await world.botSends(world.cancels()));
    await setTrap(world);
    assertSucceeds(await steal(world, 1));
    setTime(world.svm, start + 2n * PERIOD_SECONDS + 1n);
    assertSucceeds(await steal(world, 1));

    const loss = deposit - (await worthOf(world, 1));
    const boundOf = (turnovers: number) => deposit * (1 - MIN ** turnovers);
    assert.ok(loss > boundOf(2) && loss < boundOf(3), `${loss} of ${deposit}`);
  });

  test('with the fair price outside the band the bound is most of the money', async () => {
    const fair = 2;
    const world = await createWorld({
      placementsPerPeriod: 1n,
      orderCount: 1,
      maxBaseAtomsPerOrder: EVERYTHING,
      reverseSpread: 256,
      deposit: DEPOSIT,
    });
    const deposit = await worthOf(world, fair);
    await setTrap(world);
    assertSucceeds(await steal(world, 1));
    const loss = deposit - (await worthOf(world, fair));
    const bound = deposit * (1 - (MIN / fair) ** 3);
    assert.ok(loss > deposit * 0.3 && loss < bound, `${loss} of ${deposit}`);
  });
});

test('after a move of the band, an order from before loses more than the bound', async () => {
  const world = await createWorld({
    placementsPerPeriod: 1n,
    orderCount: 1,
    maxBaseAtomsPerOrder: EVERYTHING,
    reverseSpread: 256,
    deposit: { base: 200_000_000n, quote: 1_000n },
  });
  const { chain, owner, botConfig, target } = world;
  const start = world.svm.getClock().unixTimestamp;
  assertSucceeds(await steal(world, 1)); // rests, because no trap is set

  const [min, max, fair] = [1.003, 1.007, 1.005];
  const rule = manifest.getPlaceReverseOrdersRule({
    ...target,
    priceBand: { min: `${min}`, max: `${max}` },
    orderCount: 1,
    maxBaseAtomsPerOrder: EVERYTHING,
    reverseSpread: 256,
  });
  await world.addPolicy({ ...botConfig, rules: [manifest.getCancelOrderRule(target), rule] });
  const remove = removePolicy(owner, world.policies.bot);
  assertSucceeds(await send(chain, { payer: owner }, [remove]));
  setTime(world.svm, start + 2n * PERIOD_SECONDS);

  const deposit = await worthOf(world, fair);
  const take = { baseAtoms: EVERYTHING, type: IMMEDIATE_OR_CANCEL, spread: 0 };
  assertSucceeds(await thiefPlaces(world, [{ ...take, mantissa: Number(LOWEST), isBid: true }]));
  const loss = deposit - (await worthOf(world, fair));
  const edge = Math.max(1 - fair / max, 1 - min / fair);
  assert.ok(loss > deposit * (1 - (1 - edge) ** 3), `${loss} of ${deposit}`);
});

test('orders that come back lose on every swing of the fair price', async () => {
  const world = await createWorld({ placementsPerPeriod: 1n, reverseSpread: 256 });
  const { chain, thief, thiefTarget, priceBand } = world;
  const order = { side: 'bid', price: '1', baseAtoms: 100_000n } as const;
  assertSucceeds(await world.botSends([world.place([order, order, order, order, order, order])]));
  const startWorth = await worthOf(world, 1);
  let earnedByThief = 0;
  for (let swing = 0; swing < 10; swing += 1) {
    for (const [side, price, fair] of [
      ['ask', '0.999', 0.999],
      ['bid', '1.001', 1.001],
    ] as const) {
      const before = await worthOf(world, fair);
      const orders = [{ side, price, baseAtoms: 600_000n }];
      const take = manifest.getPlaceReverseOrdersInstruction({
        ...thiefTarget,
        priceBand,
        reverseSpread: 256,
        orders,
      });
      assertSucceeds(await send(chain, { payer: thief }, [take]));
      earnedByThief += before - (await worthOf(world, fair));
    }
  }
  assert.ok(earnedByThief > startWorth * 0.005, `${earnedByThief} of ${startWorth}`);
});

describe('a full fill can cost one quote atom, without a new placement', () => {
  for (const [reverseSpread, baseAtoms, lost] of [
    [3_072, 5_003n, 30n],
    [3_072, 40_009n, 0n],
  ] as const) {
    test(`30 round trips of ${baseAtoms} atoms at spread ${reverseSpread}`, async () => {
      const world = await createWorld({ placementsPerPeriod: 1n, orderCount: 1, reverseSpread });
      const order = { side: 'bid', price: '1.0001', baseAtoms } as const;
      assertSucceeds(await world.botSends([world.place([order])]));
      const before = await world.holdings();
      const take = { baseAtoms, type: IMMEDIATE_OR_CANCEL, spread: 0 };
      const roundTrip = [
        { ...take, mantissa: 998_000_000 },
        { ...take, mantissa: 1_002_000_000, isBid: true },
      ];
      assertSucceeds(await thiefPlaces(world, Array(30).fill(roundTrip).flat()));
      const { base, quote } = await world.holdings();
      assert.deepEqual([base, quote], [before.base, before.quote - lost]);
    });
  }
});

test('rounding never costs more than about 1e8 / reverseSpread quote atoms for each order', async () => {
  const reverseSpread = 3_072;
  for (const [sizes, limit] of [
    [[49_000_003n, 49_000_009n], 0n],
    [[2_003n, 1_009n], 3_012n],
    [[20_003n, 10_009n], 30_012n],
  ] as const) {
    const world = await createWorld({
      placementsPerPeriod: 1n,
      orderCount: 2,
      maxBaseAtomsPerOrder: EVERYTHING,
      reverseSpread,
      deposit: DEPOSIT,
    });
    const [first, second] = sizes;
    const order = { side: 'bid' } as const;
    const placement = world.place([
      { ...order, price: '0.999730001', baseAtoms: first },
      { ...order, price: '0.999870001', baseAtoms: second },
    ]);
    assertSucceeds(await world.botSends([placement]));
    const before = await worthOf(world, 1);
    const take = { baseAtoms: EVERYTHING / 10n, type: IMMEDIATE_OR_CANCEL, spread: 0 };
    const roundTrip = [
      { ...take, mantissa: 998_000_000 },
      { ...take, mantissa: 1_002_000_000, isBid: true },
    ];
    for (let i = 0; i < 100; i += 1) {
      assertSucceeds(await thiefPlaces(world, Array(42).fill(roundTrip).flat()));
    }
    const lost = BigInt(Math.round(before - (await worthOf(world, 1))));
    assert.ok(lost <= limit, `${sizes} lost ${lost}`);
  }
});

test('eight orders whose rounding a stranger takes completely', async () => {
  const world = await createWorld({
    placementsPerPeriod: 4n,
    priceBand: { min: '0.999', max: '1.001' },
    orderCount: 2,
    reverseSpread: 3_072,
    deposit: { base: 1_250_000n, quote: 1_250_000n },
  });
  const bids = Array.from({ length: 8 }, (_, i) => ({
    mantissa: 1e9 - (30_750 + 137 * i),
    isBid: true,
    baseAtoms: 30_000n,
    spread: 3_072,
  }));
  for (let i = 0; i < 8; i += 2) {
    assertSucceeds(
      await world.botSends([withData(world.place(ladder()), rawPlacement(bids.slice(i, i + 2)))]),
    );
  }
  const before = await worthOf(world, 1);
  const take = { baseAtoms: EVERYTHING, type: IMMEDIATE_OR_CANCEL, spread: 0 };
  const roundTrip = [
    { ...take, mantissa: 999_000_000 },
    { ...take, mantissa: 1_001_000_000, isBid: true },
  ];
  for (let i = 0; i < 1_000 && world.view().orders.length > 0; i += 1) {
    assertSucceeds(await thiefPlaces(world, Array(42).fill(roundTrip).flat()));
  }
  assert.equal(before - (await worthOf(world, 1)), 240_000);
  const { market, botConfig } = world;
  const { rules } = botConfig;
  const funds = { baseAtoms: 1_250_000n, quoteAtoms: 1_250_000n, restingOrders: 0 };
  const input = { market, rules, fairPrice: '1', placementsPerPeriod: 4, ...funds };
  // 16 orders in two windows: 1.7% by bad prices and 520,834 atoms by rounding.
  const expected = { lossQuoteAtoms: 562_993n, depositQuoteAtoms: 2_500_000n };
  assert.deepEqual(manifest.getLossBound(input), expected);
});

/**
 * The ask comes back as a bid at the price of the small order and so refills it. What a stranger
 * takes that way, without the key.
 */
async function drainBySpreads(world: World): Promise<number> {
  const before = await worthOf(world, 1);
  const take = { baseAtoms: EVERYTHING, type: IMMEDIATE_OR_CANCEL, spread: 0 };
  const roundTrip = [
    { ...take, mantissa: 999_000_000 },
    { ...take, mantissa: 999_999_500, isBid: true },
  ];
  for (let i = 0; i < 500; i += 1) {
    const bid = world.view().orders.find(({ isBid }) => isBid);
    assert.ok(bid);
    const refill = { ...take, baseAtoms: 3_300n - bid.baseAtoms, mantissa: 1e9, isBid: true };
    if (bid.baseAtoms < 1_000n) assertSucceeds(await thiefPlaces(world, [refill]));
    assertSucceeds(await thiefPlaces(world, Array(42).fill(roundTrip).flat()));
  }
  return before - (await worthOf(world, 1));
}
const LARGE_ASK = { mantissa: 1_000_000_000, baseAtoms: 2_400_000n, spread: 25_700 };
const SMALL_BID = { mantissa: 999_743_000, isBid: true, baseAtoms: 3_300n, spread: 25_600 };

test('with two spreads in one placement, rounding would take everything', async () => {
  const limits = { orderCount: 2, maxBaseAtomsPerOrder: EVERYTHING, reverseSpread: 25_600 };
  const world = await createWorld({ ...limits, deposit: { base: 2_500_000n, quote: 5_000n } });
  const placement = withData(world.place(ladder()), rawPlacement([LARGE_ASK, SMALL_BID]));
  const refused = await send(world.chain, { payer: world.bot }, claim(world, [[placement], [1]]));
  assert.equal(refused.error, REFUSED.data);

  const rules = world.botConfig.rules.map((rule) => ({
    ...rule,
    data: rule.data.filter(({ value }) => value !== BigInt(limits.reverseSpread)),
  }));
  const policy = await createRawPolicy(world, raw.policyPayload({ rules: rules.map(encodeRule) }));
  const input = { policy, signer: world.bot, instructions: [placement], ruleIndices: [1] };
  assertSucceeds(await send(world.chain, { payer: world.bot }, [raw.executeRaw(input)]));
  assert.ok((await drainBySpreads(world)) > (2 * 2 * 1e8) / limits.reverseSpread);
});

test('with two spreads, a small order gains as soon as the spread earns more than one atom', async () => {
  const limits = { orderCount: 2, maxBaseAtomsPerOrder: EVERYTHING, reverseSpread: 25_600 };
  const world = await createWorld({ ...limits, deposit: { base: 2_500_000n, quote: 60_000n } });
  const orders = [LARGE_ASK, { ...SMALL_BID, baseAtoms: 8_000n }]; // above 1e8 / 25,600 = 3,906
  const placement = withData(world.place(ladder()), rawPlacement(orders));
  const rules = world.botConfig.rules.map((rule) => ({
    ...rule,
    data: rule.data.filter(({ value }) => value !== BigInt(limits.reverseSpread)),
  }));
  const policy = await createRawPolicy(world, raw.policyPayload({ rules: rules.map(encodeRule) }));
  const input = { policy, signer: world.bot, instructions: [placement], ruleIndices: [1] };
  assertSucceeds(await send(world.chain, { payer: world.bot }, [raw.executeRaw(input)]));
  assert.ok((await drainBySpreads(world)) <= 0);
});

test('two placement rules with different spreads in one policy break the bound', async () => {
  const limits = { orderCount: 1, maxBaseAtomsPerOrder: EVERYTHING, reverseSpread: 25_600 };
  const priceBand = { min: '0.9997', max: '1.0003' };
  const deposit = { base: 2_500_000n, quote: 5_000n };
  const world = await createWorld({ ...limits, priceBand, deposit, placementsPerPeriod: 2n });
  const { chain, bot, market, target, botConfig } = world;
  const other = manifest.getPlaceReverseOrdersRule({
    ...target,
    ...limits,
    priceBand,
    reverseSpread: 25_700,
  });
  // The program and the core do not know what a spread is. Only `getLossBound` refuses the rules.
  const rules = [...botConfig.rules, other];
  const policy = await world.addPolicy({ ...botConfig, rules });
  const instructions = [SMALL_BID, LARGE_ASK].map((order) =>
    withData(world.place(ladder().slice(0, 1)), rawPlacement([order])),
  );
  const both = await scoped.getExecutePolicyInstructionAsync({ policy, signer: bot, instructions });
  assertSucceeds(await send(chain, { payer: bot }, [both]));

  const funds = { baseAtoms: deposit.base, quoteAtoms: deposit.quote };
  const input = { market, fairPrice: '1', ...funds };
  const boundOf = (rules: readonly scoped.InstructionRule[]) =>
    manifest.getLossBound({ ...input, rules, placementsPerPeriod: 2, restingOrders: 0 });
  assert.throws(() => boundOf(rules), { code: 'INVALID_INPUT', message: /25600, 25700/ });
  const bound = boundOf(botConfig.rules);
  assert.ok((await drainBySpreads(world)) > Number(bound.lossQuoteAtoms));
});

test('partial fills at one price never cost the vault its rounding', async () => {
  const random = createRandom(7);
  const decimals: [number, number][] = [
    [8, 8],
    [6, 2],
    [0, 2],
  ];
  for (let i = 0; i < 24; i += 1) {
    const [baseDecimals, quoteDecimals] = decimals[i % 3] ?? [8, 8];
    const price = `${1 + random(3)}.${100 + random(900)}`;
    const priceBand = { min: '0.1', max: '5' };
    const deposit = { base: 10n ** 9n, quote: 10n ** 9n };
    const input = { baseDecimals, quoteDecimals, priceBand, deposit, reverseSpread: 256 };
    const world = await createWorld(input);
    const { chain, thief, thiefTarget } = world;
    const side = i % 2 === 0 ? 'bid' : 'ask';
    const order = { side, price, baseAtoms: 10_000n } as const;
    assertSucceeds(await world.botSends([world.place([order, order, order, order, order, order])]));
    const atomPrice = Number(price) * 10 ** (quoteDecimals - baseDecimals);
    const before = await worthOf(world, atomPrice);
    for (let fill = 0; fill < 60; fill += 1) {
      const taker =
        random(2) === 0
          ? ({ side: 'bid', price: '4.9' } as const)
          : ({ side: 'ask', price: '0.11' } as const);
      const orders = [{ ...taker, baseAtoms: BigInt(1 + random(40)) }];
      const take = manifest.getPlaceReverseOrdersInstruction({
        ...thiefTarget,
        priceBand,
        reverseSpread: 256,
        orders,
      });
      assertSucceeds(await send(chain, { payer: thief }, [take]));
      const rest = world.cancels(thief.address);
      if (rest.length > 0) assertSucceeds(await send(chain, { payer: thief }, rest));
      assert.ok((await worthOf(world, atomPrice)) >= before - 1e-6, `market ${i}, fill ${fill}`);
    }
  }
});

test('each global order of the vault gives a thief one more placement', async () => {
  const world = await createWorld({ placementsPerPeriod: 1n });
  const { chain, svm, bot, thief, vault, market, target } = world;
  const mint = market.quoteMint;
  const globals = await openGlobal(chain, { trader: thief, mint, market: market.address });
  const [mintAccount, global, globalVault, , tokenProgram] = globals;
  const seat = manifest.getClaimSeatInstruction(target);
  const [trader, , system] = seat.accounts ?? [];
  assert.ok(mintAccount && global && globalVault && tokenProgram && trader && system);

  // The owner places five, which neither the library nor the policy can do.
  await setTokens(chain, { owner: vault, mint, amount: 1_000n });
  const tokens = raw.writable(await tokenAccountOf(vault, mint));
  const withGlobals = (instruction: Instruction): Instruction => ({
    ...instruction,
    accounts: [...(instruction.accounts?.slice(0, 3) ?? []), ...globals],
  });
  const orders = Array.from({ length: 5 }, (_, i) => ({
    mantissa: 900_000_000 + i * 1_000,
    isBid: true,
    baseAtoms: 10n,
    type: GLOBAL,
    spread: 0,
  }));
  const becomeTrader = { ...seat, accounts: [trader, global, system], data: raw.u8(8) };
  const deposit = {
    ...seat,
    accounts: [trader, global, mintAccount, globalVault, tokens, tokenProgram],
    data: raw.concat(raw.u8(9), raw.u64(1_000)),
  };
  const rest = withGlobals(withData(seat, rawPlacement(orders)));
  assertSucceeds(await world.ownerRuns([becomeTrader, deposit, rest]));

  const cancels = world.cancels().map(withGlobals);
  const place = world.place(ladder(100n));
  assertSucceeds(await world.botSends([place]));
  assert.equal((await world.botSends([place])).error, REFUSED.allowance);
  const before = svm.getBalance(vault);
  for (const cancel of cancels) {
    const both = claim(world, [
      [cancel, place],
      [0, 1],
    ]);
    assertSucceeds(await send(chain, { payer: bot }, both));
  }
  assert.equal(svm.getBalance(vault), before);
  assert.equal(world.view().orders.length, 36);
});
