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
   * The first nonce from `nonce` (the RPC's pending count, which can be late) that no transaction has.
   * `count`: that many in a row. Throws while nobody can say whether the last transaction is on the network.
   */
  next(chainId: number, address: string, nonce: number, count?: number): Promise<number>;
  /** Marks the nonces of a broadcast that starts. Gives what says how it ended. */
  take(chainId: number, address: string, tx: Broadcast): (end: End) => void;
  /** At an unlock: a transaction of the history that still waits, sent at `since`. `answered`: an RPC accepted it. Nothing when it is known here. */
  restore(chainId: number, address: string, tx: Broadcast, since: number, answered: boolean): void;
  /** No RPC knows the transaction any more, and its watch ended: its nonces are free. */
  dropped(chainId: number, address: string, hash: string): void;
  /** Whether a transaction that the user started has the nonce: a site must not replace it. */
  isUsers(chainId: number, address: string, nonce: number): boolean;
  /** A lock or an unlock: what is stuck on an RPC does not hold the next unlock's. The taken nonces stay. */
  reset(): void;
};

/** `user`: the user started it, not a site. */
export type Broadcast = { hash: string; nonces: number[]; user: boolean };
/** `sent`: an RPC accepted it. `unsure`: none gave a clear answer, it can still arrive. `refused`: it is on no RPC. */
type End = 'sent' | 'unsure' | 'refused';

/** Whether the RPCs of a network know a transaction. `unknown`: each one answers that it does not. `partly`: some do not answer, the others do not know it. `silent`: none answers. */
export type Known = 'known' | 'unknown' | 'partly' | 'silent';

/**
 * `ask`: what the RPCs say of a transaction now. `lostMs`: an RPC can be behind for a moment, also
 * the one that took the transaction (many nodes behind one URL), so for this long after a broadcast
 * with no answer, `unknown` proves nothing.
 */
export const createNonces = (ask: (chainId: number, hash: string) => Promise<Known>, lostMs: number): Nonces => {
  let queues = new Map<string, Promise<unknown>>();
  type Entry = Broadcast & { state: 'running' | 'sent' | 'unsure'; since: number };
  /**
   * The broadcasts that run or that can be on the network, by address. One entry for each broadcast:
   * a refusal of one says nothing of another with the same nonce, or of the same transaction before.
   * Kept across a lock: a broadcast that started before it can still be on its way.
   */
  // ponytail: a mined one stays (a few numbers for each transaction while the app runs); prune below a confirmed count if that grows.
  const taken = new Map<string, Set<Entry>>();
  const keyOf = (chainId: number, address: string): string => `${chainId}:${address.toLowerCase()}`;
  const at = (chainId: number, address: string): Set<Entry> => {
    const key = keyOf(chainId, address);
    const found = taken.get(key) ?? new Set<Entry>();
    taken.set(key, found);
    return found;
  };
  return {
    turn: (chainId, address, job) => {
      const key = keyOf(chainId, address);
      const run = (queues.get(key) ?? Promise.resolve()).then(job);
      queues.set(key, run.catch(() => {}));
      return run;
    },
    next: async (chainId, address, nonce, count = 1) => {
      const entries = at(chainId, address);
      // The ones that no RPC answered for. With the next nonce, a new transaction could wait for a lost
      // one for good; with the same one, it could replace one that is on its way.
      for (const e of [...entries].filter((x) => x.state === 'unsure' && x.nonces.some((y) => y >= nonce))) {
        const known = await ask(chainId, e.hash);
        if (known === 'known') e.state = 'sent';
        // An RPC of the list that is always down must not hold the address for ever: the others' word counts later.
        else if (known !== 'silent' && Date.now() - e.since >= (known === 'unknown' ? lostMs : lostMs * 10)) entries.delete(e);
        else throw new Error('The last transaction from this address has no answer yet. Try again in a minute.');
      }
      const used = new Set([...entries].flatMap((e) => e.nonces));
      let n = nonce;
      while (Array.from({ length: count }, (_, i) => n + i).some((x) => used.has(x))) n++;
      return n;
    },
    take: (chainId, address, tx) => {
      const entries = at(chainId, address);
      const entry: Entry = { ...tx, state: 'running', since: 0 };
      entries.add(entry);
      return (end) => {
        if (end === 'refused') entries.delete(entry);
        else Object.assign(entry, { state: end, since: Date.now() });
      };
    },
    restore: (chainId, address, tx, since, answered) => {
      const entries = at(chainId, address);
      if (![...entries].some((e) => e.hash === tx.hash)) entries.add({ ...tx, state: answered ? 'sent' : 'unsure', since });
    },
    dropped: (chainId, address, hash) => {
      const entries = at(chainId, address);
      // Not a broadcast of it that runs again now.
      for (const e of entries) if (e.hash === hash && e.state !== 'running') entries.delete(e);
    },
    isUsers: (chainId, address, nonce) => [...at(chainId, address)].some((e) => e.user && e.nonces.includes(nonce)),
    reset: () => void (queues = new Map()),
  };
};
