/** LiteSVM with the deployed programs, and one way to send. */
import { existsSync, readFileSync } from 'node:fs';
import {
  type Address,
  address,
  addSignersToTransactionMessage,
  appendTransactionMessageInstructions,
  createTransactionMessage,
  generateKeyPairSigner,
  getAddressEncoder,
  getU64Encoder,
  getU128Encoder,
  type Instruction,
  lamports,
  mergeBytes,
  pipe,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageHeapSize,
  setTransactionMessageLoadedAccountsDataSizeLimit,
  signTransactionMessageWithSigners,
  type TransactionSigner,
} from '@solana/kit';
import * as squads from '@sqds/smart-account-core';
import { FailedTransactionMetadata, LiteSVM } from 'litesvm';
import { PROGRAMS } from '../../scripts/programs.ts';
import { hashProgram } from '../../src/programs.ts';
import { createRpc } from './rpc.ts';

export const SOL = 1_000_000_000n;
export const SYSTEM_PROGRAM = address('11111111111111111111111111111111');
const PROGRAM_CONFIG_DISCRIMINATOR = new Uint8Array([196, 210, 90, 231, 144, 149, 140, 63]);

export interface Outcome {
  /** null = success. Otherwise the Anchor error name or the runtime error. */
  error: string | null;
  logs: string[];
}
export type Chain = Awaited<ReturnType<typeof createChain>>;

const programs: { programAddress: Address; bytes: Uint8Array }[] = [];
for (const { name, programAddress, sha256, file } of Object.values(PROGRAMS)) {
  const bytes = existsSync(file) ? readFileSync(file) : new Uint8Array();
  if ((await hashProgram(bytes)) !== sha256) {
    throw new Error(`${name}: the pinned build is missing. Run: npm run fetch-programs`);
  }
  programs.push({ programAddress, bytes });
}

export async function createChain() {
  const svm = new LiteSVM();
  for (const { programAddress, bytes } of programs) svm.addProgram(programAddress, bytes);
  const treasury = (await generateKeyPairSigner()).address;
  setAccount(svm, {
    address: await squads.deriveProgramConfig(),
    programAddress: PROGRAMS.squads.programAddress,
    data: mergeBytes([
      PROGRAM_CONFIG_DISCRIMINATOR,
      new Uint8Array(getU128Encoder().encode(41n)),
      new Uint8Array(getAddressEncoder().encode(treasury)),
      new Uint8Array(getU64Encoder().encode(0n)),
      new Uint8Array(getAddressEncoder().encode(treasury)),
      new Uint8Array(64),
    ]),
  });
  svm.airdrop(treasury, lamports(SOL));
  setTime(svm, 1_800_000_000n);
  return { svm, rpc: createRpc(svm) };
}

export function setAccount(
  svm: LiteSVM,
  account: { address: Address; programAddress: Address; data: Uint8Array },
): void {
  const space = BigInt(account.data.length);
  const rent = lamports(svm.minimumBalanceForRentExemption(space));
  svm.setAccount({ ...account, lamports: rent, executable: false, space });
}

export function setTime(svm: LiteSVM, unixTimestamp: bigint): void {
  const clock = svm.getClock();
  clock.unixTimestamp = unixTimestamp;
  svm.setClock(clock);
}

export async function fundedSigner(svm: LiteSVM): Promise<TransactionSigner> {
  const signer = await generateKeyPairSigner();
  svm.airdrop(signer.address, lamports(100n * SOL));
  return signer;
}

export interface Transaction {
  payer: TransactionSigner;
  signers?: readonly TransactionSigner[];
  heapSize?: number;
}

export async function send(
  { svm }: Chain,
  { payer, signers = [], heapSize = 32 * 1024 }: Transaction,
  instructions: readonly Instruction[],
): Promise<Outcome> {
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayerSigner(payer, m),
    (m) => svm.setTransactionMessageLifetimeUsingLatestBlockhash(m),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) => addSignersToTransactionMessage([...signers], m),
    (m) => setTransactionMessageComputeUnitLimit(1_400_000, m),
    (m) => setTransactionMessageHeapSize(heapSize, m),
    (m) => setTransactionMessageLoadedAccountsDataSizeLimit(64 * 1024 * 1024, m),
  );
  const transaction = await signTransactionMessageWithSigners(message);
  const result = svm.sendTransaction(transaction);
  svm.expireBlockhash();
  const failed = result instanceof FailedTransactionMetadata;
  const meta = failed ? result.meta() : result;
  return { error: failed ? errorName(result) : null, logs: meta.logs() };
}

function errorName(failure: FailedTransactionMetadata): string {
  const anchorError = failure
    .meta()
    .logs()
    .join('\n')
    .match(/Error Code: (\w+)/)?.[1];
  return anchorError ?? failure.toString().match(/err: (.*?), meta:/)?.[1] ?? failure.toString();
}

export async function mustSend(...input: Parameters<typeof send>): Promise<Outcome> {
  const outcome = await send(...input);
  if (outcome.error) throw new Error(`${outcome.error}\n${outcome.logs.join('\n')}`);
  return outcome;
}
