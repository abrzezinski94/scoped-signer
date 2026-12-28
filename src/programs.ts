import {
  type Address,
  address,
  type GetAccountInfoApi,
  getProgramDerivedAddress,
  parseBase64RpcAccount,
  type ReadonlyUint8Array,
  type Rpc,
} from '@solana/kit';
import { concat, isSameBytes, key, SQUADS_PROGRAM, u32, u64 } from './codec.ts';
import { ScopedSignerError } from './errors.ts';

const LOADER = address('BPFLoaderUpgradeab1e11111111111111111111111');
/** 0 type u32, 4 slot of the last change u64, 12 upgrade authority Option<Address>, 45 program */
const PROGRAM_DATA = u32(3);
const PROGRAM_OFFSET = 45;

/** The build of a program that rules were tested against. */
export interface ProgramBuild {
  programAddress: Address;
  /** Of the last deployment. */
  slot: bigint;
  /** Without trailing zeros, like `solana-verify get-program-hash`. */
  sha256: string;
}

/** On mainnet on 25 December 2026. */
export const SQUADS_BUILD: ProgramBuild = {
  programAddress: SQUADS_PROGRAM,
  slot: 443_245_754n,
  sha256: '1cacfe2080faabf33a02ea285b6f8c8182358d3c6e40e3e7375ad0d7baa58cd4',
};

export async function hashProgram(program: ReadonlyUint8Array): Promise<string> {
  const end = program.findLastIndex((byte) => byte !== 0) + 1;
  const hash = await crypto.subtle.digest('SHA-256', new Uint8Array(program.slice(0, end)));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Throws when Squads or a program of `builds` is another build than the tested one. Name every
 * program that your rules allow: an upgrade can make every rule useless. Call it when the bot
 * starts and on a timer. At present anyone can extend a program by zeros, which changes its slot:
 * from then on each call downloads the program, up to 10 MiB, and compares its hash. Only
 * `VERIFICATION_FAILED` and `ACCOUNT_NOT_FOUND` mean another build; after an error of the RPC
 * nothing is known.
 */
export async function verifyPrograms(
  rpc: Rpc<GetAccountInfoApi>,
  builds: readonly ProgramBuild[],
): Promise<void> {
  for (const { programAddress, slot, sha256 } of [SQUADS_BUILD, ...builds]) {
    const input = { programAddress: LOADER, seeds: [key(programAddress)] };
    const [programData] = await getProgramDerivedAddress(input);
    const header = await fetchData(rpc, { address: programData, length: 12 });
    if (isSameBytes(header, concat(PROGRAM_DATA, u64(slot)))) continue;

    const data = await fetchData(rpc, { address: programData });
    const actual = await hashProgram(data.slice(PROGRAM_OFFSET));
    if (!isSameBytes(data.slice(0, 4), PROGRAM_DATA) || actual !== sha256) {
      const message = `program ${programAddress} has sha256 ${actual}, tested is ${sha256}`;
      throw new ScopedSignerError('VERIFICATION_FAILED', message);
    }
  }
}

async function fetchData(
  rpc: Rpc<GetAccountInfoApi>,
  { address, length }: { address: Address; length?: number },
): Promise<ReadonlyUint8Array> {
  const config = { commitment: 'confirmed', encoding: 'base64' } as const;
  const slice = length === undefined ? {} : { dataSlice: { offset: 0, length } };
  const { value } = await rpc.getAccountInfo(address, { ...config, ...slice }).send();
  const account = parseBase64RpcAccount(address, value);
  if (!account.exists) throw new ScopedSignerError('ACCOUNT_NOT_FOUND', `${address} not found`);
  return account.data;
}
