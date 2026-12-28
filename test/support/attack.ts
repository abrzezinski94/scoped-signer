/** Runs rows of attacks. Each has to fail with exactly the named error and change nothing. */
import assert from 'node:assert/strict';
import {
  type Address,
  createNoopSigner,
  type Instruction,
  type ReadonlyUint8Array,
  type TransactionSigner,
} from '@solana/kit';
import { getTransferInstruction } from '@solana-program/token';
import { mustSend, type Outcome, send } from './chain.ts';
import { tokenAccountOf } from './market.ts';
import * as raw from './squads.ts';
import type { World } from './world.ts';

export const REFUSED = {
  program: 'ProgramInteractionProgramIdMismatch',
  account: 'ProgramInteractionAccountConstraintViolated',
  data: 'ProgramInteractionInvalidNumericValue',
  tooShort: 'ProgramInteractionDataTooShort',
  ruleCount: 'ProgramInteractionInstructionCountMismatch',
  allowance: 'ProgramInteractionInsufficientLamportAllowance',
} as const;

/** The instructions go into one transaction. */
export type Attack = readonly [name: string, error: string, instructions: readonly Instruction[]];

export const refused: { attack: string; error: string }[] = [];

export async function assertRefused(
  world: World,
  { attacks, thief = world.bot }: { attacks: readonly Attack[]; thief?: TransactionSigner },
): Promise<void> {
  for (const [attack, error, instructions] of attacks) {
    const before = await stateOf(world);
    const outcome = await send(world.chain, { payer: thief }, instructions);
    assert.equal(outcome.error, error, `${attack}\n${outcome.logs.join('\n')}`);
    assert.deepEqual(await stateOf(world), before, attack);
    refused.push({ attack, error });
  }
}

export const assertSucceeds = ({ error, logs }: Outcome): void =>
  assert.equal(error, null, logs.join('\n'));

async function stateOf({ svm, vault, settings, botPolicy, watchdogPolicy, view, tokens }: World) {
  const accounts = [vault, settings, botPolicy, watchdogPolicy].map((address: Address) => {
    const account = svm.getAccount(address);
    return account.exists ? [account.programAddress, account.lamports, account.data] : null;
  });
  return { accounts, market: view(), tokens: await tokens(vault) };
}

/** What a holder of the bot key can send: any instructions, and the rules they claim they fit. */
export const claim = (
  { botPolicy, bot }: World,
  [instructions, ruleIndices]: readonly [readonly Instruction[], number[] | null],
): Instruction[] => [raw.executeRaw({ policy: botPolicy, signer: bot, instructions, ruleIndices })];

export const transferOut = async (
  { vault, thief, baseMint }: Pick<World, 'vault' | 'thief' | 'baseMint'>,
  amount = 1_000n,
): Promise<Instruction> =>
  getTransferInstruction({
    source: await tokenAccountOf(vault, baseMint),
    destination: await tokenAccountOf(thief.address, baseMint),
    authority: createNoopSigner(vault),
    amount,
  });

/** A third policy for the bot, also one that `getCreatePolicyActionAsync` refuses. */
export async function createRawPolicy(
  { chain, settings, owner, bot }: World,
  payload: Buffer,
): Promise<Address> {
  const policy = await raw.policyAddress(settings, 3);
  const actions = [raw.SettingsAction.createPolicy({ seed: 3, payload, signer: bot.address })];
  const create = raw.changeSettings({ settings, signer: owner, actions, touched: [policy] });
  await mustSend(chain, { payer: owner }, [create]);
  return policy;
}

export const withData = (instruction: Instruction, data: ReadonlyUint8Array): Instruction => ({
  ...instruction,
  data,
});

/** Batch update data with any field, also those the library refuses to encode. */
export interface RawOrder {
  mantissa?: number;
  exponent?: number;
  isBid?: boolean;
  baseAtoms?: bigint;
  type?: number;
  /** Or the last valid slot, for the types that do not come back. */
  spread?: number;
}
export function rawOrder(order: RawOrder = {}): Buffer {
  const { mantissa = 1e9, exponent = -9, isBid = false, baseAtoms = 1_000n } = order;
  const { type = 5, spread = 10_000 } = order;
  return raw.concat(
    raw.concat(raw.u64(baseAtoms), raw.u32(mantissa), raw.u8(exponent & 0xff)),
    raw.concat(raw.u8(isBid ? 1 : 0), raw.u32(spread), raw.u8(type)),
  );
}
export const rawPlacement = (orders: readonly RawOrder[]): Buffer =>
  raw.concat(raw.u8(6), raw.u8(0), raw.u32(0), raw.list(orders.map(rawOrder)));
