// Local benchmark only. No real wallet input. Run from packages/engine with
// taskset -c 0,1 bun bench/lite.ts --root /tmp/ender-r2size --rust ../../apps/lite-sync/target/release/lite-sync
// Snapshot layout: <root>/<chain>.json (head), <root>/<chain>/{chunks,tail}/...
// With both implementations, each query goes to one after the other, and their answers must be the same.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fixtures } from './lite-fixtures';

const { values: options } = parseArgs({
  options: {
    root: { type: 'string' }, // Without it, the generated notes only.
    rust: { type: 'string' }, // The `lite-sync` binary. Without it, the present JavaScript and WASM only.
    'no-js': { type: 'boolean' },
    teeth: { type: 'string', default: '4' }, // See `apps/lite-sync/src/comb.rs`. 0: no tables.
    chains: { type: 'string', default: 'eth,arb,polygon,bsc,base' }, // Full scans. Empty: only the days.
    until: { type: 'string', default: '2026-12-25T00:00:00Z' },
  },
});
const { root, rust } = options;
const until = Date.parse(options.until) / 1000;
assert(Number.isFinite(until));

type Query = { chain?: string; from?: number; until?: number; tree?: number; position?: number; side?: 'received' | 'sent' };
type Result = { count: number; matches: string[]; points?: number };
type Service = { name: string; url: string; loadMs: number; memory: () => Record<string, number>; stop: () => void };
const queryOf = (q: Query) => new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)]));

async function javascript(rows: object[]): Promise<Service> {
  const start = performance.now();
  const workers = [0, 1].map(() => new Worker(new URL('./lite-worker.ts', import.meta.url).href));
  const call = <T>(worker: Worker, data: object) => new Promise<T>((resolve, reject) => {
    worker.onmessage = ({ data }) => data.error ? reject(Error(data.error)) : resolve(data.result);
    worker.onerror = reject;
    worker.postMessage(data);
  });
  await Promise.all(workers.map((w, lane) => call<number>(w, { root, lane, fixtures: rows })));
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0, idleTimeout: 0, maxRequestBodySize: 32,
    async fetch(req) {
      const key = new Uint8Array(await req.arrayBuffer());
      try {
        if (key.length !== 32) return new Response(null, { status: 400 });
        const query = new URL(req.url).searchParams;
        const data = { key, chain: query.get('chain') ?? '', from: Number(query.get('from') ?? 0), until: Number(query.get('until') ?? Infinity) };
        const results = await Promise.all(workers.map(w => call<Result>(w, data)));
        return Response.json({ count: results.reduce((n, r) => n + r.count, 0), matches: results.flatMap(r => r.matches) });
      } finally { key.fill(0); }
    },
  });
  return {
    name: 'js', url: server.url.href, loadMs: performance.now() - start,
    memory: () => ({ rssMiB: Math.round(process.memoryUsage.rss() / 2 ** 20), peakMiB: Math.round(process.resourceUsage().maxRSS / 1024) }),
    stop: () => { server.stop(true); workers.forEach(w => w.terminate()); },
  };
}

async function native(binary: string, chunk: object): Promise<Service> {
  const start = performance.now();
  const dir = mkdtempSync(join(tmpdir(), 'lite-sync-'));
  await Bun.write(join(dir, 'fixtures.json'), JSON.stringify(chunk));
  const args = ['--fixtures', join(dir, 'fixtures.json'), '--teeth', options.teeth, ...(root ? ['--root', root] : [])];
  const child = Bun.spawn([binary, ...args], { stdout: 'pipe', stderr: 'inherit' });
  let line = '';
  for await (const part of child.stdout) if ((line += Buffer.from(part)).includes('\n')) break;
  rmSync(dir, { recursive: true });
  const { port, ...load } = JSON.parse(line);
  console.log(JSON.stringify({ rust: load }));
  return {
    name: 'rust', url: 'http://127.0.0.1:' + port, loadMs: performance.now() - start,
    memory: () => {
      const status = require('node:fs').readFileSync(`/proc/${child.pid}/status`, 'utf8') as string;
      const of = (field: string) => Math.round(Number(new RegExp(field + ':\\s+(\\d+)').exec(status)![1]) / 1024);
      return { rssMiB: of('VmRSS'), peakMiB: of('VmHWM') };
    },
    stop: () => child.kill(),
  };
}

const post = (service: Service, query: Query, key: Uint8Array) => fetch(new URL('/scan?' + queryOf(query), service.url), { method: 'POST', body: key });
const random = () => crypto.getRandomValues(new Uint8Array(32));
const services: Service[] = [];
/** The Rust service's two passes: received then sent must give what one full scan gives. */
async function sides(query: Query, key: Uint8Array, all: Result) {
  const rust = services.find(s => s.name === 'rust');
  if (!rust) return {};
  const out: Record<string, { ms: number; points: number; matches: string[] }> = {};
  for (const side of ['received', 'sent'] as const) {
    const start = performance.now();
    const res = await post(rust, { ...query, side }, key);
    assert.equal(res.status, 200);
    const { count, matches, points } = await res.json() as Result;
    assert.equal(count, all.count);
    out[side] = { ms: Math.round((performance.now() - start) * 10) / 10, points: points!, matches: matches.sort() };
  }
  assert.deepEqual([...new Set([...out.received!.matches, ...out.sent!.matches])].sort(), all.matches, 'received + sent differ from all');
  return out;
}
type Check = { all?: (matches: string[]) => void; received?: (matches: string[]) => void; sent?: (matches: string[]) => void };
async function test(name: string, query: Query, key = random(), check: Check = {}) {
  const ms: Record<string, number> = {};
  let first: Result | undefined, points: number | undefined;
  for (const service of services) {
    const start = performance.now();
    const res = await post(service, query, key);
    assert.equal(res.status, 200);
    const { count, matches, points: multiplied } = await res.json() as Result;
    points ??= multiplied;
    ms[service.name] = Math.round((performance.now() - start) * 10) / 10;
    matches.sort();
    assert(count > 0, 'No records for ' + name + '. Check the snapshot and --until.');
    if (first) assert.deepEqual({ count, matches }, first, service.name + ' differs from ' + services[0]!.name);
    first ??= { count, matches };
  }
  check.all ? check.all(first!.matches) : assert.deepEqual(first!.matches, []);
  const split = await sides(query, key, first!);
  if (split.received) {
    check.received?.(split.received.matches);
    check.sent?.(split.sent!.matches);
    Object.assign(ms, { received: split.received.ms, sent: split.sent!.ms });
  }
  const multiplied = split.received && { all: points, received: split.received.points, sent: split.sent!.points };
  console.log(JSON.stringify({ name, count: first!.count, matches: first!.matches.length, ms, ...(multiplied && { points: multiplied }) }));
  return { count: first!.count, ms };
}

type Lite = Result & { received: string[]; spent: Record<string, string>; rows: Record<'commitments' | 'nullifiers' | 'unshields', object[]> };
/** A scan with the wallet's earlier notes after the key: [chain index, tree, position]. */
async function lite(query: Query, key: Uint8Array, earlier: [number, number, number][] = []) {
  const body = new Uint8Array(32 + 9 * earlier.length);
  body.set(key);
  const view = new DataView(body.buffer);
  earlier.forEach(([chain, tree, position], i) => {
    view.setUint8(32 + 9 * i, chain);
    view.setUint32(33 + 9 * i, tree);
    view.setUint32(37 + 9 * i, position);
  });
  const res = await post(services.find(s => s.name === 'rust')!, query, body);
  assert.equal(res.status, 200);
  return await res.json() as Lite;
}
const FIXTURE = 5; // its index in the service's CHAINS
const byId = (rows: object[]) => [...rows].sort((a, b) => String((a as { id: string }).id).localeCompare((b as { id: string }).id));
async function spentChecks() {
  const { rows: commitments, nullifiers, unshields, spentTx, keys, bob, alice, past } = fixtureData!;
  const at = (...positions: number[]) => positions.map(p => 'fixture/0/' + p);
  // Bob: his notes 0 and 1 are spent; the spend of note 2 is in another tree, so it is not his.
  const b = await lite({ chain: 'fixture' }, bob);
  for (const id of at(0, 1, 2, 3, 4)) assert(b.received.includes(id), id);
  assert.deepEqual(b.spent, { [at(0)[0]!]: spentTx, [at(1)[0]!]: spentTx });
  assert.deepEqual(byId(b.rows.nullifiers), byId(nullifiers.slice(0, 2)));
  assert.deepEqual(b.rows.unshields, unshields.slice(0, 1));
  // The rows are the copy's, as they were.
  assert.deepEqual(byId(b.rows.commitments), byId(b.matches.map(id => commitments[Number(id.split('/')[2])]!)));
  // Alice sent note 1: its nullifier is not one of hers.
  const a = await lite({ chain: 'fixture' }, alice);
  for (const id of at(1, 2)) assert(!a.received.includes(id), id);
  assert.deepEqual(a.spent, {});
  // A later scan with no new notes: Bob's earlier note 1 is spent, and note 3 is not.
  const later = await lite({ chain: 'fixture', from: 2 }, bob, [[FIXTURE, 0, 1], [FIXTURE, 0, 3]]);
  assert.deepEqual([later.count, later.matches, later.rows.commitments], [0, [], []]);
  assert.deepEqual(later.spent, { [at(1)[0]!]: spentTx });
  // RAILGUN's Poseidon and the service's give the same nullifiers, with keys above and below the modulus.
  for (const { key, position, tx } of keys) {
    const r = await lite({ chain: 'fixture', from: 2 }, key, [[FIXTURE, 3, position]]);
    assert.deepEqual(r.spent, { ['fixture/3/' + position]: tx });
  }
  const p = await lite({ chain: 'fixture' }, past.key);
  assert(p.received.includes('fixture/2/0') && !p.received.includes('fixture/1/65536'));
  assert.deepEqual(p.spent, { 'fixture/2/0': past.tx });
  // From a place in the trees on.
  const rest = await lite({ chain: 'fixture', tree: 0, position: 3 }, bob);
  assert.deepEqual(rest.matches, b.matches.filter(id => id.startsWith('fixture/2/') || Number(id.split('/')[2]) >= 3));
  assert.equal((await post(services.find(s => s.name === 'rust')!, { tree: 1 }, bob)).status, 400);
  // A body that is no key and whole records.
  for (const length of [31, 33, 40, 42]) assert.equal((await post(services.find(s => s.name === 'rust')!, { chain: 'fixture' }, new Uint8Array(length))).status, 400);
  console.log(JSON.stringify({ spent: 'ok', keys: keys.length }));
}
/** The wallet's rows for its proofs of innocence. The service got them in another order. */
async function txidChecks() {
  const { transactions: all } = fixtureData!;
  const service = services.find(s => s.name === 'rust')!;
  const ask = (notes: [number, number, string][], query = 'chain=fixture&length=99&launch=10', cut = 0) => {
    const body = Buffer.concat(notes.map(([tree, position, nullifier]) => {
      const record = Buffer.alloc(40);
      record.writeUInt32BE(tree, 0);
      record.writeUInt32BE(position, 4);
      record.write(nullifier.slice(2), 8, 'hex');
      return record;
    }));
    return fetch(new URL('/txids?' + query, service.url), { method: 'POST', body: body.subarray(cut) });
  };
  type Answer = { length: number; launch: number | null; last: object | null; rows: { index: number; row: object }[] };
  const none = '0x' + '11'.repeat(32);
  const found = async (...notes: [number, number, string][]) => {
    const answer = await (await ask(notes)).json() as Answer;
    assert.deepEqual([answer.length, answer.launch, answer.last], [4, 1, all[3]]);
    for (const { index, row } of answer.rows) assert.deepEqual(row, all[index]);
    return answer.rows.map(r => r.index);
  };
  assert.deepEqual(await found(), []);
  // By place: the first and last commitment of each, and not the unshield's; the third one's go on in the next tree.
  for (const [tree, position, index] of [[0, 9], [0, 10, 0], [0, 11, 0], [0, 12, 1], [0, 13, 1], [0, 14], [0, 65535, 2], [1, 0, 2], [1, 1], [99999, 99999]] as const) {
    assert.deepEqual(await found([tree, position, none]), index === undefined ? [] : [index], `${tree}/${position}`);
  }
  // By nullifier, in its own tree only; a transaction comes once.
  assert.deepEqual(await found([0, 9, all[0]!.nullifiers[0]!]), [0]);
  assert.deepEqual(await found([1, 5, all[0]!.nullifiers[0]!]), []);
  assert.deepEqual(await found([1, 5, all[3]!.nullifiers[1]!], [0, 10, all[0]!.nullifiers[1]!], [0, 11, none]), [0, 3]);
  // A shorter tree, an empty one, and a block after the last transaction.
  const at = async (query: string) => (await ask([], query)).json() as Promise<Answer>;
  assert.deepEqual(await at('chain=fixture&length=2&launch=11'), { length: 2, launch: 3, last: all[1], rows: [] });
  assert.deepEqual(await at('chain=fixture&length=0&launch=9999'), { length: 0, launch: null, last: null, rows: [] });
  for (const [status, query, cut] of [[400, 'chain=fixture&length=1&launch=1', 1], [400, 'chain=none&length=1&launch=1'], [400, 'chain=fixture&launch=1'], [400, 'chain=fixture&length=-1&launch=1'], [404, 'chain=arb&length=1&launch=1']] as const) {
    if (status === 404 && root) continue; // It has that chain.
    assert.equal((await ask([[0, 0, none]], query, cut)).status, status, query);
  }
  console.log(JSON.stringify({ txids: 'ok' }));
}
let fixtureData: Awaited<ReturnType<typeof fixtures>> | undefined;

/** Points that the chain has, from the newest rows. */
async function chainPoints() {
  if (!root) return [];
  const head = await Bun.file(root + '/eth.json').json();
  const found = new Set((await Bun.file(root + '/eth/' + head.tail.file).text()).match(/(?<="(?:blinded(?:Sender|Receiver)ViewingKey|shieldKey)": ?"0x)[0-9a-f]{64}/g));
  return [...found].slice(0, 2000);
}
try {
  fixtureData = await fixtures(await chainPoints());
  const { alice, bob, rows, nullifiers, unshields, transactions } = fixtureData;
  if (!options['no-js']) services.push(await javascript(rows));
  if (rust) services.push(await native(rust, { commitments: rows, nullifiers, unshields, transactions: [...transactions].reverse() }));
  assert(services.length, 'nothing to test');
  for (const s of services) {
    console.log(JSON.stringify({ loaded: s.name, ms: Math.round(s.loadMs), ...s.memory() }));
    assert.equal((await post(s, { chain: 'fixture' }, new Uint8Array(31))).status, 400);
    assert.equal((await post(s, { chain: 'fixture' }, new Uint8Array(33))).status === 200, false);
  }
  const at = (...positions: number[]) => positions.map(p => 'fixture/0/' + p);
  const has = (ids: string[]) => (matches: string[]) => ids.forEach(id => assert(matches.includes(id), id));
  const lacks = (ids: string[]) => (matches: string[]) => ids.forEach(id => assert(!matches.includes(id), id));
  // Bob receives the shield, the two notes from Alice and the generated ones.
  await test('bob', { chain: 'fixture' }, bob, {
    all: matches => {
      has(at(0, 1, 2, 3, 4))(matches);
      // Of the rest, all open but the odd encodings that are no point, and the note past the tree's end.
      assert(matches.length >= rows.length - 13, `${matches.length} of ${rows.length}`);
    },
    received: has(at(0, 1, 2, 3, 4)),
    sent: lacks(at(0, 1, 2, 3, 4)),
  });
  // A small-order point gives one of at most 8 secrets, so other keys can open the odd rows (5 to 16) too. RAILGUN's
  // later checks drop such a note.
  const odd = at(...Array.from({ length: 12 }, (_, i) => i + 5));
  const but = (expected: string[]) => (matches: string[]) => assert.deepEqual(matches.filter(id => !odd.includes(id)), expected);
  // Alice sent those two notes: only the second pass finds them.
  await test('alice', { chain: 'fixture' }, alice, { all: but(at(1, 2)), received: lacks(at(1, 2)), sent: has(at(1, 2)) });
  await test('nobody', { chain: 'fixture' }, random(), { all: but([]) });
  if (rust) await spentChecks();
  if (rust) await txidChecks();
  if (root) {
    for (let day = 0; day < 30; day++) await test('day/' + day, { from: until - (day + 1) * 86400, until: until - day * 86400 });
    for (const chain of options.chains.split(',').filter(Boolean)) await test(chain, { chain });
  }
  for (const s of services) console.log(JSON.stringify({ after: s.name, ...s.memory() }));
} finally { services.forEach(s => s.stop()); }
