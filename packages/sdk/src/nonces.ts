/** Whether the RPCs of a network know a transaction. `unknown`: each one answers that it does not. `partly`: some do not answer, the others do not know it. `silent`: none answers. */
export type Known = 'known' | 'unknown' | 'partly' | 'silent';

/**
 * The nonces of an address that two callers send from: a site's address, which signs what the site
 * asks for (`site-requests.ts`) and what the user sends from it (`send.ts`). One transaction at a
 * time for each address on each network, from the nonce to the broadcast, so that two do not take
 * the same nonce.
 */
export type Nonces = {
  /** Runs `job` after the ones before it of the same address and network. */
  turn<T>(chainId: number, address: string, job: () => Promise<T>): Promise<T>;
  /**
   * The first nonce from the RPC's `pending` count that no transaction of the history has. `latest`: the
   * count in blocks. The pending count can be late, and can still have a transaction that is gone.
   * `count`: that many in a row. Rejects while the history is not open, and while nobody can say whether
   * an earlier transaction is on the network, or which of two with one nonce: with its nonce, the new one
   * could replace it; with the next one, the new one could wait for a lost one for good.
   */
  next(chainId: number, address: string, counts: { latest: number; pending: number }, count?: number): Promise<number>;
  /**
   * Whether a transaction with this `nonce`, which a site chose, could replace one that the user sent, or
   * leave it waiting for good: the user's own has this nonce or a later one. Also a dropped one, which
   * can come back, and one that was in a block a moment ago, which a reorg can take out. Only for a nonce that is in no block yet. Throws while the history is not open.
   */
  holdsBack(chainId: number, address: string, nonce: number): boolean;
  /** A lock or an unlock: what is stuck on an RPC does not hold the next unlock's. */
  reset(): void;
};

/** One line for each address and network. */
export const createTurns = (): Pick<Nonces, 'turn' | 'reset'> => {
  let queues = new Map<string, Promise<unknown>>();
  return {
    turn: (chainId, address, job) => {
      const key = `${chainId}:${address.toLowerCase()}`;
      const run = (queues.get(key) ?? Promise.resolve()).then(job);
      queues.set(key, run.catch(() => {}));
      return run;
    },
    reset: () => void (queues = new Map()),
  };
};
