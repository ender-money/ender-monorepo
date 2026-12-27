/**
 * Lite Sync (a prototype, off unless a local test build sets `LITE_SYNC_URL`): the first scan without the whole
 * history. `apps/lite-sync` finds the wallet's notes and their spends with its viewing key, and the QuickSync copy
 * gives the hash of every commitment (`scripts/hashes-export.mjs`). RAILGUN's code then does the rest as it always
 * does: it makes the trees and asks the contract for their roots, opens the wallet's notes and checks their hashes.
 *
 * A leaf that is not the wallet's is stored with its hash only (`hashOnly`; with no row of its own, `./fast-trees.ts`). RAILGUN would pass over such a leaf and
 * never come back to it, so a wallet that the service did not search for must not: the scan stops there instead
 * (`withoutHashOnly`), and the next one asks the service for that wallet too.
 */
import { copyOf, getOnce, giveRows, setCopyEnd } from './quick-sync-r2';

/** Loopback only (`../build.mjs`): the service has no attestation yet, and it gets the viewing key. */
export const LITE = process.env.LITE_SYNC_URL;

type Chain = { type: number; id: number };
type Leaf = { hash: string; txid: string; blockNumber: number; utxoTree: number; utxoIndex: number; commitmentType: string; hashOnly?: true };
type CommitmentEvent = { txid: string; treeNumber: number; startPosition: number; blockNumber: number; commitments: Leaf[] };
type Events = { commitmentEvents: CommitmentEvent[]; unshieldEvents: object[]; nullifierEvents: object[] };
type Wallet = {
  getViewingKeyPair(): { privateKey: Uint8Array };
  getWalletDetails(version: string, chain: Chain): Promise<{ treeScannedHeights: number[] }>;
  TXOs(version: string, chain: Chain): Promise<{ tree: number; position: number; spendtxid: string | false }[]>;
};
type Engine = { wallets: Record<string, Wallet>; quickSyncEvents(version: string, chain: Chain, from: number): Promise<Events> };
type Tree = {
  getTreeLength(tree: number): Promise<number>;
  getFirstInvalidMerklerootTree(): number | undefined;
  getData(tree: number, index: number): Promise<Leaf>;
  updateData(tree: number, index: number, leaf: Leaf): Promise<void>;
};
type Copy = { cursor: number; trees: number[] };
type Row = { id: string; blockNumber: string } & Record<string, unknown>;
type Rows = { commitments: Row[]; nullifiers: Row[]; unshields: Row[] };
type Answer = { copy: Copy; rows: Rows };

/** The service's numbers for the networks (`CHAINS` in `apps/lite-sync/src/data.rs`). */
const CHAINS = ['eth', 'arb', 'bsc', 'polygon', 'base', 'fixture', 'sepolia'];
const HASH = 32;
const RECORD = 9;

/** Up to where the service searched for a wallet, in this session: by wallet, then by chain ID, each tree's length. */
const searched = new WeakMap<object, Map<number, number[]>>();

/** The leaves that RAILGUN's scan must try for this wallet. It fails at a leaf that nobody tried for it. */
export const withoutHashOnly = <T extends object>(wallet: object, chainId: number, tree: number, start: number, leaves: (T | null | undefined)[]): (T | null | undefined)[] => {
  if (!LITE) return leaves;
  const end = searched.get(wallet)?.get(chainId)?.[tree] ?? 0;
  return leaves.map((leaf, i) => {
    if (!(leaf as Partial<Leaf> | null | undefined)?.hashOnly) return leaf;
    if (start + i >= end) throw new Error(`Lite Sync did not search tree ${tree} from ${end} for this wallet; the next scan does.`);
    return null;
  });
};

/** What both have: the older one's. The wallet reads the rest from the chain. */
const common = (a: Copy, b: Copy): Copy => {
  const [older, newer] = a.cursor <= b.cursor ? [a, b] : [b, a];
  // An answer that is behind itself would hide notes.
  if (older.trees.length > newer.trees.length || older.trees.some((length, i) => length > newer.trees[i]!) || (a.cursor === b.cursor && String(a.trees) !== String(b.trees))) {
    throw new Error('the service and the hashes do not have the same trees');
  }
  return older;
};

const ask = async (wallet: Wallet, version: string, chain: Chain, name: string, hashes: Copy): Promise<Answer> => {
  // From the first leaf that RAILGUN has not tried for this wallet.
  const { treeScannedHeights: heights } = await wallet.getWalletDetails(version, chain);
  const first = hashes.trees.findIndex((length, i) => (heights[i] ?? 0) < length);
  const tree = first < 0 ? hashes.trees.length - 1 : first;
  const unspent = (await wallet.TXOs(version, chain)).filter((t) => t.spendtxid === false);
  const body = new Uint8Array(HASH + RECORD * unspent.length);
  try {
    body.set(wallet.getViewingKeyPair().privateKey);
    const view = new DataView(body.buffer);
    unspent.forEach((note, i) => {
      view.setUint8(HASH + RECORD * i, CHAINS.indexOf(name));
      view.setUint32(HASH + RECORD * i + 1, note.tree);
      view.setUint32(HASH + RECORD * i + 5, note.position);
    });
    const res = await fetch(`${LITE}/scan?chain=${name}&tree=${tree}&position=${heights[tree] ?? 0}`, { method: 'POST', body });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as Answer;
  } finally {
    body.fill(0);
  }
};

/** The hashes of a tree's leaves from `from` to `to`. A tree only grows: only the new bytes come. */
const hashesOf = async (root: string, tree: number, from: number, to: number): Promise<string[]> => {
  const bytes = new Uint8Array(await (await getOnce(`${root}/hashes/${tree}.bin`, { range: `bytes=${from * HASH}-${to * HASH - 1}` })).arrayBuffer());
  // A server that does not know ranges gives the whole file.
  const start = bytes.length === (to - from) * HASH ? 0 : from * HASH;
  if (bytes.length < start + (to - from) * HASH) throw new Error(`the hashes of tree ${tree} are not complete`);
  return Array.from({ length: to - from }, (_, i) => {
    let hex = '';
    for (let j = 0; j < HASH; j++) hex += bytes[start + i * HASH + j]!.toString(16).padStart(2, '0');
    return hex;
  });
};

/**
 * For the engine's `performQuickSync`: the same events as `quickSync` gives, with a hash alone for each commitment that
 * is not the wallet's. When it cannot (no wallet, no copy, an error, a tree that the contract refused), `quickSync`.
 */
export const liteEvents = async (engine: Engine, tree: Tree, version: string, chain: Chain, quickSync: () => Promise<Events>): Promise<Events> => {
  const root = LITE ? copyOf(chain) : undefined;
  const wallets = Object.values(engine.wallets);
  if (!root || !wallets.length || tree.getFirstInvalidMerklerootTree() !== undefined) return quickSync();
  try {
    const started = Date.now();
    const name = root.slice(root.lastIndexOf('/') + 1);
    let copy = JSON.parse(await (await getOnce(`${root}/hashes/head.json`)).text()) as Copy;
    const rows: Rows = { commitments: [], nullifiers: [], unshields: [] };
    for (const wallet of wallets) {
      const answer = await ask(wallet, version, chain, name, copy);
      copy = common(copy, answer.copy);
      for (const kind of ['commitments', 'nullifiers', 'unshields'] as const) for (const row of answer.rows[kind]) rows[kind].push(row);
    }
    const askedMs = Date.now() - started;

    // RAILGUN's own formatters make the wallet's rows into events.
    giveRows(chain.id, rows);
    const events = await engine.quickSyncEvents(version, chain, 0).finally(() => giveRows(chain.id, undefined));
    const own = new Map<string, Leaf>();
    for (const event of events.commitmentEvents) {
      // As the engine's `commitmentListener`: a position can count on past the tree's end.
      for (const leaf of event.commitments) own.set(`${leaf.utxoTree + (leaf.utxoIndex >> 16)}/${leaf.utxoIndex & 0xffff}`, leaf);
    }
    const same = (leaf: Leaf, hash: string): Leaf => {
      if (leaf.hash !== hash) throw new Error(`the note at ${leaf.utxoTree}/${leaf.utxoIndex} does not have the commitment's hash`);
      return leaf;
    };

    const lengths = await Promise.all(copy.trees.map((_, i) => tree.getTreeLength(i)));
    const commitmentEvents = await Promise.all(copy.trees.map(async (length, i): Promise<CommitmentEvent | null> => {
      const from = lengths[i]!;
      if (from >= length) return null;
      const hashes = await hashesOf(root, i, from, length);
      const commitments = hashes.map((hash, j): Leaf => {
        const mine = own.get(`${i}/${from + j}`);
        return mine ? same(mine, hash) : { hash, txid: '', blockNumber: copy.cursor, utxoTree: i, utxoIndex: from + j, commitmentType: 'HashOnly', hashOnly: true };
      });
      return { txid: '', treeNumber: i, startPosition: from, blockNumber: copy.cursor, commitments };
    }));
    // Notes of a wallet that is newer here than the trees.
    for (const [at, leaf] of own) {
      const [i, position] = at.split('/').map(Number) as [number, number];
      if (position >= (lengths[i] ?? 0)) continue;
      const stored = await tree.getData(i, position);
      if (stored.hashOnly) await tree.updateData(i, position, same(leaf, stored.hash));
    }
    for (const wallet of wallets) {
      if (!searched.has(wallet)) searched.set(wallet, new Map());
      searched.get(wallet)!.set(chain.id, copy.trees);
    }
    setCopyEnd(chain.id, copy.cursor);
    console.log(`Lite Sync: chain ${chain.id} to block ${copy.cursor}, ${own.size} notes, the service in ${askedMs} ms, all in ${Date.now() - started} ms`);
    return { ...events, commitmentEvents: commitmentEvents.filter((e) => e !== null) };
  } catch (err) {
    console.warn(`Lite Sync failed, reading the whole history: ${String(err)}`);
    return quickSync();
  }
};
