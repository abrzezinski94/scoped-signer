import {
  type Address,
  address,
  getAddressEncoder,
  getI64Encoder,
  getProgramDerivedAddress,
  getU8Encoder,
  getU16Encoder,
  getU32Encoder,
  getU64Encoder,
  getU128Encoder,
  mergeBytes,
  type ReadonlyUint8Array,
} from '@solana/kit';
import type { DataCheck, InstructionRule } from './rule.ts';

export const SQUADS_PROGRAM = address('SMRTzfY6DfH5ik3TKiyLFfXexV8uSG3d2UksSCYdunG');
export const SYSTEM_PROGRAM = address('11111111111111111111111111111111');

export const u8 = getU8Encoder().encode;
export const u16 = getU16Encoder().encode;
export const u32 = getU32Encoder().encode;
export const u64 = getU64Encoder().encode;
export const i64 = getI64Encoder().encode;
export const key = getAddressEncoder().encode;

export const concat = (...parts: readonly ReadonlyUint8Array[]): Uint8Array =>
  mergeBytes(parts.map((part) => new Uint8Array(part)));
export const vector = (items: readonly ReadonlyUint8Array[]): Uint8Array =>
  concat(u32(items.length), ...items);
export const NONE = u8(0);
export const FALSE = u8(0);
/** The bits of Squads permissions. */
export const PERMISSION = { initiate: 1, vote: 2, execute: 4 } as const;
export const ALL_PERMISSIONS = u8(7);
export const some = (value: ReadonlyUint8Array): Uint8Array => concat(u8(1), value);
export const isSameBytes = (a: ReadonlyUint8Array, b: ReadonlyUint8Array): boolean =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/** The order in which Squads stores signers, and this library the allowances. */
export const compareBytes = (a: Uint8Array, b: Uint8Array): number => {
  const i = a.findIndex((byte, position) => byte !== b[position]);
  return i < 0 ? 0 : (a[i] ?? 0) - (b[i] ?? 0);
};

/** Little endian, or undefined if the data ends before. */
export function readInteger(
  data: ReadonlyUint8Array,
  { offset, length }: { offset: number; length: number },
): bigint | undefined {
  const bytes = data.slice(offset, offset + length);
  if (bytes.length < length) return undefined;
  return bytes.reduceRight((value, byte) => value * 256n + BigInt(byte), 0n);
}

/** First eight bytes of sha256("account:Settings") and so on. */
export const SETTINGS = new Uint8Array([223, 179, 163, 190, 177, 224, 67, 173]);
export const POLICY = new Uint8Array([222, 135, 7, 163, 235, 177, 33, 68]);
export const SPENDING_LIMIT = new Uint8Array([10, 201, 27, 160, 218, 195, 222, 152]);
/** 8 consensus account, 40 transaction index u64, 48 rent collector, 80 status u8 */
export const PROPOSAL = new Uint8Array([26, 94, 189, 187, 116, 136, 53, 33]);
export const hasType = (data: ReadonlyUint8Array, type: Uint8Array): boolean =>
  isSameBytes(data.slice(0, type.length), type);

async function derive(...seeds: readonly (ReadonlyUint8Array | string)[]): Promise<Address> {
  const input = { programAddress: SQUADS_PROGRAM, seeds: ['smart_account', ...seeds] };
  return (await getProgramDerivedAddress(input))[0];
}
export const deriveVault = (settings: Address, vaultIndex: number): Promise<Address> =>
  derive(key(settings), 'smart_account', u8(vaultIndex));
export const derivePolicy = (settings: Address, policySeed: bigint): Promise<Address> =>
  derive('policy', key(settings), u64(policySeed));

const COMPARISON = { '==': 0, '>=': 3, '<=': 5 } as const;

const NUMBER = {
  u8: [u8(0), u8],
  u16: [u8(1), u16],
  u32: [u8(2), u32],
  u64: [u8(3), u64],
  u128: [u8(4), getU128Encoder().encode],
} as const;

function encodeValue(check: DataCheck): Uint8Array {
  if (check.type === 'bytes') return concat(u8(5), u32(check.value.length), check.value);
  const [tag, encode] = NUMBER[check.type];
  return concat(tag, encode(check.value));
}

/** The create action and the policy account hold rules in the same encoding. */
export function encodeRule({ programAddress, accounts, data }: InstructionRule): Uint8Array {
  const pubkeyList = u8(0);
  const anyOwner = NONE;
  return concat(
    key(programAddress),
    vector(
      accounts.map(({ index, allowed }) =>
        concat(u8(index), pubkeyList, vector(allowed.map((item) => key(item))), anyOwner),
      ),
    ),
    vector(
      data.map((check) =>
        concat(u64(check.offset), encodeValue(check), u8(COMPARISON[check.comparison])),
      ),
    ),
  );
}
