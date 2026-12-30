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
   * The first nonce from `nonce` (the RPC's pending count, which can be late) that no transaction of
   * the history has. `count`: that many in a row. Rejects while the history is not open, and while
   * nobody can say whether an earlier transaction is on the network: with its nonce, the new one could
   * replace it; with the next one, the new one could wait for a lost one for good.
   */
  next(chainId: number, address: string, nonce: number, count?: number): Promise<number>;
  /**
   * Whether a transaction that the user started has the nonce: a site must not replace it. One that was
   * dropped has it when the network knows it again, or does not answer. Rejects while the history is not open.
   */
  isUsers(chainId: number, address: string, nonce: number): Promise<boolean>;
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
