import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  generateKeyPairSigner,
  getTransactionSize,
  type Instruction,
  lamports,
  pipe,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageComputeUnitPrice,
  setTransactionMessageFeePayer,
} from '@solana/kit';
import * as scoped from '../../src/index.ts';
import * as manifest from '../../src/manifest/index.ts';
import { removePolicy } from '../support/account.ts';
import { assertSucceeds, REFUSED, rawPlacement, withData } from '../support/attack.ts';
import { send } from '../support/chain.ts';
import { openGlobal, TOKEN_2022 } from '../support/market.ts';
import { createWorld, ladder, type World } from '../support/world.ts';

const takerOrder = (side: 'bid' | 'ask', baseAtoms: bigint) => ({
  side,
  price: side === 'bid' ? '1.001' : '0.999',
  baseAtoms,
});
const take = (
  { chain, thief, thiefTarget, priceBand }: World,
  order: manifest.ManifestReverseOrder,
) =>
  send(chain, { payer: thief }, [
    manifest.getPlaceReverseOrdersInstruction({
      ...thiefTarget,
      priceBand,
      reverseSpread: 256,
      orders: [order],
    }),
  ]);

test('a placement costs the vault exactly the fee', async () => {
  const world = await createWorld();
  const before = world.svm.getBalance(world.vault) ?? 0n;
  assertSucceeds(await world.botSends([world.place(ladder())]));
  assert.equal(world.view().orders.length, 6);
  const paid = before - (world.svm.getBalance(world.vault) ?? 0n);
  assert.equal(paid, manifest.PLACEMENT_FEE_LAMPORTS);
});

test('Manifest charges the vault only for reverse orders, so nothing counts ordinary ones', async () => {
  const world = await createWorld();
  const { svm, vault, target } = world;
  const fees: [type: string, fee: bigint][] = [];
  for (const [name, type, spread] of [
    ['limit', 0, 0],
    ['immediate or cancel', 1, 0],
    ['post only', 2, 0],
    ['reverse', 4, 100],
    ['reverse tight', 5, 10_000],
  ] as const) {
    const before = svm.getBalance(vault) ?? 0n;
    const data = rawPlacement([
      { type, spread },
      { type, spread },
    ]);
    const place = withData(manifest.getClaimSeatInstruction(target), data);
    assertSucceeds(await world.ownerRuns([place]));
    fees.push([name, before - (svm.getBalance(vault) ?? 0n)]);
  }
  assert.deepEqual(fees, [
    ['limit', 0n],
    ['immediate or cancel', 0n],
    ['post only', 0n],
    ['reverse', 5_000n],
    ['reverse tight', 5_000n],
  ]);
});

test('a placement needs five free blocks more than it has orders', async () => {
  const world = await createWorld({ freeBlocks: 0 });
  const { chain, bot, market } = world;
  const place = await world.execute('bot', [world.place(ladder())]);
  const placeWith = (freeBlocks: number) =>
    send(chain, { payer: bot }, [
      manifest.getExpandMarketInstruction({ payer: bot, market, freeBlocks }),
      place,
    ]);
  const { error } = await placeWith(10);
  assert.equal(error, 'ProgramInteractionInsufficientLamportAllowance');
  assertSucceeds(await placeWith(11));
});

test('with a large allowance the vault buys a missing block, for the fees of 42 placements', async () => {
  const world = await createWorld({ placementsPerPeriod: 50n, freeBlocks: 10 });
  const before = world.svm.getBalance(world.vault) ?? 0n;
  assertSucceeds(await world.botSends([world.place(ladder(1_000n))]));
  const paid = before - (world.svm.getBalance(world.vault) ?? 0n);
  assert.ok(paid > 42n * manifest.PLACEMENT_FEE_LAMPORTS, `${paid}`);
  const { error } = await world.botSends([world.place(ladder(1_000n))]);
  assert.equal(error, REFUSED.allowance);
});

test('a filled order comes back on the other side, and a round trip earns the spread', async () => {
  const world = await createWorld();
  assertSucceeds(await world.botSends([world.place(ladder())]));
  assertSucceeds(await take(world, takerOrder('bid', 100_000n)));
  const { orders } = world.view();
  assert.deepEqual([orders.filter((o) => o.isBid).length, orders.length], [4, 6]);
  assertSucceeds(await take(world, takerOrder('ask', 100_000n)));
  const { base, quote } = await world.holdings();
  assert.ok(base + quote > 2_000_000n);
});

test('cancels and new orders happen together or not at all', async () => {
  const world = await createWorld();
  assertSucceeds(await world.botSends([world.place(ladder())]));
  const before = world.view().orders;
  const missing = { sequenceNumber: 999n, orderIndex: null };
  const unknown = manifest.getCancelOrderInstruction({ ...world.target, ...missing });
  const failed = await world.botSends([...world.cancels(), unknown, world.place(ladder())]);
  assert.equal(failed.error, 'InstructionError(0, Custom(3))'); // Manifest: unknown order
  assert.deepEqual(world.view().orders, before);
  assertSucceeds(await world.botSends([...world.cancels(), world.place(ladder())]));
  const numbers = before.map(({ sequenceNumber }) => sequenceNumber);
  const { orders } = world.view();
  assert.equal(orders.length, 6);
  assert.ok(orders.every(({ sequenceNumber }) => !numbers.includes(sequenceNumber)));
});

test('without allowance or SOL a replacement leaves the old orders, and the cancels alone work', async () => {
  for (const cause of ['allowance', 'SOL'] as const) {
    const world = await createWorld({ placementsPerPeriod: cause === 'allowance' ? 1n : 2n });
    const { svm, vault } = world;
    assertSucceeds(await world.botSends([world.place(ladder())]));
    if (cause === 'SOL') {
      const account = svm.getAccount(vault);
      assert.ok(account.exists);
      svm.setAccount({ ...account, lamports: lamports(4_999n) });
    }
    const before = world.view().orders;
    const { error } = await world.botSends([...world.cancels(), world.place(ladder())]);
    assert.equal(error, cause === 'SOL' ? 'InstructionError(0, Custom(1))' : REFUSED.allowance);
    assert.deepEqual(world.view().orders, before);
    assertSucceeds(await world.botSends(world.cancels()));
    assert.equal(world.view().orders.length, 0);
  }
});

test('11 cancels and 10 orders fit into the default heap, more need a larger one', async () => {
  const world = await createWorld({ orderCount: 10, freeBlocks: 90 });
  const { chain, bot } = world;
  const bids = (group: number) =>
    Array.from({ length: 10 }, (_, i) => ({
      side: 'bid' as const,
      price: (0.9999 - (10 * group + i) * 0.00001).toFixed(5),
      baseAtoms: 1_000n,
    }));
  for (const group of [0, 1, 2]) assertSucceeds(await world.botSends([world.place(bids(group))]));
  const replace = async (count: number, heapSize?: number) => {
    const instructions = [...world.cancels().slice(0, count), world.place(bids(3))];
    const call = await world.execute('bot', instructions);
    return send(chain, { payer: bot, ...(heapSize && { heapSize }) }, [call]);
  };
  const { error, logs } = await replace(12);
  assert.equal(error, 'InstructionError(0, ProgramFailedToComplete)');
  assert.match(logs.join('\n'), /Access violation/);
  assert.equal(world.view().orders.length, 30);
  assertSucceeds(await replace(11));
  assertSucceeds(await replace(29, 64 * 1024));
  assert.equal(world.view().orders.length, 10);
});

test('a heap of 64 KiB is enough for 50 cancels and a placement', async () => {
  const world = await createWorld({ orderCount: 10, freeBlocks: 90 });
  const ten = [...ladder(1_000n), ...ladder(1_000n).slice(0, 4)];
  for (let i = 0; i < 5; i += 1) assertSucceeds(await world.botSends([world.place(ten)]));
  assert.equal(world.view().orders.length, 50);
  const { bot, chain } = world;
  const call = await world.execute('bot', [...world.cancels(), world.place(ten)]);
  assertSucceeds(await send(chain, { payer: bot, heapSize: 64 * 1024 }, [call]));
  assert.equal(world.view().orders.length, 10);
});

test('a global order of a stranger blocks a replacement, but not the cancels alone', async () => {
  const world = await createWorld();
  const { chain, thief: stranger, market, thiefTarget } = world;
  assertSucceeds(await world.botSends([world.place(ladder())]));
  const before = world.view().orders;
  const input = { trader: stranger, mint: market.quoteMint, market: market.address };
  const globals = await openGlobal(chain, input);
  const oneAtom = { mantissa: 1_000_050_000, isBid: true, baseAtoms: 1n, type: 3, spread: 0 };
  const seat = manifest.getClaimSeatInstruction(thiefTarget);
  const accounts = [...(seat.accounts ?? []), ...globals];
  const bait = { ...withData(seat, rawPlacement([oneAtom])), accounts };
  assertSucceeds(await send(chain, { payer: stranger }, [bait]));

  const lower = ladder().map((order) => ({ ...order, side: 'ask' as const, price: '1' }));
  const { error } = await world.botSends([...world.cancels(), world.place(lower)]);
  assert.equal(error, 'InstructionError(0, Custom(15))'); // Manifest: missing global account
  assert.deepEqual(world.view().orders, before);
  assertSucceeds(await world.botSends(world.cancels()));
  assert.equal(world.view().orders.length, 0);
});

test('a stranger blocks cancels for one atom a round trip, but only those of the orders they fill', async () => {
  const world = await createWorld({ orderCount: 2, reverseSpread: 256 });
  const { chain, thief: stranger, watchdog } = world;
  const size = { baseAtoms: 400_000n };
  const orders = [
    { side: 'bid', price: '1', ...size },
    { side: 'bid', price: '0.999', ...size },
  ] as const;
  assertSucceeds(await world.botSends([world.place(orders)]));
  const cancel = async (instructions: readonly Instruction[]) =>
    send(chain, { payer: watchdog }, [await world.execute('watchdog', instructions)]);
  const unknownOrder = 'InstructionError(0, Custom(3))';

  const { seat } = world.view(stranger.address);
  for (const side of ['ask', 'bid'] as const) {
    const cancels = world.cancels();
    assertSucceeds(await take(world, takerOrder(side, size.baseAtoms)));
    assert.equal((await cancel(cancels)).error, unknownOrder);
    assert.equal((await world.botSends([...cancels, world.place(orders)])).error, unknownOrder);
  }
  assert.ok(seat);
  assert.deepEqual(world.view(stranger.address).seat, { ...seat, quote: seat.quote - 1n });

  const cancels = world.cancels();
  assertSucceeds(await take(world, takerOrder('ask', size.baseAtoms + 2n)));
  const errors = [];
  for (const instruction of cancels) errors.push((await cancel([instruction])).error);
  assert.deepEqual(errors.toSorted(), [unknownOrder, null]);
  assertSucceeds(await cancel(world.cancels()));
  assert.equal(world.view().orders.length, 0);
});

test('worthless orders of a stranger block a cancel, but not one that says where the order is', async () => {
  const world = await createWorld();
  const { chain, thief: stranger, watchdog, market, target, thiefTarget } = world;
  assertSucceeds(await world.botSends([world.place(ladder())]));
  const [first, second] = world.view().orders;
  assert.ok(first && second);
  const dust = { mantissa: 100_000, isBid: true, baseAtoms: 1n, type: 0, spread: 0 };
  const seat = manifest.getClaimSeatInstruction(thiefTarget);
  const fill = withData(seat, rawPlacement(Array(80).fill(dust)));
  const expand = manifest.getExpandMarketInstruction({ payer: stranger, market, freeBlocks: 90 });
  for (let i = 0; i < 405; i += 1) {
    assertSucceeds(await send(chain, { payer: stranger }, [expand, fill]));
  }

  const { sequenceNumber } = first;
  const cancel = (orderIndex: number | null) =>
    manifest.getCancelOrderInstruction({ ...target, sequenceNumber, orderIndex });
  const watchdogSends = async (instruction: Instruction) =>
    send(chain, { payer: watchdog }, [await world.execute('watchdog', [instruction])]);
  const outOfUnits = /ComputationalBudgetExceeded|ProgramFailedToComplete/;
  for (const orderIndex of [null, second.index]) {
    assert.match((await watchdogSends(cancel(orderIndex))).error ?? '', outOfUnits);
    assert.match((await world.botSends([cancel(orderIndex)])).error ?? '', outOfUnits);
  }
  assertSucceeds(await watchdogSends(cancel(first.index)));
  assert.equal(world.view().orders.length, 5);
});

test('a cancel with a wrong order index still finds the order', async () => {
  const world = await createWorld({ placementsPerPeriod: 1_000n, freeBlocks: 20 });
  const { chain, thief: stranger, thiefTarget, target } = world;
  const data = rawPlacement([{ mantissa: 1_500_000_000, type: 0, spread: 0 }]);
  const rest = withData(manifest.getClaimSeatInstruction(thiefTarget), data);
  assertSucceeds(await send(chain, { payer: stranger }, [rest]));
  const [foreign] = world.view(stranger.address).orders;
  assert.ok(foreign);
  const blocks = Array.from({ length: 32 }, (_, i) => 80 * i);
  for (const orderIndex of [...blocks, 1, 7, 81, 2 ** 31, 2 ** 32 - 80, 2 ** 32 - 1]) {
    assertSucceeds(await world.botSends([world.place(ladder(1_000n))]));
    const cancels = world
      .view()
      .orders.map(({ sequenceNumber }) =>
        manifest.getCancelOrderInstruction({ ...target, sequenceNumber, orderIndex }),
      );
    assertSucceeds(await world.botSends(cancels));
    assert.equal(world.view().orders.length, 0, `index ${orderIndex}`);
  }
  const { sequenceNumber, index: orderIndex } = foreign;
  const cancel = manifest.getCancelOrderInstruction({ ...target, sequenceNumber, orderIndex });
  assert.equal((await world.botSends([cancel])).error, 'InstructionError(0, Custom(3))');
  assert.equal(world.view(stranger.address).orders.length, 1);
});

test('a second policy brings its own allowance', async () => {
  const world = await createWorld({ placementsPerPeriod: 1n });
  const { chain, owner, bot, botConfig } = world;
  const instructions = [world.place(ladder(1_000n))];
  assertSucceeds(await world.botSends(instructions));
  assert.equal((await world.botSends(instructions)).error, REFUSED.allowance);

  const policy = await world.addPolicy(botConfig);
  const remove = removePolicy(owner, world.policies.bot);
  assertSucceeds(await send(chain, { payer: owner }, [remove]));
  const place = await scoped.getExecutePolicyInstructionAsync({
    policy,
    signer: bot,
    instructions,
  });
  assertSucceeds(await send(chain, { payer: bot }, [place]));
});

test('decimals 9/6 and 6/9', async () => {
  for (const [baseDecimals, quoteDecimals] of [
    [9, 6],
    [6, 9],
  ] as const) {
    const priceBand = { min: '150', max: '160' };
    const unit = { base: 10n ** BigInt(baseDecimals), quote: 10n ** BigInt(quoteDecimals) };
    const world = await createWorld({
      baseDecimals,
      quoteDecimals,
      priceBand,
      orderCount: 1,
      maxBaseAtomsPerOrder: unit.base,
      reverseSpread: 256,
      deposit: { base: 10n * unit.base, quote: 1_000n * unit.quote },
    });
    const order = {
      side: 'ask',
      price: '155.25',
      baseAtoms: unit.base,
    } as const;
    assertSucceeds(await world.botSends([world.place([order])]));
    const buy = { ...order, side: 'bid', price: '159' } as const;
    assertSucceeds(await take(world, buy));
    const { base, quote } = await world.holdings();
    assert.deepEqual([base, quote * 100n], [9n * unit.base, 115_525n * unit.quote]);
  }
});

test('the owner takes everything out of the market', async () => {
  const world = await createWorld();
  assertSucceeds(
    await world.ownerRuns(
      await Promise.all([
        manifest.getWithdrawInstructionAsync({ ...world.target, token: 'base', atoms: 1_000_000n }),
        manifest.getWithdrawInstructionAsync({
          ...world.target,
          token: 'quote',
          atoms: 1_000_000n,
        }),
      ]),
    ),
  );
  assert.deepEqual(await world.tokens(world.vault), { base: 1_000_000n, quote: 1_000_000n });
});

test('fetchMarket refuses what is not a market of two classic tokens', async () => {
  const { chain, rpc, svm, thief, vault, baseMint, quoteMint, market } = await createWorld();
  assert.equal((await manifest.fetchMarket(rpc, market.address)).baseMint, baseMint);
  const missing = (await generateKeyPairSigner()).address;
  await assert.rejects(manifest.fetchMarket(rpc, missing), { code: 'ACCOUNT_NOT_FOUND' });
  const input = { trader: thief, mint: baseMint, market: market.address };
  const [, global] = await openGlobal(chain, input);
  assert.ok(global);
  for (const other of [vault, baseMint, global.address]) {
    await assert.rejects(manifest.fetchMarket(rpc, other), { code: 'UNSUPPORTED_MARKET' });
  }
  for (const token of [baseMint, quoteMint]) {
    const mint = svm.getAccount(token);
    assert.ok(mint.exists);
    svm.setAccount({ ...mint, programAddress: TOKEN_2022 });
    await assert.rejects(manifest.fetchMarket(rpc, market.address), { code: 'UNSUPPORTED_MARKET' });
    svm.setAccount(mint);
  }
});

test('the policy of the quick start with a priority fee fits version 0 up to 5 orders', async () => {
  const world = await createWorld({ orderCount: 10 });
  const { settings, owner, target, priceBand, botConfig, svm } = world;
  const sizeWith = async (orderCount: number) => {
    const limits = { orderCount, maxBaseAtomsPerOrder: 1n, reverseSpread: 256 };
    const placement = manifest.getPlaceReverseOrdersRule({ ...target, priceBand, ...limits });
    const rules = [manifest.getCancelOrderRule(target), placement];
    const config = { ...botConfig, rules, expiresAt: 1_900_000_000n };
    const input = { settings, policySeed: 3n, rentCollector: owner.address, config };
    const created = await scoped.getCreatePolicyActionAsync(input);
    const signed = { signers: [owner], rentPayer: owner };
    const instruction = scoped.getPolicyActionInstruction({ ...created, ...signed });
    return pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(owner.address, m),
      (m) => svm.setTransactionMessageLifetimeUsingLatestBlockhash(m),
      (m) => setTransactionMessageComputeUnitLimit(400_000, m),
      (m) => setTransactionMessageComputeUnitPrice(1n, m),
      (m) => appendTransactionMessageInstructions([instruction], m),
      (m) => getTransactionSize(compileTransaction(m)),
    );
  };
  assert.deepEqual([await sizeWith(5), await sizeWith(6)], [1_211, 1_282]); // the limit is 1,232
  const ten = [...ladder(1_000n), ...ladder(1_000n).slice(0, 4)];
  assertSucceeds(await world.botSends([world.place(ten)]));
});
