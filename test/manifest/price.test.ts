import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { address, createNoopSigner, getU32Decoder } from '@solana/kit';
import * as manifest from '../../src/manifest/index.ts';
import { toMantissa, toMantissaBand } from '../../src/manifest/price.ts';

const key = address('11111111111111111111111111111111');
const marketOf = (baseDecimals: number, quoteDecimals: number): manifest.ManifestMarket => ({
  address: key,
  baseMint: key,
  quoteMint: key,
  baseDecimals,
  quoteDecimals,
});
const market = marketOf(8, 8);
const invalid = (message: RegExp) => ({
  name: 'ScopedSignerError',
  code: 'INVALID_INPUT',
  message,
});

test('one exponent for the band, rounded inwards to steps of 256', () => {
  const band = toMantissaBand(market, { min: '0.998', max: '1.002' });
  assert.equal(band.exponent, -9);
  assert.ok(band.min >= 998_000_000n && band.min < 998_000_256n && band.min % 256n === 0n);
  assert.ok(band.max <= 1_002_000_000n && band.max > 1_001_999_744n && band.max % 256n === 255n);
});

test('decimals 9/6 and 6/9', () => {
  const priceBand = { min: '150', max: '160' };
  // 160 quote per base are 0.16 quote atoms per base atom with 9/6, and 160,000 with 6/9.
  assert.equal(toMantissaBand(marketOf(9, 6), priceBand).exponent, -10);
  assert.equal(toMantissaBand(marketOf(6, 9), priceBand).exponent, -4);
  const scale = { name: 'price', market: marketOf(9, 6), exponent: -10, rounding: 'down' } as const;
  assert.equal(toMantissa('160', scale), 1_600_000_000n);
});

test('bids round down and asks round up', () => {
  const scale = { name: 'price', market, exponent: -9 };
  assert.equal(toMantissa('1.0000000019', { ...scale, rounding: 'down' }), 1_000_000_001n);
  assert.equal(toMantissa('1.0000000011', { ...scale, rounding: 'up' }), 1_000_000_002n);
});

describe('refused bands', () => {
  test('a limit that is no decimal', () => {
    const priceBand = { min: '1,0', max: '2' };
    assert.throws(() => toMantissaBand(market, priceBand), invalid(/priceBand.min is "1,0"/));
  });
  const bands: [string, string][] = [
    ['1.002', '0.998'],
    ['0', '1'],
    ['1.00000001', '1.00000002'],
    ['1', '5000000000'],
  ];
  for (const [min, max] of bands) {
    test(`${min} to ${max}`, () => {
      assert.throws(() => toMantissaBand(market, { min, max }), invalid(/priceBand is/));
    });
  }
  test('control: the highest price that fits', () => {
    assert.equal(toMantissaBand(market, { min: '1', max: '4294967295' }).exponent, 0);
  });
});

describe('refused orders', () => {
  const priceBand = { min: '0.998', max: '1.002' };
  const order = { side: 'bid', price: '1', baseAtoms: 1n } as const;
  const place = (orders: manifest.ManifestReverseOrder[], reverseSpread = 256) =>
    manifest.getPlaceReverseOrdersInstruction({
      vault: key,
      market,
      priceBand,
      reverseSpread,
      orders,
    });
  for (const price of ['NaN', '', '-1', '1e0', '1.', '.5', ' 1', 'Infinity', '0x1', '1,0']) {
    test(`price "${price}"`, () => {
      assert.throws(() => place([{ ...order, price }]), invalid(/expected a decimal string/));
    });
  }
  test('a price that is a number, because it may have lost digits', () => {
    const changed = Object.assign({ ...order }, { price: Number('1') });
    assert.throws(
      () => place([changed]),
      invalid(/orders\[0\].price is "1", expected a decimal string/),
    );
  });
  test('prices outside the band', () => {
    for (const price of ['0.997999', '1.002001', '5']) {
      assert.throws(
        () => place([order, { ...order, price }]),
        invalid(/orders\[1\].price is .*, expected 0.998 to 1.002/),
      );
    }
  });
  test('a bid never pays more than asked, an ask never takes less', () => {
    const mantissaOf = (side: 'bid' | 'ask') => {
      const { data } = place([{ ...order, side, price: '1.00000000055' }]);
      return getU32Decoder().decode(data ?? new Uint8Array(), 18);
    };
    assert.deepEqual([mantissaOf('bid'), mantissaOf('ask')], [1_000_000_000, 1_000_000_001]);
  });
  test('amounts, spreads and counts out of range', () => {
    assert.throws(() => place([{ ...order, baseAtoms: 0n }]), invalid(/baseAtoms is 0/));
    assert.throws(() => place([{ ...order, baseAtoms: 2n ** 64n }]), invalid(/baseAtoms/));
    assert.throws(() => place([order], 65_536), invalid(/reverseSpread/));
    assert.throws(() => place([order], 255), invalid(/reverseSpread is 255/));
    assert.throws(() => place([order], Number.NaN), invalid(/reverseSpread/));
    assert.throws(() => place([]), invalid(/orders.length is 0/));
    assert.throws(() => place(Array.from({ length: 11 }, () => order)), invalid(/orders.length/));
  });
  test('an unknown side or token, and a number instead of a bigint', async () => {
    const changed = (fields: Record<string, unknown>) => Object.assign({ ...order }, fields);
    assert.throws(() => place([changed({ side: 'buy' })]), invalid(/orders\[0\].side is "buy"/));
    assert.throws(() => place([changed({ baseAtoms: 1 })]), invalid(/is 1, expected a bigint/));
    const deposit = { vault: key, market, token: 'base', atoms: 1n } as const;
    const input = Object.assign({ ...deposit }, { token: 'BASE' });
    await assert.rejects(manifest.getDepositInstructionAsync(input), invalid(/token is "BASE"/));
  });
  test('rules out of range', () => {
    const limits = { orderCount: 6, maxBaseAtomsPerOrder: 1n, reverseSpread: 256 };
    const input = { vault: key, market, priceBand, ...limits };
    const rule = (changed: Partial<typeof input>) => () =>
      manifest.getPlaceReverseOrdersRule({ ...input, ...changed });
    assert.throws(rule({ orderCount: 0 }), invalid(/orderCount is 0/));
    assert.throws(rule({ orderCount: 11 }), invalid(/orderCount is 11/));
    assert.throws(rule({ maxBaseAtomsPerOrder: 0n }), invalid(/maxBaseAtomsPerOrder is 0/));
    assert.throws(rule({ reverseSpread: 255 }), invalid(/reverseSpread is 255/));
    assert.throws(rule({ reverseSpread: 65_536 }), invalid(/reverseSpread is 65536/));
    assert.doesNotThrow(rule({ reverseSpread: 65_535 }));
  });
  test('other instructions out of range', async () => {
    const target = { vault: key, market };
    const cancel = { ...target, sequenceNumber: -1n, orderIndex: null };
    assert.throws(
      () => manifest.getCancelOrderInstruction(cancel),
      invalid(/sequenceNumber is -1/),
    );
    const badHint = { ...target, sequenceNumber: 1n, orderIndex: -1 };
    assert.throws(() => manifest.getCancelOrderInstruction(badHint), invalid(/orderIndex is -1/));
    const deposit = manifest.getDepositInstructionAsync({ ...target, token: 'base', atoms: 0n });
    await assert.rejects(deposit, invalid(/atoms is 0/));
    const withdraw = manifest.getWithdrawInstructionAsync({ ...target, token: 'quote', atoms: 0n });
    await assert.rejects(withdraw, invalid(/atoms is 0/));
    const expand = { payer: createNoopSigner(key), market, freeBlocks: 0 };
    assert.throws(() => manifest.getExpandMarketInstruction(expand), invalid(/freeBlocks is 0/));
  });
});

describe('getLossBound', () => {
  const limits = {
    vault: key,
    market,
    priceBand: { min: '0.999', max: '1.001' },
    orderCount: 2,
    maxBaseAtomsPerOrder: 1n,
    reverseSpread: 25_600,
  };
  const placement = (changed: Partial<typeof limits> = {}) =>
    manifest.getPlaceReverseOrdersRule({ ...limits, ...changed });
  const input = {
    market,
    rules: [placement()],
    fairPrice: '1',
    placementsPerPeriod: 4,
    restingOrders: 0,
    baseAtoms: 10n ** 8n,
    quoteAtoms: 10n ** 8n,
  };
  const boundOf = (changed: Partial<typeof input>) =>
    Number(manifest.getLossBound({ ...input, ...changed }).lossQuoteAtoms);
  const isNear = (actual: number, expected: number) =>
    assert.ok(Math.abs(actual / expected - 1) < 1e-3, `${actual}, expected ${expected}`);

  test('adds bad prices and rounding', () => {
    isNear(boundOf({}), 2e8 * (1 - 1 / 1.001 ** 17) + 16 * 3_906.25);
    isNear(boundOf({ restingOrders: 10 }) - boundOf({}), 10 * 3_906.25);
  });
  test('grows with the distance of the fair price', () => {
    isNear(boundOf({ fairPrice: '1.001' }) - 62_500, 2.001e8 * (1 - (0.999 / 1.001) ** 17));
    isNear(boundOf({ fairPrice: '2' }), 3e8);
  });
  test('counts base tokens in quote atoms for any decimals', () => {
    const market = marketOf(9, 6);
    const changed = {
      market,
      rules: [placement({ market, priceBand: { min: '149', max: '151' } })],
    };
    const deposit = { baseAtoms: 10n ** 9n, quoteAtoms: 0n };
    const bound = boundOf({ ...changed, ...deposit, fairPrice: '150' });
    isNear(bound, 150e6 * (1 - (149 / 150) ** 17) + 62_500);
  });
  test('returns the deposit in quote atoms too, for 8 and 6 decimals', () => {
    const market = marketOf(8, 6);
    const changed = { ...input, market, rules: [placement({ market })] };
    const { lossQuoteAtoms, depositQuoteAtoms } = manifest.getLossBound(changed);
    // One base token is worth 1e6 quote atoms, and there are 100 quote tokens.
    assert.equal(depositQuoteAtoms, 101_000_000n);
    isNear(Number(lossQuoteAtoms), 101e6 * (1 - 1 / 1.001 ** 17) + 62_500);
    const odd = manifest.getLossBound({ ...changed, baseAtoms: 199n, quoteAtoms: 0n });
    assert.deepEqual(odd, { lossQuoteAtoms: 2n, depositQuoteAtoms: 1n });
  });
  test('is never below the exact value', () => {
    for (const [fairPrice, fair] of [
      ['0.9999999991', 9_999_999_991n],
      ['1.0004999999', 10_004_999_999n],
      ['0.9990000641', 9_990_000_641n],
    ] as const) {
      const deposit = 10n ** 12n;
      const priceBand = { min: '0.999', max: '1.002' };
      const rules = [placement({ priceBand, orderCount: 1 })];
      const funds = { baseAtoms: 0n, quoteAtoms: deposit };
      const changed = { ...input, rules, placementsPerPeriod: 1, ...funds, fairPrice };
      // The first and the last mantissa of the band, in the unit of `fair`.
      const [min, max] = [9_990_000_640n, 10_019_998_710n];
      const pairs = [
        [fair, max],
        [min, fair],
      ] as const;
      const { lossQuoteAtoms: loss } = manifest.getLossBound(changed);
      // Three turnovers at the worse of both prices, and two orders by 1e8 / 25,600.
      const exact = pairs.map(([low, high]) => {
        const left = (deposit * low ** 3n) / high ** 3n;
        return deposit - left + 7_812n;
      });
      const isTight = exact.some((value) => loss <= value + 3n);
      assert.ok(isTight && exact.every((value) => loss >= value), `${loss}, exact ${exact}`);
    }
  });
  test('is never more than everything', () => {
    assert.equal(boundOf({ baseAtoms: 0n, quoteAtoms: 1_000n }), 1_000);
  });
  test('takes the orders and the prices from the rules, the worst of each', () => {
    const wide = { min: '0.99', max: '1.001' };
    isNear(boundOf({ rules: [placement({ orderCount: 10 })] }) - 312_500, 2e8 * (1 - 1.001 ** -81));
    isNear(boundOf({ rules: [placement({ priceBand: wide })] }) - 62_500, 2e8 * (1 - 0.99 ** 17));
    // The band up to 5 has another exponent.
    for (const [priceBand, left] of [
      [wide, 0.99],
      [{ min: '0.999', max: '5' }, 1 / 5],
    ] as const) {
      const rules = [placement(), placement({ orderCount: 10 }), placement({ priceBand })];
      for (const ordered of [rules, rules.toReversed()]) {
        isNear(boundOf({ rules: ordered }), Math.min(2e8, 2e8 * (1 - left ** 81) + 312_500));
      }
    }
  });
  test('refuses rules with two reverse spreads, and none that places orders', async () => {
    const target = { vault: key, market };
    const cancel = manifest.getCancelOrderRule(target);
    const withdraw = await manifest.getWithdrawRuleAsync(target);
    const other = placement({ reverseSpread: 3_072 });
    const elsewhere = {
      ...market,
      address: address('SysvarC1ock11111111111111111111111111111111'),
    };
    const ignored = [
      ...[cancel, withdraw, { ...other, programAddress: key }],
      placement({ market: elsewhere, reverseSpread: 3_072 }),
    ];
    assert.equal(boundOf({ rules: [...ignored, placement(), placement()] }), boundOf({}));
    for (const [rules, found] of [
      [[placement(), cancel, other], '25600, 3072'],
      [ignored, 'none'],
    ] as const) {
      const message = `rules place orders on this market with the reverse spreads ${found}, expected one`;
      assert.throws(() => boundOf({ rules: [...rules] }), { code: 'INVALID_INPUT', message });
    }
  });
  test('refuses values out of range', () => {
    assert.throws(() => boundOf({ fairPrice: '0' }), invalid(/fairPrice/));
    assert.throws(() => boundOf({ placementsPerPeriod: 0.5 }), invalid(/placementsPerPeriod/));
    assert.throws(() => boundOf({ restingOrders: -1 }), invalid(/restingOrders is -1/));
    assert.throws(() => boundOf({ baseAtoms: -1n }), invalid(/baseAtoms is -1/));
  });
});
