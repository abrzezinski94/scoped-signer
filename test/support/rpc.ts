/** The JSON-RPC methods the library and the Squads SDK call, answered by LiteSVM. */
import {
  type Address,
  createSolanaRpcFromTransport,
  type EncodedAccount,
  getBase58Decoder,
  getBase64Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type RpcTransport,
  type Signature,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED,
  SolanaError,
} from '@solana/kit';
import { FailedTransactionMetadata, type LiteSVM } from 'litesvm';

interface DataSlice {
  offset: number;
  length: number;
}
interface ProgramAccountsConfig {
  filters: { memcmp: { offset: bigint; bytes: string } }[];
  minContextSlot?: number;
  withContext?: boolean;
}
interface AccountConfig {
  dataSlice?: DataSlice;
  minContextSlot?: number;
}
const CLOCK = 'SysvarC1ock11111111111111111111111111111111';

const toJson = ({ data, lamports, programAddress, executable }: EncodedAccount) => ({
  data: [getBase64Decoder().decode(data), 'base64'],
  lamports: Number(lamports),
  owner: programAddress,
  executable,
  rentEpoch: 0,
  space: data.length,
});

/**
 * How many slots the node that lists policies, or the one that reads the clock, is behind, and what
 * happens between reading the settings and the policies.
 */
export function createRpc(
  svm: LiteSVM,
  { policies = 0, clock = 0, beforePolicies = async () => {} } = {},
) {
  const sent = new Map<string, { transaction: string; before: number[]; after: number[] }>();
  const context = (lag = 0, minContextSlot = 0) => {
    const slot = Number(svm.getClock().slot) - lag;
    if (slot < minContextSlot) {
      const data = { contextSlot: BigInt(slot) };
      throw new SolanaError(
        SOLANA_ERROR__JSON_RPC__SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED,
        data,
      );
    }
    return { slot };
  };
  const account = (address: Address, slice: DataSlice = { offset: 0, length: Infinity }) => {
    const found = svm.getAccount(address);
    if (!found.exists) return null;
    const data = found.data.slice(slice.offset, slice.offset + slice.length);
    return toJson({ ...found, data });
  };
  const decode = (transaction: string) =>
    getTransactionDecoder().decode(getBase64Encoder().encode(transaction));

  const methods: Record<string, (...params: never[]) => unknown> = {
    getAccountInfo: (address: Address, { dataSlice, minContextSlot }: AccountConfig = {}) => ({
      context: context(address === CLOCK ? clock : 0, minContextSlot),
      value: account(address, dataSlice),
    }),
    getMultipleAccounts: (addresses: Address[]) => ({
      context: context(),
      value: addresses.map((address) => account(address)),
    }),
    getProgramAccounts: (program: Address, config: ProgramAccountsConfig) => {
      const answered = context(policies, config.minContextSlot);
      const value = svm
        .getProgramAccounts(program)
        .filter(({ data }) =>
          config.filters.every(({ memcmp }) => {
            const start = Number(memcmp.offset);
            return getBase58Decoder().decode(data.slice(start, start + 32)) === memcmp.bytes;
          }),
        )
        .map((found) => ({ pubkey: found.address, account: toJson(found) }));
      return config.withContext ? { context: answered, value } : value;
    },
    getLatestBlockhash: () => ({
      context: context(),
      value: { blockhash: svm.latestBlockhash(), lastValidBlockHeight: 1_000_000 },
    }),
    getBlockHeight: () => context().slot,
    simulateTransaction: (transaction: string) => {
      svm.withSigverify(false);
      const result = svm.simulateTransaction(decode(transaction));
      svm.withSigverify(true);
      const meta = result.meta();
      return {
        context: context(),
        value: {
          err: result instanceof FailedTransactionMetadata ? result.toString() : null,
          logs: meta.logs(),
          unitsConsumed: Number(meta.computeUnitsConsumed()),
          loadedAccountsDataSize: 32 * 1024 * 1024,
        },
      };
    },
    sendTransaction: (transaction: string) => {
      const accounts = accountsOf(transaction);
      const balances = () => accounts.map((address) => Number(svm.getBalance(address) ?? 0n));
      const before = balances();
      const result = svm.sendTransaction(decode(transaction));
      if (result instanceof FailedTransactionMetadata) throw new Error(result.toString());
      const signature = getBase58Decoder().decode(result.signature());
      sent.set(signature, { transaction, before, after: balances() });
      svm.expireBlockhash();
      return signature;
    },
    getSignatureStatuses: (signatures: Signature[]) => ({
      context: context(),
      value: signatures.map((signature) =>
        sent.has(signature)
          ? {
              slot: context().slot,
              confirmations: null,
              err: null,
              confirmationStatus: 'finalized',
            }
          : null,
      ),
    }),
    getTransaction: (signature: Signature) => {
      const found = sent.get(signature);
      return found
        ? {
            slot: context().slot,
            transaction: [found.transaction, 'base64'],
            meta: { err: null, preBalances: found.before, postBalances: found.after },
          }
        : null;
    },
  };
  const accountsOf = (transaction: string): Address[] => {
    const { messageBytes } = decode(transaction);
    return [...getCompiledTransactionMessageDecoder().decode(messageBytes).staticAccounts];
  };

  const transport: RpcTransport = async <T>({ payload }: { payload: unknown }) => {
    const { id, method, params } = payload as { id: string; method: string; params: never[] };
    const answer = methods[method];
    if (!answer) throw new Error(`The test RPC does not answer ${method}`);
    if (method === 'getProgramAccounts') await beforePolicies();
    return { jsonrpc: '2.0', id, result: answer(...params) } as T;
  };
  return createSolanaRpcFromTransport(transport);
}
