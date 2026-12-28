import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPairSigner } from '@solana/kit';
import { TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
import * as scoped from '../src/index.ts';
import { TOKEN_2022, tokenAccountOf } from './support/market.ts';

test('deriveTokenAccount agrees with the token program client, for both programs', async () => {
  const [{ address: owner }, { address: mint }] = [
    await generateKeyPairSigner(),
    await generateKeyPairSigner(),
  ];
  for (const tokenProgram of [TOKEN_PROGRAM_ADDRESS, TOKEN_2022]) {
    const derived = await scoped.deriveTokenAccount({ owner, mint, tokenProgram });
    assert.equal(derived, await tokenAccountOf(owner, mint, tokenProgram));
  }
  await assert.rejects(scoped.deriveTokenAccount({ owner, mint, tokenProgram: mint }), {
    code: 'INVALID_INPUT',
    message: /tokenProgram is /,
  });
});

test('getRangeChecks always has both sides', () => {
  const range = { offset: 9, type: 'u64', min: 1n, max: 2n } as const;
  assert.deepEqual(scoped.getRangeChecks(range), [
    { offset: 9, type: 'u64', comparison: '>=', value: 1n },
    { offset: 9, type: 'u64', comparison: '<=', value: 2n },
  ]);
  for (const [changed, message] of [
    [{ max: 0n }, /min is 1, above max 0/],
    [{ min: -1n }, /min is -1/],
    [{ type: 'u8', max: 256n }, /max is 256, expected a bigint from 0 to 255/],
    [{ type: 'u32', min: 2n ** 32n, max: 2n ** 32n }, /min is 4294967296/],
    [{ type: 'i64' }, /type is "i64"/],
    [{ offset: -1 }, /offset is -1/],
    [{ offset: 65_536 }, /offset is 65536/],
  ] as const) {
    assert.throws(() => scoped.getRangeChecks(Object.assign({ ...range }, changed)), {
      code: 'INVALID_INPUT',
      message,
    });
  }
});
