import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { address } from '@solana/kit';
import { encodeRule } from '../../src/codec.ts';
import * as manifest from '../../src/manifest/index.ts';

test('the bytes of the rules are the same in every compatible version', async () => {
  const market = {
    address: address('SysvarC1ock11111111111111111111111111111111'),
    baseMint: address('SysvarRent111111111111111111111111111111111'),
    quoteMint: address('SysvarS1otHashes111111111111111111111111111'),
    baseDecimals: 9,
    quoteDecimals: 6,
  };
  const target = { vault: address('11111111111111111111111111111111'), market };
  const placement = {
    ...target,
    priceBand: { min: '150', max: '160.5' },
    orderCount: 2,
    maxBaseAtomsPerOrder: 5_000n,
    reverseSpread: 3_072,
  };
  const rules = [
    manifest.getCancelOrderRule(target),
    manifest.getPlaceReverseOrdersRule(placement),
    await manifest.getWithdrawRuleAsync(target),
  ];
  const hashes = rules.map((rule) => createHash('sha256').update(encodeRule(rule)).digest('hex'));
  // Instructions of this version have to fit policies of an older one. A change here is a breaking
  // version: say in the changelog that existing policies have to be replaced.
  assert.deepEqual(hashes, [
    '70ce221a021c017bce6053577fc0d3137f6cb5932059b01635e16ecc6a1491c3',
    '155f7b073bdfea44fc17ad91bade53a9a300bb595c76ab7196275ebf04f4af1f',
    '3eefda257e10529f024fea6da36d1c06a516b34b30c61671626e574d976737b1',
  ]);
});
