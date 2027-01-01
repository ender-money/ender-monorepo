/** Whether the RPCs of a network know a transaction. `unknown`: each one answers that it does not. `partly`: some do not answer, the others do not know it. `silent`: none answers. */
export type Known = 'known' | 'unknown' | 'partly' | 'silent';

/**
 * The nonces of the wallet's addresses: the accounts and the sites' addresses alike. Each transaction
 * that the user approves gets its nonce here, a site's request (`site-requests.ts`) and the wallet's own
 * forms (`send.ts`). One transaction at a time for each address on each network: the chain takes them in
 * the order of their nonces anyway, and two that go out together could take the same one.
 */
export type Nonces = {
  /** Runs `job` after the ones before it of the same address and network. */
  turn<T>(chainId: number, address: string, job: () => Promise<T>): Promise<T>;
  /**
   * Waits until the last transaction of the address is in a block, then gives the next nonce: after the
   * last one that the history has, or the network's count when that is higher (the same address in
   * another wallet). `count`: that many in a row. Rejects while the history is not open, at a lock, and
   * after a minute in which an earlier transaction did not get into a block, or in which no RPC could say
   * what became of it: with its nonce, the new one could replace it; with the next one, the new one could
   * wait for a lost one for good.
   */
  next(chainId: number, address: string, count?: number): Promise<number>;
  /**
   * Whether a transaction with this `nonce`, which a site chose, could replace one that the user sent, or
   * leave it waiting for good: the user's own has this nonce or a later one. Also a dropped one, which
   * can come back, and one that a reorg took out of its block. Only for a nonce that is in no block yet. Rejects while the history is not open.
   */
  holdsBack(chainId: number, address: string, nonce: number): Promise<boolean>;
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
