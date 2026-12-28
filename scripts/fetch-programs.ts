/** Downloads the deployed programs that the tests run against, and refuses any build but the pinned. */
import { mkdir, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type Address,
  assertAccountExists,
  createSolanaRpc,
  fetchEncodedAccount,
  getAddressDecoder,
  getU64Decoder,
} from '@solana/kit';
import { hashProgram } from '../src/programs.ts';
import { PROGRAMS } from './programs.ts';

const PROGRAM_DATA_HEADER = 45;
const MS_BETWEEN_REQUESTS = 1_100;
const rpc = createSolanaRpc(process.env.RPC_URL ?? 'https://api.mainnet-beta.solana.com');

async function fetchData(accountAddress: Address): Promise<Uint8Array> {
  await sleep(MS_BETWEEN_REQUESTS);
  const account = await fetchEncodedAccount(rpc, accountAddress);
  assertAccountExists(account);
  return new Uint8Array(account.data);
}

await mkdir(new URL('../.programs/', import.meta.url), { recursive: true });
for (const { name, programAddress, slot: testedSlot, sha256, file } of Object.values(PROGRAMS)) {
  const programDataAddress = getAddressDecoder().decode(await fetchData(programAddress), 4);
  const programData = await fetchData(programDataAddress);
  const slot = getU64Decoder().decode(programData, 4);
  const program = programData.subarray(PROGRAM_DATA_HEADER);
  const actual = await hashProgram(program);
  if (actual === sha256) {
    await writeFile(file, program);
    console.log(`${name}: sha256 matches`);
    if (slot !== testedSlot) {
      // Anyone can extend a program. verifyPrograms then downloads all of it at every call.
      console.warn(`${name} was changed in slot ${slot}, pinned is ${testedSlot}`);
    }
  } else {
    console.error(`${name} was upgraded: sha256 is ${actual}, tests are pinned to ${sha256}`);
    process.exitCode = 1;
  }
}
