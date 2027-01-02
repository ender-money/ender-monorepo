import { FetchRequest, JsonRpcProvider, type AbstractProvider } from 'ethers';

import type { NetworkInfo } from './networks';

type Rpcs = Pick<NetworkInfo, 'chainId' | 'rpcUrls'>;

/**
 * The network's primary RPC: the first of its list, and the only one that the wallet asks. The wallet
 * trusts its answers, compares them with no other RPC's, and never changes to another one by itself:
 * two RPCs that are not at the same block contradict each other, and each one more sees the addresses.
 */
export const rpcOf = (n: Pick<NetworkInfo, 'rpcUrls'>): string => {
  const url = n.rpcUrls[0];
  if (!url) throw new Error('The network has no RPC.');
  return url;
};

/**
 * A provider for one network, for one read, one preview or one send: the caller destroys it. None
 * is kept, so a change to a network's RPC needs nothing more.
 *
 * `staticNetwork`: no `eth_chainId` before the calls, and a transaction is signed for the chain ID
 * in the list, so an RPC of another chain cannot get it replayed there. Batches of 3 at most: the
 * free endpoints refuse a larger batch (Ender's `rpcBatchLimit`). `retry`: on a 429, ethers sends the
 * request again by itself, also after `destroy`. Not for a caller that asks again later.
 */
export const providerFor = (n: Rpcs, batchMaxCount = 3, retry = true): JsonRpcProvider => {
  const request = new FetchRequest(rpcOf(n));
  if (!retry) request.retryFunc = async () => false;
  // There is no other RPC to ask: an RPC that is silent ends the read, and not after ethers' 5 minutes.
  request.timeout = 30_000;
  return new JsonRpcProvider(request, n.chainId, { staticNetwork: true, batchMaxCount });
};

/** What a balance read needs of a provider. */
export type Reader = Pick<AbstractProvider, 'call' | 'getBalance'>;

/**
 * The reads of one address on one network. On a 429, ethers sends the request again by itself, also
 * after `destroy`: not here, as the caller reads again later.
 *
 * One reader for each address: ethers puts the calls of one provider in one HTTP request, which would
 * tell the RPC that the addresses are one wallet's.
 */
export const readerFor = (n: Rpcs): Reader & { destroy(): void } => {
  const request = new FetchRequest(rpcOf(n));
  request.retryFunc = async () => false;
  return new JsonRpcProvider(request, n.chainId, { staticNetwork: true, batchMaxCount: 3 });
};

type RpcErrorBody = { code?: unknown; message?: unknown; data?: unknown };
/** The RPC's own JSON-RPC error in an ethers error (ethers puts it in one of three places), or null when the RPC did not answer. */
export const rpcErrorOf = (e: unknown): { code: number; message: string; data?: unknown } | null => {
  const x = e as { error?: RpcErrorBody; info?: { error?: RpcErrorBody; info?: { error?: RpcErrorBody } } };
  const r = x?.info?.error ?? x?.error ?? x?.info?.info?.error;
  return r && typeof r.code === 'number' ? { code: r.code, message: String(r.message ?? 'The RPC refused the request.'), data: r.data } : null;
};
