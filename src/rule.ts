import type { Address, Instruction, ReadonlyUint8Array } from '@solana/kit';
import { readInteger } from './codec.ts';
import {
  assertAddresses,
  assertIntegers,
  assertOneOf,
  MAX_U16,
  ScopedSignerError,
} from './errors.ts';

/** Compares instruction data at a fixed offset with a constant. */
export type DataCheck =
  | {
      offset: number;
      type: 'u8' | 'u16' | 'u32' | 'u64' | 'u128';
      comparison: '==' | '>=' | '<=';
      value: bigint;
    }
  | { offset: number; type: 'bytes'; comparison: '=='; value: ReadonlyUint8Array };

/**
 * One allowed instruction. Every check has to hold. What no check covers is allowed, so a rule has
 * to pin every length and optional field in front of a value it checks.
 */
export interface InstructionRule {
  programAddress: Address;
  accounts: readonly { index: number; allowed: readonly Address[] }[];
  data: readonly DataCheck[];
}

/** Squads runs any instruction when the list is empty, and refuses more than 20 rules. */
export function assertRules(rules: readonly InstructionRule[]): void {
  assertIntegers({ 'rules.length': rules.length }, [1, 20]);
  for (const [i, rule] of rules.entries()) assertRule(rule, `rules[${i}]`);
}

export const BYTE_LENGTH = { u8: 1, u16: 2, u32: 4, u64: 8, u128: 16 } as const;
export const highestOf = (type: keyof typeof BYTE_LENGTH): bigint =>
  2n ** BigInt(8 * BYTE_LENGTH[type]) - 1n;

function assertRule({ programAddress, accounts, data }: InstructionRule, name: string): void {
  assertAddresses({ [`${name}.programAddress`]: programAddress });
  assertIntegers({ [`${name}.accounts.length`]: accounts.length }, [1, MAX_U16]);
  assertIntegers({ [`${name}.data.length`]: data.length }, [1, MAX_U16]);
  for (const [i, { index, allowed }] of accounts.entries()) {
    const field = `${name}.accounts[${i}]`;
    assertIntegers({ [`${field}.index`]: index }, [0, 255]);
    assertIntegers({ [`${field}.allowed.length`]: allowed.length }, [1, 255]);
    for (const [j, address] of allowed.entries()) {
      assertAddresses({ [`${field}.allowed[${j}]`]: address });
    }
  }
  for (const [i, check] of data.entries()) {
    const field = `${name}.data[${i}]`;
    assertIntegers({ [`${field}.offset`]: check.offset }, [0, MAX_U16]);
    assertOneOf({ [`${field}.type`]: check.type }, [...Object.keys(BYTE_LENGTH), 'bytes']);
    const comparisons = check.type === 'bytes' ? ['=='] : ['==', '>=', '<='];
    assertOneOf({ [`${field}.comparison`]: check.comparison }, comparisons);
    if (check.type === 'bytes') {
      if (!(check.value instanceof Uint8Array)) {
        const message = `${field}.value is ${check.value}, expected a Uint8Array`;
        throw new ScopedSignerError('INVALID_INPUT', message);
      }
      assertIntegers({ [`${field}.value.length`]: check.value.length }, [1, MAX_U16]);
    } else {
      assertIntegers({ [`${field}.value`]: check.value }, [0n, highestOf(check.type)]);
    }
  }
}

/** Decides like the Squads program of `SQUADS_BUILD`. The tests compare the two. */
export const satisfiesRule = (instruction: Instruction, rule: InstructionRule): boolean =>
  findMismatch(instruction, rule) === undefined;

/** The first check that does not hold, for a person to read. */
export function findMismatch(instruction: Instruction, rule: InstructionRule): string | undefined {
  const { programAddress, accounts = [], data = new Uint8Array() } = instruction;
  if (programAddress !== rule.programAddress) return `program is not ${rule.programAddress}`;
  for (const { index, allowed } of rule.accounts) {
    const actual = accounts[index]?.address;
    if (actual === undefined || !allowed.includes(actual)) {
      const others = allowed.length > 1 ? ` or ${allowed.length - 1} others` : '';
      return `account ${index} is ${actual ?? 'missing'}, expected ${allowed[0]}${others}`;
    }
  }
  const failed = rule.data.find((check) => !satisfiesDataCheck(data, check));
  return failed && describeMismatch(data, failed);
}

function describeMismatch(data: ReadonlyUint8Array, check: DataCheck): string {
  const { offset, type, comparison, value } = check;
  if (type === 'bytes') {
    const actual = data.slice(offset, offset + value.length);
    return `bytes at ${offset} are [${actual}], expected [${value}]`;
  }
  const actual = readInteger(data, { offset, length: BYTE_LENGTH[type] });
  return `${type} at ${offset} is ${actual ?? 'missing'}, expected ${comparison} ${value}`;
}

function satisfiesDataCheck(data: ReadonlyUint8Array, check: DataCheck): boolean {
  if (check.type === 'bytes') {
    return check.value.every((byte, i) => data[check.offset + i] === byte);
  }
  const actual = readInteger(data, { offset: check.offset, length: BYTE_LENGTH[check.type] });
  if (actual === undefined) return false;
  if (check.comparison === '==') return actual === check.value;
  return check.comparison === '>=' ? actual >= check.value : actual <= check.value;
}
