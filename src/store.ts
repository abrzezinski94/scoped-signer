import { isAddress } from '@solana/kit';
import { ScopedSignerError } from './errors.ts';
import { assertLimits, type Policy, type PolicyConfig } from './policy.ts';

/** Raise it when the shape of a policy changes: an old version would drop what it does not know. */
const FORMAT = 1;

/** JSON that keeps bigints and bytes, for `parsePolicy`. */
export const stringifyPolicy = (policy: Policy): string =>
  JSON.stringify(
    { format: FORMAT, policy },
    (_, value) => {
      if (typeof value === 'bigint') return { bigint: value.toString() };
      if (value?.type === 'Buffer') return { bytes: value.data }; // it converts itself before
      return value instanceof Uint8Array ? { bytes: Array.from(value) } : value;
    },
    2,
  );

const isByte = (value: unknown): boolean =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255;

/** Reads what `stringifyPolicy` wrote. Pass the result to `verifySmartAccount` before you use it. */
export function parsePolicy(json: string): Policy {
  const stored = JSON.parse(json, (_, value) => {
    if (typeof value?.bigint === 'string') return BigInt(value.bigint);
    const isBytes = Array.isArray(value?.bytes) && value.bytes.every(isByte);
    return isBytes ? new Uint8Array(value.bytes) : value;
  });
  if (stored?.format !== FORMAT) {
    throw new ScopedSignerError('INVALID_INPUT', `format is ${stored?.format}, expected ${FORMAT}`);
  }
  const { policy } = stored;
  const { signer, rules, solAllowance, tokenAllowances = [] } = policy?.config ?? {};
  const isList = (value: unknown) =>
    Array.isArray(value) && value.every((item) => typeof item === 'object' && item !== null);
  const isPolicy =
    [policy?.settings, policy?.address, policy?.rentCollector, signer].every(
      (x) => typeof x === 'string' && isAddress(x),
    ) &&
    [rules, tokenAllowances, [solAllowance]].every(isList) &&
    rules.every(
      (rule: PolicyConfig['rules'][number]) =>
        isList(rule.accounts) &&
        isList(rule.data) &&
        rule.accounts.every(({ allowed }) => Array.isArray(allowed)),
    );
  if (!isPolicy) {
    throw new ScopedSignerError('INVALID_INPUT', 'policy is not what stringifyPolicy writes');
  }
  assertLimits(policy.config);
  return policy;
}
