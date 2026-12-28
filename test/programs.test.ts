import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Address, address } from '@solana/kit';
import { LiteSVM } from 'litesvm';
import * as scoped from '../src/index.ts';
import { MANIFEST_BUILD } from '../src/manifest/index.ts';
import { SQUADS_BUILD } from '../src/programs.ts';
import { assertSucceeds } from './support/attack.ts';
import { type Chain, createChain, fundedSigner, SYSTEM_PROGRAM, send } from './support/chain.ts';
import { createRpc } from './support/rpc.ts';
import * as raw from './support/squads.ts';

const LOADER = address('BPFLoaderUpgradeab1e11111111111111111111111');
const MAX_SIZE = 10 * 1024 * 1024;
/** The program data accounts on mainnet. */
const PROGRAM_DATA = [
  [SQUADS_BUILD, address('2g3u9qgz4adKQVN1TUoh7bbBKqaSsjXtz1yX2ptagW5T')],
  [MANIFEST_BUILD, address('G92J4ZFggKZ9LbsQ2zBpajRvRto7ed7uRuJJqWsX4BhJ')],
] as const;

function changeData({ svm }: Chain, account: Address, [offset, bytes]: [number, Uint8Array]) {
  const found = svm.getAccount(account);
  assert.ok(found.exists);
  const data = new Uint8Array(found.data);
  data.set(bytes, offset);
  svm.setAccount({ ...found, data });
}

/** With an upgrade authority, like both programs have. */
async function createMainnet() {
  const chain = await createChain();
  const authority = raw.concat(raw.u8(1), raw.key(LOADER));
  for (const [{ slot }, account] of PROGRAM_DATA) {
    changeData(chain, account, [4, raw.concat(raw.u64(slot), authority)]);
  }
  return chain;
}

test('verifyPrograms accepts the tested builds and notices another build of either', async () => {
  for (const [{ programAddress, slot }, account] of PROGRAM_DATA) {
    const chain = await createMainnet();
    await scoped.verifyPrograms(chain.rpc, [MANIFEST_BUILD]);
    changeData(chain, account, [4, raw.u64(slot + 1n)]);
    await scoped.verifyPrograms(chain.rpc, [MANIFEST_BUILD]);
    changeData(chain, account, [5_000, new Uint8Array([1, 2, 3])]);
    await assert.rejects(scoped.verifyPrograms(chain.rpc, [MANIFEST_BUILD]), {
      code: 'VERIFICATION_FAILED',
      message: new RegExp(`program ${programAddress} has sha256 [0-9a-f]{64}, tested is [0-9a-f]`),
    });
  }
});

test('verifyPrograms ignores a venue that nobody named, but never Squads', async () => {
  for (const [{ programAddress }, account] of PROGRAM_DATA) {
    const chain = await createMainnet();
    changeData(chain, account, [4, raw.concat(raw.u64(1), raw.u8(1))]);
    changeData(chain, account, [5_000, new Uint8Array([1, 2, 3])]);
    const verified = scoped.verifyPrograms(chain.rpc, []);
    if (programAddress === MANIFEST_BUILD.programAddress) await verified;
    else await assert.rejects(verified, { code: 'VERIFICATION_FAILED' });
  }
});

test('verifyPrograms refuses an account that holds no program', async () => {
  for (const [, account] of PROGRAM_DATA) {
    const chain = await createMainnet();
    changeData(chain, account, [0, raw.u32(1)]);
    await assert.rejects(scoped.verifyPrograms(chain.rpc, [MANIFEST_BUILD]), {
      code: 'VERIFICATION_FAILED',
    });
  }
});

test('a stranger can extend a program to 10 MiB, which changes its slot but not its code', async () => {
  const chain = await createMainnet();
  const { svm, rpc } = chain;
  const stranger = await fundedSigner(svm);
  const slot = svm.getClock().slot + 1n;
  svm.warpToSlot(slot);
  for (const [{ programAddress }, account] of PROGRAM_DATA) {
    const before = svm.getAccount(account);
    assert.ok(before.exists);
    const extend = {
      programAddress: LOADER,
      accounts: [
        raw.writable(account),
        raw.writable(programAddress),
        raw.readonly(SYSTEM_PROGRAM),
        raw.pays(stranger),
      ],
      data: raw.concat(raw.u32(6), raw.u32(MAX_SIZE - before.data.length)),
    };
    assertSucceeds(await send(chain, { payer: stranger }, [extend]));
    const { data } = (await rpc.getAccountInfo(account, { encoding: 'base64' }).send()).value ?? {};
    const extended = Buffer.from(data?.[0] ?? '', 'base64');
    assert.deepEqual([extended.length, extended.readBigUInt64LE(4)], [MAX_SIZE, slot]);
  }
  await scoped.verifyPrograms(rpc, [MANIFEST_BUILD]);
});

test('verifyPrograms refuses a chain without the programs', async () => {
  const rpc = createRpc(new LiteSVM());
  await assert.rejects(scoped.verifyPrograms(rpc, [MANIFEST_BUILD]), { code: 'ACCOUNT_NOT_FOUND' });
});
