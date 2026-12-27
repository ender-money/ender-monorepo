// `bun test` in packages/engine. The TXID tree from Lite Sync: the engine must always be able to go on from what is
// stored, and a row must never be on a leaf that is not its own. `bench/lite-spend.ts --poi` has the rest.
import { afterAll, beforeEach, expect, test } from 'bun:test';

import { r2TxidsSdk } from '../src/quick-sync-r2';

const HOST = 'https://sync.ender.money/sepolia';
const chain = { type: 0, id: 11155111 };
const LEAVES = 65536;
const hash = (n: number) => n.toString(16).padStart(64, '0');
const realFetch = globalThis.fetch;
const before = process.env.LITE_SYNC_URL;
afterAll(() => {
  globalThis.fetch = realFetch;
  if (before === undefined) delete process.env.LITE_SYNC_URL;
  else process.env.LITE_SYNC_URL = before;
});

type Lite = typeof import('../src/lite-sync');
type Leaf = { hash: string; hashOnly?: true; graphID?: string };
let copies = 0;

/** A tree that stores what it gets, an engine around it, and a service with this many transactions. */
const setup = async ({ count, validated, launch = 0, notes = [] as object[] }: { count: number; validated: number; launch?: number; notes?: object[] }) => {
  process.env.LITE_SYNC_URL = 'http://127.0.0.1:1';
  // A copy of its own for each test: it remembers a refusal.
  const { liteTxids } = (await import(`../src/lite-sync.ts?txids${copies++}`)) as Lite;
  const row = (index: number) => ({ id: `tx${index}`, blockNumber: '1' });
  const state = { validated, own: [] as number[], down: false, refuse: (_tree: number, _length: number) => false, leafOf: (index: number) => hash(index + 1), linkable: true };
  const seen = { inserts: [] as string[], snapshots: [] as string[], asked: [] as string[], balances: 0, cleared: 0, linked: [] as string[], nullifiers: [] as string[] };
  let leaves: Leaf[] = [];
  const table = new Map<string, string>();
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url === `${HOST}/hashes/head.json`) return Response.json({ cursor: 10, trees: [4], txids: Array.from({ length: Math.ceil(count / LEAVES) }, (_, i) => Math.min(LEAVES, count - i * LEAVES)) });
    const file = /hashes\/txid-(\d+)\.bin$/.exec(url);
    if (file) {
      const [from, to] = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get('range')!)!.slice(1).map(Number) as [number, number];
      return new Response(Buffer.concat(Array.from({ length: (to + 1 - from) / 32 }, (_, i) => Buffer.from(hash(Number(file[1]) * LEAVES + from / 32 + i + 1), 'hex'))));
    }
    if (state.down) return new Response('', { status: 503 });
    const { searchParams } = new URL(url);
    const length = Math.min(count, Number(searchParams.get('length')));
    const body = init!.body as Uint8Array;
    seen.asked.push(`${length}, ${body.length / 40} notes`);
    seen.nullifiers = Array.from({ length: body.length / 40 }, (_, i) => Buffer.from(body.slice(i * 40 + 8, i * 40 + 40)).toString('hex'));
    return Response.json({ length, launch: launch < count ? launch : null, last: length ? row(length - 1) : null, rows: state.own.map((index) => ({ index, row: row(index) })) });
  }) as typeof fetch;
  const tree = {
    db: { batch: async (all: { key: string; value: string }[]) => all.forEach(({ key, value }) => table.set(key, value)) },
    getCurrentTxidIndex: async () => leaves.length - 1,
    getData: async (t: number, i: number) => leaves[t * LEAVES + i]!,
    updateData: async (t: number, i: number, leaf: Leaf) => void (leaves[t * LEAVES + i] = leaf),
    insertLeaves: async (t: number, start: number, more: Leaf[]) => {
      expect(t * LEAVES + start).toBe(leaves.length);
      if (state.refuse(t, start + more.length)) throw new Error('Cannot insert leaves. Invalid merkle root. [TXID]');
      seen.inserts.push(`${t}/${start}+${more.length}`);
      leaves = leaves.concat(more);
    },
    savePOILaunchSnapshotIfNecessary: async (_: object, last: number) => void seen.snapshots.push(`${last} of ${leaves.length}`),
    clearDataForMerkletree: async () => void (seen.cleared++, (leaves = []), table.clear()),
    getRailgunTxidLookupDBPath: (id: string) => [id],
    getTxidIndexByRailgunTxid: async (id?: string) => (id && table.has(id) ? Number(table.get(id)) : undefined),
  };
  const engine = {
    wallets: { one: { TXOs: async () => notes } },
    getTXIDMerkletree: () => tree,
    getUTXOMerkletree: () => ({ isScanning: false }),
    getLatestValidatedTxidIndex: async () => state.validated,
    quickSyncRailgunTransactionsV2: async () => [...new Set([...state.own, Math.min(count, state.validated + 1) - 1])].map((i) => ({ graphID: `tx${i}`, railgunTxid: `id${i}`, hash: state.leafOf(i), nullifiers: [`nullifier${i}`] })),
    handleNewRailgunTransactionsV2: async (_: string, __: object, all: { graphID: string; linkOnly?: () => void }[]) => all.forEach((t) => state.linkable && (seen.linked.push(t.graphID), t.linkOnly!())),
    invalidateTXOsCacheAllWallets: () => {},
    decryptBalancesAllWallets: async () => void seen.balances++,
  };
  return { state, seen, table, leaves: () => leaves, sync: () => liteTxids(engine as never, 'V2_PoseidonMerkle', chain, 100) };
};
beforeEach(() => void (globalThis.fetch = realFetch));

test('a note that is not spent keeps its nullifier to itself', async () => {
  const t = await setup({ count: 6, validated: 2, notes: [{ ...spent, nullifier: hash(77) }, { ...spent, nullifier: hash(88), spendtxid: false, commitmentType: 'TransactCommitmentV2' }] });
  await t.sync();
  expect(t.seen.nullifiers).toEqual([hash(77), hash(0)]);
});

const spent = { tree: 0, position: 1, nullifier: 'nullifier3', spendtxid: 'ab', commitmentType: 'ShieldCommitment' };

test('the leaves stop at the last validated one, with a row there; each part starts where the lists start or a tree does', async () => {
  const t = await setup({ count: LEAVES + 10, validated: LEAVES + 4, launch: 7 });
  await t.sync();
  expect(t.seen.inserts).toEqual(['0/0+7', `0/7+${LEAVES - 7}`, '1/0+5']);
  expect(t.seen.snapshots).toEqual(['6 of 7']);
  expect(t.leaves().length).toBe(LEAVES + 5);
  expect(t.leaves().at(-1)!.graphID).toBe(`tx${LEAVES + 4}`);
  expect(t.leaves().slice(0, -1).every((l, i) => l.hashOnly && l.hash === hash(i + 1))).toBe(true);
  expect(t.seen.balances).toBe(1);
  // Nothing new: no request with the wallet's notes.
  await t.sync();
  expect([t.seen.asked.length, t.seen.balances]).toEqual([1, 1]);
  // The copy has more: RAILGUN's own sync would read the rest from it. At its end, from the Squid, with no file of the copy.
  const squid = {};
  t.state.validated += 100;
  await t.sync();
  expect(await r2TxidsSdk(chain, '0x00', () => squid)).toBe(squid);
  expect(t.seen.inserts.at(-1)).toBe('1/5+5');
});

test('the row of a spend goes on its leaf, once its leaf is there and the engine linked it', async () => {
  const t = await setup({ count: 6, validated: 2, notes: [spent, { ...spent, nullifier: 'aa', spendtxid: false }] });
  t.state.own = [3];
  await t.sync();
  // Not validated yet: linked to the notes only.
  expect([t.seen.linked, t.leaves().length, t.table.size]).toEqual([['tx3'], 3, 0]);
  t.state.validated = 5;
  t.state.linkable = false;
  await t.sync();
  expect([t.leaves().length, t.table.size]).toEqual([6, 0]);
  t.state.linkable = true;
  await t.sync();
  expect(t.leaves()[3]!.graphID).toBe('tx3');
  expect(Object.fromEntries(t.table)).toEqual({ id3: '3', nullifier3: '3' });
  // Each time the one spent note alone, until its row is there.
  expect(t.seen.asked).toEqual(['3, 1 notes', '6, 1 notes', '6, 1 notes']);
  await t.sync();
  expect(t.seen.asked.length).toBe(3);
});

test('refused hashes after a part that has no row: all goes, and the engine starts again alone', async () => {
  const t = await setup({ count: 20, validated: 19, launch: 7 });
  t.state.refuse = (_, length) => length > 7;
  await t.sync();
  expect([t.leaves().length, t.seen.cleared, t.seen.balances]).toEqual([0, 1, 1]);
  t.state.refuse = () => false;
  await t.sync();
  expect(t.leaves().length).toBe(0);
});

test("a row that is not its leaf's is refused; with no service, a tree that ends with a row stays", async () => {
  const t = await setup({ count: 6, validated: 5, notes: [spent] });
  t.state.own = [3];
  t.state.leafOf = (i) => hash(i === 3 ? 99 : i + 1);
  await t.sync();
  expect([t.leaves().length, t.seen.cleared, t.table.size]).toEqual([0, 1, 0]);

  const down = await setup({ count: 9, validated: 5 });
  await down.sync();
  down.state.down = true;
  down.state.validated = 8;
  await down.sync();
  expect([down.leaves().length, down.seen.cleared]).toEqual([6, 0]);
  down.state.down = false;
  await down.sync();
  expect(down.leaves().length).toBe(9);
});
