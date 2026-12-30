/**
 * The nonces of an address that two callers send from: a site's address, which signs what the site
 * asks for (`site-requests.ts`) and what the user sends from it (`send.ts`). One transaction at a
 * time for each address on each network, from the nonce to the broadcast, so that two do not take
 * the same nonce.
 */
export type Nonces = {
  /** Runs `job` after the ones before it of the same address and network. */
  turn<T>(chainId: number, address: string, job: () => Promise<T>): Promise<T>;
  /** The first nonce from `nonce` (the RPC's pending count, which can be late) that no broadcast took. `count`: that many in a row. */
  next(chainId: number, address: string, nonce: number, count?: number): number;
  /** Marks the nonces of a broadcast that starts. Gives what takes this mark back: no RPC accepted it. */
  take(chainId: number, address: string, nonces: number[]): () => void;
  /** A lock or an unlock: what is stuck on an RPC does not hold the next unlock's. The taken nonces stay. */
  reset(): void;
};

export const createNonces = (): Nonces => {
  let queues = new Map<string, Promise<unknown>>();
  /**
   * The nonces that a broadcast took (or is taking), each with its number of broadcasts that run, or
   * that an RPC accepted. Kept across a lock: a broadcast that started before it can still be on its way.
   */
  // ponytail: never pruned (one number for each transaction while the app runs); prune below a confirmed count if that grows.
  const used = new Map<string, Map<number, number>>();
  const keyOf = (chainId: number, address: string): string => `${chainId}:${address.toLowerCase()}`;
  return {
    turn: (chainId, address, job) => {
      const key = keyOf(chainId, address);
      const run = (queues.get(key) ?? Promise.resolve()).then(job);
      queues.set(key, run.catch(() => {}));
      return run;
    },
    next: (chainId, address, nonce, count = 1) => {
      const taken = used.get(keyOf(chainId, address));
      let n = nonce;
      while (taken && Array.from({ length: count }, (_, i) => n + i).some((x) => taken.has(x))) n++;
      return n;
    },
    take: (chainId, address, nonces) => {
      const key = keyOf(chainId, address);
      const taken = used.get(key) ?? new Map<number, number>();
      used.set(key, taken);
      for (const n of nonces) taken.set(n, (taken.get(n) ?? 0) + 1);
      return () => {
        for (const n of nonces) {
          const left = taken.get(n)! - 1;
          if (left > 0) taken.set(n, left);
          else taken.delete(n);
        }
      };
    },
    reset: () => void (queues = new Map()),
  };
};
