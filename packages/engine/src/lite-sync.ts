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
import { copyOf, getOnce, giveRows, giveTxids, setCopyEnd, setPastCopy } from './quick-sync-r2';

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
const hashesOf = async (root: string, tree: number | string, from: number, to: number): Promise<string[]> => {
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

// --- The TXID tree ----------------------------------------------------------------------------

/** A RAILGUN transaction, as RAILGUN's formatter gives it with the copy's hashes. */
type Tx = { graphID: string; railgunTxid: string; hash: string; nullifiers: string[]; linkOnly?: () => void };
type TxidLeaf = Tx | { hash: string; hashOnly: true };
type TxidTree = {
  getCurrentTxidIndex(): Promise<number>;
  getData(tree: number, index: number): Promise<TxidLeaf>;
  updateData(tree: number, index: number, leaf: TxidLeaf): Promise<void>;
  insertLeaves(tree: number, start: number, leaves: TxidLeaf[]): Promise<void>;
  savePOILaunchSnapshotIfNecessary(next: { blockNumber: number }, lastIndex: number): Promise<void>;
  clearDataForMerkletree(): Promise<void>;
  savedPOILaunchSnapshot?: boolean;
  getRailgunTxidLookupDBPath(railgunTxid: string): string[];
  getTxidIndexByRailgunTxid(railgunTxid: string | undefined): Promise<number | undefined>;
  db: { batch(batch: { type: 'put'; key: string; value: string }[], encoding: 'utf8'): Promise<void> };
};
type TxidWallet = { TXOs(version: string, chain: Chain): Promise<{ tree: number; position: number; nullifier: string; spendtxid: string | false; commitmentType: string; transactCreationRailgunTxid?: string }[]> };
type TxidEngine = {
  wallets: Record<string, TxidWallet>;
  getTXIDMerkletree(version: string, chain: Chain): TxidTree;
  getUTXOMerkletree(version: string, chain: Chain): { isScanning: boolean };
  getLatestValidatedTxidIndex(version: string, chain: Chain): Promise<number | undefined>;
  quickSyncRailgunTransactionsV2(chain: Chain, after: string | undefined): Promise<Tx[]>;
  handleNewRailgunTransactionsV2(version: string, chain: Chain, transactions: Tx[], verificationHash: undefined, start: number, end: number): Promise<void>;
  invalidateTXOsCacheAllWallets(chain: Chain): void;
  decryptBalancesAllWallets(version: string, chain: Chain, wallets: undefined, progress: undefined, deferCompletionEvent: boolean): Promise<void>;
};
type TxidAnswer = { length: number; launch: number | null; last: Row | null; rows: { index: number; row: Row }[] };

const LEAVES = 65536;
/** One record of a request: a note's tree and position, and its nullifier (zeros for a note that is not spent: only the wallet knows it). */
const NOTE = 40;
const MAX_NOTES = 20_000;
/** Commitments that no RAILGUN transaction made. */
const SHIELDS = ['ShieldCommitment', 'LegacyGeneratedCommitment'];
/** By chain ID: RAILGUN's node refused the hashes, or the service gave a row that is not theirs. RAILGUN's own way, until the next start. */
const refused = new Set<number>();

/** A spent note's nullifier has the index of the transaction that spent it, in the tree's table of RAILGUN's transaction IDs. */
const unknownNotes = async (engine: TxidEngine, tree: TxidTree, version: string, chain: Chain) => {
  const all = (await Promise.all(Object.values(engine.wallets).map((w) => w.TXOs(version, chain)))).flat();
  const need = await Promise.all(all.map(async (t) =>
    (!SHIELDS.includes(t.commitmentType) && (await tree.getTxidIndexByRailgunTxid(t.transactCreationRailgunTxid)) === undefined) ||
    (t.spendtxid !== false && (await tree.getTxidIndexByRailgunTxid(t.nullifier)) === undefined)));
  return all.filter((_, i) => need[i]).slice(0, MAX_NOTES);
};

const askTxids = async (name: string, length: number, launch: number, notes: Awaited<ReturnType<typeof unknownNotes>>): Promise<TxidAnswer> => {
  const body = new Uint8Array(NOTE * notes.length);
  const view = new DataView(body.buffer);
  notes.forEach((note, i) => {
    view.setUint32(NOTE * i, note.tree);
    view.setUint32(NOTE * i + 4, note.position);
    if (note.spendtxid === false) return;
    const hex = note.nullifier.replace(/^0x/, '').padStart(64, '0');
    for (let j = 0; j < HASH; j++) body[NOTE * i + 8 + j] = parseInt(hex.slice(2 * j, 2 * j + 2), 16);
  });
  const res = await fetch(`${LITE}/txids?chain=${name}&length=${length}&launch=${launch}`, { method: 'POST', body });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as TxidAnswer;
};

/** For an unshield with no event here: the notes and events are all read up to this block, so it is not the wallet's. */
export const isOfOthers = async (engine: { getLastSyncedBlock(version: string, chain: Chain): Promise<number | undefined> }, version: string, chain: Chain, block: number): Promise<boolean> =>
  !!LITE && block <= ((await engine.getLastSyncedBlock(version, chain)) ?? 0);

/** The hashes or the service are wrong: not an answer that did not come. */
class Wrong extends Error {}

/**
 * Before the engine's own TXID sync, which goes on from here and often finds nothing left. The TXID tree is for the
 * proofs of innocence: the leaves' hashes come from the copy, up to the last one that RAILGUN's node has validated, and
 * the node must know the root. The service gives the transactions that made or spent the wallet's notes, for the notes'
 * places and nullifiers: it needs no key.
 */
export const liteTxids = async (engine: TxidEngine, version: string, chain: Chain, launchBlock: number | undefined): Promise<void> => {
  setPastCopy(chain.id, false);
  const root = LITE && !refused.has(chain.id) ? copyOf(chain) : undefined;
  if (!root || launchBlock === undefined) return;
  const tree = engine.getTXIDMerkletree(version, chain);
  const at = (index: number) => [Math.floor(index / LEAVES), index % LEAVES] as const;
  /** The leaves here, and those that came or whose rows came. */
  let have = 0;
  let news = 0;
  try {
    const started = Date.now();
    have = (await tree.getCurrentTxidIndex()) + 1;
    const first = have;
    const { txids } = JSON.parse(await (await getOnce(`${root}/hashes/head.json`)).text()) as { txids: number[] };
    const total = txids.reduce((sum, n) => sum + n, 0);
    setPastCopy(chain.id, have >= total);
    const validated = (await engine.getLatestValidatedTxidIndex(version, chain)) ?? Infinity;
    const notes = await unknownNotes(engine, tree, version, chain);
    const want = Math.max(have, Math.min(validated + 1, total));
    if (want === have && !notes.length) return;
    const answer = await askTxids(root.slice(root.lastIndexOf('/') + 1), want, launchBlock, notes);
    const end = Math.max(have, Math.min(want, answer.length));

    // RAILGUN's own formatter.
    const rows = [...answer.rows.map((r) => r.row), ...(answer.last ? [answer.last] : [])];
    giveTxids(chain.id, rows);
    const transactions = new Map((await engine.quickSyncRailgunTransactionsV2(chain, undefined).finally(() => giveTxids(chain.id, undefined))).map((t) => [t.graphID, t]));

    while (have < end) {
      const [i, from] = at(have);
      // The tree as it was when RAILGUN started its lists: the proof of an older transaction is for that one.
      const launch = answer.launch ?? Infinity;
      if (have === launch) await tree.savePOILaunchSnapshotIfNecessary({ blockNumber: launchBlock }, from - 1);
      const to = Math.min(end, (i + 1) * LEAVES, have < launch ? launch : Infinity);
      const leaves: TxidLeaf[] = (await hashesOf(root, `txid-${i}`, from, to - i * LEAVES)).map((hash) => ({ hash, hashOnly: true }));
      if (to === end) {
        // The engine's own sync goes on from this row.
        const last = answer.last && transactions.get(answer.last.id);
        if (!last || last.hash !== leaves.at(-1)!.hash) throw new Wrong(`the service's transaction ${end - 1} is not the one of the hashes`);
        leaves[leaves.length - 1] = last;
      }
      // RAILGUN's node checks the root before the tree is stored.
      await tree.insertLeaves(i, from, leaves).catch((err: unknown) => {
        throw String(err).includes('Invalid merkle root') ? new Wrong(String(err)) : err;
      });
      have = to;
      news++;
    }
    setPastCopy(chain.id, have >= total);

    // The wallet's own transactions: the engine writes their IDs on the wallet's notes, and says which it could.
    const linked = new Set<string>();
    const own = answer.rows.map(({ index, row }) => ({ index, tx: transactions.get(row.id)! }));
    if (own.length) await engine.handleNewRailgunTransactionsV2(version, chain, own.map(({ tx }) => ({ ...tx, linkOnly: () => linked.add(tx.graphID) })), undefined, 0.4, 0.99);
    // The engine keeps the notes in memory, and does this for an unshield only.
    if (linked.size) engine.invalidateTXOsCacheAllWallets(chain);
    const table: { type: 'put'; key: string; value: string }[] = [];
    for (const { index, tx } of own) {
      if (index >= have || !linked.has(tx.graphID)) continue;
      const [i, position] = at(index);
      if ((await tree.getData(i, position)).hash !== tx.hash) throw new Wrong(`the service's transaction ${index} is not the one of the hashes`);
      await tree.updateData(i, position, tx);
      news++;
      for (const id of [tx.railgunTxid, ...tx.nullifiers]) table.push({ type: 'put', key: tree.getRailgunTxidLookupDBPath(id).join(':'), value: String(index) });
    }
    await tree.db.batch(table, 'utf8');
    console.log(`Lite Sync: chain ${chain.id}, ${have} RAILGUN transactions (${have - first} new), ${linked.size} of the wallet's, in ${Date.now() - started} ms`);
  } catch (err) {
    console.warn(`Lite Sync of RAILGUN's transactions failed: ${String(err)}`);
    if (err instanceof Wrong) {
      refused.add(chain.id);
      setPastCopy(chain.id, false);
    }
    // RAILGUN's own sync goes on from the last row. It has none after a stop between two parts, and a wrong row can be anywhere.
    const last = have ? await tree.getData(...at(have - 1)) : undefined;
    if (err instanceof Wrong || (last && 'hashOnly' in last)) {
      await tree.clearDataForMerkletree();
      tree.savedPOILaunchSnapshot = false;
    }
  }
  // As the engine after its own sync: the wallets ask for the state of their proofs, and make those that are missing.
  if (news && !engine.getUTXOMerkletree(version, chain).isScanning) await engine.decryptBalancesAllWallets(version, chain, undefined, undefined, false);
};
