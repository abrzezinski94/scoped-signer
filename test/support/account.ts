/** A smart account with an owner, a bot and a thief, for the tests of any venue. */
import { type Address, type Instruction, lamports, type TransactionSigner } from '@solana/kit';
import * as squads from '@sqds/smart-account-core';
import * as scoped from '../../src/index.ts';
import { BYTE_LENGTH } from '../../src/rule.ts';
import { type Chain, fundedSigner, mustSend, SOL, send } from './chain.ts';
import { executeRaw } from './squads.ts';

const ALL = ['initiate', 'vote', 'execute'] as const;
/** The account of one key. */
export const controlOf = ({ address: key }: { address: Address }) => ({
  signers: [{ key, permissions: ALL }],
  threshold: 1,
  timeLock: 0,
});

export const removePolicy = (owner: TransactionSigner, policy: scoped.Policy): Instruction => {
  const action = scoped.getRemovePolicyAction(policy);
  return scoped.getPolicyActionInstruction({ policy, action, signers: [owner], rentPayer: owner });
};

export async function createAccount(
  chain: Chain,
  owner: TransactionSigner,
  control: Omit<
    Parameters<typeof scoped.verifySmartAccount>[1],
    'settings' | 'policies'
  > = controlOf(owner),
): Promise<Address> {
  const programConfig = chain.svm.getAccount(await squads.deriveProgramConfig());
  if (!programConfig.exists) throw new Error('no program config');
  const { instruction, candidates } = await squads.buildCreateAccount({
    programConfig,
    creator: owner,
    ...control,
    candidateCount: 1,
  });
  await mustSend(chain, { payer: owner }, [instruction]);
  const [settings] = candidates;
  if (!settings) throw new Error('no candidate');
  return settings;
}

export async function asOwner(
  { rpc }: Chain,
  input: { settings: Address; owner: TransactionSigner; instructions: readonly Instruction[] },
): Promise<Instruction> {
  const { settings, owner, instructions } = input;
  const account = await squads.fetchAccount(rpc, settings);
  return squads.buildVaultTransaction({ account, vaultIndex: 0, signers: [owner], instructions });
}

export async function createScopedAccount(chain: Chain) {
  const { svm, rpc } = chain;
  const [owner, bot, thief] = [
    await fundedSigner(svm),
    await fundedSigner(svm),
    await fundedSigner(svm),
  ];
  const settings = await createAccount(chain, owner);
  const vault = await squads.deriveVault(settings, 0);
  svm.airdrop(vault, lamports(SOL));
  const addPolicy = async (config: scoped.PolicyConfig) => {
    const policySeed = await scoped.fetchNextPolicySeed(rpc, settings);
    const input = { settings, policySeed, rentCollector: owner.address, config };
    const { action, policy } = await scoped.getCreatePolicyActionAsync(input);
    const signed = { signers: [owner], rentPayer: owner };
    const create = scoped.getPolicyActionInstruction({ policy, action, ...signed });
    await mustSend(chain, { payer: owner }, [create]);
    return policy;
  };
  const ownerRuns = async (instructions: readonly Instruction[]) =>
    send(chain, { payer: owner }, [await asOwner(chain, { settings, owner, instructions })]);
  /** A policy for the bot, and the way a thief uses it: they claim which rules fit. */
  const limitBot = async (
    config: Omit<scoped.PolicyConfig, 'vaultIndex' | 'signer' | 'expiresAt'>,
  ) => {
    const policy = await addPolicy({
      vaultIndex: 0,
      signer: bot.address,
      expiresAt: null,
      ...config,
    });
    const rawRun = (instructions: Instruction[], ruleIndices: number[]) =>
      send(chain, { payer: bot }, [
        executeRaw({ policy: policy.address, signer: bot, instructions, ruleIndices }),
      ]);
    return { policy, rawRun };
  };
  return { owner, bot, thief, settings, vault, addPolicy, ownerRuns, limitBot };
}

/**
 * The positions of accounts, and the first and last bytes of data, that no check touches. A limit on
 * one side counts as a check.
 */
export function getUnchecked(instruction: Instruction, rule: scoped.InstructionRule) {
  const { accounts = [], data = new Uint8Array() } = instruction;
  const checked = new Set(rule.accounts.map(({ index }) => index));
  const isChecked = (byte: number) =>
    rule.data.some(({ offset, type, value }) => {
      const length = type === 'bytes' ? value.length : BYTE_LENGTH[type];
      return byte >= offset && byte < offset + length;
    });
  const ranges: [first: number, last: number][] = [];
  for (const byte of data.keys()) {
    const last = ranges.at(-1);
    if (isChecked(byte)) continue;
    if (last && last[1] === byte - 1) last[1] = byte;
    else ranges.push([byte, byte]);
  }
  return { accounts: [...accounts.keys()].filter((index) => !checked.has(index)), data: ranges };
}
