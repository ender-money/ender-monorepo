// Lite Sync from end to end: RAILGUN's engine syncs from the commitments' hashes and `apps/lite-sync`, and spends the
// notes that only the service told it of. On a local fork of Sepolia: no real funds, new random phrases at each run.
//   CHROME=<Chromium> ANVIL=<anvil> bun bench/lite-spend.ts --rust ../../apps/lite-sync/target/release/lite-sync
// SEPOLIA_RPC gives another upstream (it must serve the state of a block some minutes old).
//
// The run takes Sepolia's QuickSync copy and forks the chain at its last block. It adds the fork's events to its own
// copy of the files, so a new wallet that opens after that can know them from the service alone: the check fails when
// such a wallet reads a file of the whole history, or asks the RPC for logs that the copy has.
//
//   --sync eth --root <snapshot> --rpc <url>   only the first sync of an empty new wallet, with and without Lite
//     Sync, from a snapshot of a real network (after `scripts/hashes-export.mjs`). `--skip full` leaves one out.
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { HDNodeWallet, JsonRpcProvider, Wallet, hexlify, parseEther, randomBytes, zeroPadValue } from 'ethers';
import puppeteer, { type Page } from 'puppeteer-core';

import { NETWORK_CONFIG, type NetworkName } from '@railgun-community/shared-models';
import { decode, encode, type EngineCommand, type HistoryItem, type ShieldCall, type SpendCall, type SpendEstimate, type WalletInfo } from '@ender/sdk/protocol';
import { rowsOf, type Log } from '../../../apps/quicksync/src/base';
import { exportHashes } from '../../../scripts/hashes-export.mjs';
import { cpuWorkerOptions, engineBuildOptions } from '../build.mjs';
import { wasmPath, workerBuildOptions } from '../../web-sqlite/build.mjs';

const { values: options } = parseArgs({
  options: { rust: { type: 'string' }, sync: { type: 'string' }, root: { type: 'string' }, rpc: { type: 'string' }, skip: { type: 'string' } },
});
assert(process.env.CHROME && options.rust, 'usage: CHROME=<Chromium> bun bench/lite-spend.ts --rust <lite-sync>');
const only = options.sync;
assert(!only || (options.root && options.rpc), '--sync needs --root and --rpc');
const folder = only ?? 'sepolia';
const network = { eth: 'Ethereum', arb: 'Arbitrum', polygon: 'Polygon', bsc: 'BNB_Chain', sepolia: 'Ethereum_Sepolia' }[folder] as NetworkName;
const { chain, proxyContract, baseToken } = NETWORK_CONFIG[network];
const token = baseToken.wrappedAddress.toLowerCase();
const upstream = process.env.SEPOLIA_RPC ?? 'https://ethereum-sepolia-rpc.publicnode.com';
const COPY = 'https://sync.ender.money';

const t0 = Date.now();
const log = (line: string) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s ${line}`);
const work = mkdtempSync(join(tmpdir(), 'ender-lite-'));
const root = options.root ?? join(work, 'copy');
const stops: (() => unknown)[] = [() => rmSync(work, { recursive: true, force: true })];

// --- The service ------------------------------------------------------------------------------
let service: { port: number; stop: () => void } | null = null;
const startService = async () => {
  service?.stop();
  const child = spawn(options.rust!, ['--root', root, '--chains', folder, '--threads', '2'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const line = await new Promise<string>((resolve, reject) => {
    child.stdout.once('data', (d) => resolve(String(d)));
    child.once('exit', (code) => reject(new Error(`lite-sync ended with ${code}`)));
  });
  service = { port: JSON.parse(line).port, stop: () => child.kill() };
};
stops.push(() => service?.stop());

// --- One local server: the pages, the copy, the service and the chain ---------------------------
type Seen = { files: Map<string, number>; logsFrom: number[]; lite: number; rpc: number };
/** By the page's host name: each wallet has its own origin, so its own database. */
const seen = new Map<string, Seen>();
const nameOf = (origin: string | null) => (origin ? new URL(origin).hostname.split('.')[0]! : '');
const seenOf = (origin: string | null): Seen => {
  const name = nameOf(origin);
  if (!seen.has(name)) seen.set(name, { files: new Map(), logsFrom: [], lite: 0, rpc: 0 });
  return seen.get(name)!;
};
/** Origins that get one wrong hash, and those that get no service. */
const [wrong, downFor] = [new Set<string>(), new Set<string>()];
let rpcUrl = options.rpc ?? '';
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET, POST' };
const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  idleTimeout: 120,
  fetch: async (req) => {
    const { pathname, search } = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const from = seenOf(req.headers.get('origin'));
    if (pathname === '/rpc') {
      const body = await req.text();
      for (const call of [JSON.parse(body)].flat()) if (call.method === 'eth_getLogs') from.logsFrom.push(Number(call.params[0].fromBlock));
      from.rpc++;
      const res = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      return new Response(await res.arrayBuffer(), { status: res.status, headers: { ...cors, 'content-type': 'application/json' } });
    }
    if (pathname === '/lite/scan') {
      if (!service || downFor.has(nameOf(req.headers.get('origin')))) return new Response('stopped', { status: 503, headers: cors });
      const res = await fetch(`http://127.0.0.1:${service.port}/scan${search}`, { method: 'POST', body: await req.arrayBuffer() });
      const body = await res.arrayBuffer();
      from.lite += body.byteLength;
      return new Response(body, { status: res.status, headers: cors });
    }
    const base = pathname.startsWith('/copy/') ? root : join(work, 'pages');
    const path = normalize(join(base, pathname.replace(/^\/copy\//, '').replace(new RegExp(`^${folder}/head.json$`), `${folder}.json`)));
    if (!path.startsWith(base) || !existsSync(path)) return new Response('not found', { status: 404, headers: cors });
    let bytes: Uint8Array<ArrayBuffer> = new Uint8Array(readFileSync(path));
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get('range') ?? '');
    if (wrong.has(nameOf(req.headers.get('origin'))) && path.endsWith('.bin')) bytes[40] = bytes[40]! ^ 1;
    if (range) bytes = bytes.slice(Number(range[1]), Number(range[2]) + 1);
    if (base === root) from.files.set(pathname, (from.files.get(pathname) ?? 0) + bytes.length);
    const type = { html: 'text/html', js: 'text/javascript', wasm: 'application/wasm' }[pathname.split('.').at(-1)!] ?? 'application/octet-stream';
    return new Response(bytes, { status: range ? 206 : 200, headers: { ...cors, 'content-type': type } });
  },
});
stops.push(() => server.stop(true));

const pages = async () => {
  process.env.ENDER_FORK = '1';
  process.env.QUICKSYNC_URL = `http://127.0.0.1:${server.port}/copy`;
  const one = (kind: 'lite' | 'full') => {
    // Read when the options are made, so each page gets its own.
    process.env.LITE_SYNC_URL = kind === 'lite' ? `http://127.0.0.1:${server.port}/lite` : '';
    const out = join(work, 'pages', kind);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'index.html'), '<!doctype html><script src="page.js"></script>');
    cpSync(wasmPath(), join(out, 'mc-wa-sqlite.wasm'));
    return [
      build({ ...engineBuildOptions(), entryPoints: [join(import.meta.dir, 'lite-page.ts')], outfile: join(out, 'page.js') }),
      build({ ...cpuWorkerOptions({}), outfile: join(out, 'cpu-worker.js') }),
      build({ ...workerBuildOptions(), outfile: join(out, 'sql-worker.js') } as never),
    ];
  };
  await Promise.all([...one('lite'), ...one('full')]);
};

// --- A wallet in a page --------------------------------------------------------------------------
type Note = { at: string; txid: string; spent: string | false; value: string; token: string; nullifier: string; blinded: string; block: number; time: number; type: string };
let browser: Awaited<ReturnType<typeof puppeteer.launch>>;
/** The keys of each origin's stores, to open it again. */
const keys = new Map<string, { storeKey: string; encryptionKey: string }>();
const open = async (name: string, kind: 'lite' | 'full', phrase: string) => {
  const page: Page = await browser.newPage();
  const lines: string[] = [];
  let started = Date.now();
  /** When RAILGUN gave the first balance of this scan. */
  let shown = 0;
  page.on('console', (m) => {
    const text = m.text();
    if (text === 'Balances') shown ||= Date.now() - started;
    if (/Lite Sync|QuickSync R2|engine:|Finished trees/.test(text)) lines.push(text.split('\n')[0]!);
    if (process.env.VERBOSE && !text.startsWith('using deprecated')) log(`[${name}] ${text.slice(0, 400)}`);
  });
  page.on('pageerror', (e) => lines.push(`page error: ${String(e)}`));
  await page.goto(`http://${name}.localhost:${server.port}/${kind}/index.html`);
  const again = keys.has(name);
  if (!again) keys.set(name, { storeKey: hexlify(randomBytes(32)).slice(2), encryptionKey: hexlify(randomBytes(32)).slice(2) });
  const { storeKey, encryptionKey } = keys.get(name)!;
  const send = async <T>(command: EngineCommand): Promise<T> => decode<T>(await page.evaluate((c) => (window as never as { engine(c: string): Promise<string> }).engine(c), encode(command)));
  await send({ type: 'transport', mode: 'direct' });
  await send({ type: 'start', walletSource: 'ender', poiNodeUrls: [], storeKey });
  const add = (mnemonic: string) => send<WalletInfo>({ type: 'createWallet', encryptionKey, mnemonic });
  const { id, railgunAddress } = await add(phrase);
  started = Date.now();
  shown = 0;
  await send({ type: 'loadProvider', networkName: network, providerConfig: { chainId: chain.id, providers: [{ provider: `http://127.0.0.1:${server.port}/rpc`, priority: 1, weight: 2, maxLogsPerBatch: 1, stallTimeout: 2500 }] }, pollingInterval: 3_600_000 });
  const refresh = (walletId = id) => send({ type: 'refreshBalances', chain, walletIds: [walletId] });
  await refresh();
  const ms = Date.now() - started;
  const notes = (walletId = id) => page.evaluate((n, w) => (window as never as { notes(n: string, w: string): Promise<Note[]> }).notes(n, w), network as string, walletId);
  const history = async (walletId = id) => (await send<HistoryItem[]>({ type: 'history', networkName: network, walletId })).sort((a, b) => a.block! - b.block!);
  const balance = async (walletId = id) => (await notes(walletId)).filter((n) => n.spent === false).reduce((sum, n) => sum + BigInt(n.value), 0n);
  const spend = async (kind: 'transfer' | 'unshield', to: string, amount: bigint) => {
    const command = { spend: { kind, networkName: network, walletId: id, token, amount, to }, encryptionKey, fees: { maxFeePerGas: 10n ** 10n, maxPriorityFeePerGas: 10n ** 9n } };
    const { gasEstimate } = await send<SpendEstimate>({ type: 'estimateSpend', ...command });
    const at = Date.now();
    const call = await send<SpendCall>({ type: 'proveSpend', ...command, gasEstimate });
    return { ...call, ms: Date.now() - at };
  };
  const storage = () => page.evaluate(() => (window as never as { storage(): Promise<number> }).storage());
  log(`${name}: ${again ? 'opened again' : 'first sync'} in ${ms} ms${shown ? `, the balance after ${shown} ms` : ''}${lines.length ? `\n    ${lines.join('\n    ')}` : ''}`);
  return { name, id, address: railgunAddress, send, add, refresh, notes, history, balance, spend, storage, lines, ms, close: () => page.close() };
};
type Opened = Awaited<ReturnType<typeof open>>;
const newPhrase = () => HDNodeWallet.createRandom().mnemonic!.phrase;
const bytesOf = (s: Seen) => [...s.files.values()].reduce((a, b) => a + b, 0) + s.lite;

/** This wallet knew the copy's blocks from the service and the hashes alone. */
const onlyLite = (w: Opened, cursor: number) => {
  const s = seen.get(w.name)!;
  assert(w.lines.some((l) => l.startsWith(`Lite Sync: chain ${chain.id} to block ${cursor}`)), `${w.name}: no Lite Sync to ${cursor}`);
  assert(!w.lines.some((l) => /Lite Sync failed|Invalid merkle|page error/.test(l)), `${w.name}: ${w.lines.join(' | ')}`);
  assert.deepEqual([...s.files.keys()].filter((f) => !f.includes('/hashes/')), [], `${w.name} read the whole history`);
  assert(s.logsFrom.every((from) => from >= cursor), `${w.name} asked for logs from ${Math.min(...s.logsFrom)}, before ${cursor}`);
};

// --- The checks ----------------------------------------------------------------------------------
const spendCheck = async () => {
  // The copy, as it is now: one head, then its files.
  const head = await (await fetch(`${COPY}/${folder}/head.json`)).json();
  await Promise.all([...head.chunks, head.tail].map(async ({ file }: { file: string }) => {
    const path = join(root, folder, file);
    mkdirSync(join(path, '..'), { recursive: true });
    const res = await fetch(`${COPY}/${folder}/${file}`);
    assert(res.ok, `${file}: HTTP ${res.status}`);
    writeFileSync(path, new Uint8Array(await res.arrayBuffer()));
  }));
  const saveHead = () => (writeFileSync(join(root, `${folder}.json`), JSON.stringify(head)), exportHashes(root, folder));
  saveHead();
  const port = 18_600 + Math.floor(Math.random() * 300);
  rpcUrl = `http://127.0.0.1:${port}`;
  const anvil = spawn(process.env.ANVIL ?? 'anvil', ['--fork-url', upstream, '--fork-block-number', String(head.cursor), '--port', String(port), '--chain-id', String(chain.id), '--silent'], { stdio: 'ignore' });
  stops.push(() => anvil.kill());
  const fork = new JsonRpcProvider(rpcUrl, chain.id, { staticNetwork: true, cacheTimeout: -1, pollingInterval: 100 });
  stops.push(() => fork.destroy());
  await Promise.all([startService(), pages()]);
  for (let i = 0; ; i++) {
    if (await fork.getBlockNumber().catch(() => 0)) break;
    assert(i < 100, 'anvil did not start');
    await Bun.sleep(200);
  }
  log(`ready: the fork and the copy are at block ${head.cursor}`);

  const payer = new Wallet(hexlify(randomBytes(32)), fork);
  await fork.send('anvil_setBalance', [payer.address, `0x${parseEther('100').toString(16)}`]);
  const mine = async (call: { to: string; data: string; value: bigint }) => {
    const receipt = await (await payer.sendTransaction({ to: call.to, data: call.data, value: call.value })).wait();
    assert.equal(receipt!.status, 1);
    return receipt!;
  };
  const shield = async (w: Opened, amount: bigint) => mine(await w.send<ShieldCall>({ type: 'populateShield', networkName: network, shieldPrivateKey: hexlify(randomBytes(32)).slice(2), railgunAddress: w.address, token: null, amount }));
  /** The fork's events go into the copy, and the service starts again with it. */
  const advance = async () => {
    const to = await fork.getBlockNumber();
    const logs = (await fork.send('eth_getLogs', [{ address: proxyContract, fromBlock: `0x${(head.cursor + 1).toString(16)}`, toBlock: `0x${to.toString(16)}` }])) as Log[];
    for (const l of logs) l.blockTimestamp ??= (await fork.send('eth_getBlockByNumber', [l.blockNumber, false])).timestamp;
    const rows = rowsOf(logs);
    appendFileSync(join(root, folder, head.tail.file), rows.map((r) => `\n${JSON.stringify([r.k, r.row])}`).join(''));
    head.cursor = head.tail.toBlock = to;
    const { trees } = saveHead();
    await startService();
    log(`the copy is at block ${to}: ${rows.length} rows more, trees of ${trees}`);
  };
  const net = (amount: bigint) => amount - (amount * 25n) / 10_000n;

  const [alice, bob] = [newPhrase(), newPhrase()];
  const [a1, b1] = await Promise.all([open('a1', 'lite', alice), open('b1', 'lite', bob)]);
  assert.deepEqual(await a1.notes(), []);
  await shield(a1, parseEther('0.05'));
  await shield(a1, parseEther('0.03'));
  await a1.refresh();
  assert.equal(await a1.balance(), net(parseEther('0.05')) + net(parseEther('0.03')));
  const pay = parseEther('0.06');
  const sent = await a1.spend('transfer', b1.address, pay);
  await mine(sent);
  await b1.refresh();
  assert.equal(await b1.balance(), pay);
  log(`setup: two shields and a private payment (proof ${sent.ms} ms), read from the chain`);
  await Promise.all([a1.close(), b1.close()]);
  await advance();

  // New devices: all that they know of the notes is from the service. `af` reads the whole history, to compare.
  const [a2, a3, b2, af] = await Promise.all([open('a2', 'lite', alice), open('a3', 'lite', alice), open('b2', 'lite', bob), open('af', 'full', alice)]);
  for (const w of [a2, a3, b2]) onlyLite(w, head.cursor);
  assert(seen.get('af')!.lite === 0 && [...seen.get('af')!.files.keys()].some((f) => f.includes('/tail/')), 'the full wallet did not read the history');
  const left = net(parseEther('0.05')) + net(parseEther('0.03')) - pay;
  assert.equal(await a2.balance(), left);
  assert.equal((await a2.notes()).length, 3);
  assert.deepEqual(await a2.notes(), await af.notes());
  assert.deepEqual(await a2.history(), await af.history());
  assert.equal(await b2.balance(), pay);
  log(`new devices: the same notes and history as from the whole history (${(await a2.history()).length} items)`);
  await a3.close();

  // Spends of notes that came from the service, with paths from the hashes.
  const outside = Wallet.createRandom().address;
  const [back, out] = await Promise.all([b2.spend('transfer', a2.address, parseEther('0.02')), a2.spend('unshield', outside, parseEther('0.01'))]);
  await mine(back);
  const receipt = await mine(out);
  const received = receipt.logs.filter((l) => l.address.toLowerCase() === token && l.topics[2] === zeroPadValue(outside, 32).toLowerCase()).reduce((sum, l) => sum + BigInt(l.data), 0n);
  assert.equal(received, net(parseEther('0.01')));
  log(`spent on the fork: a payment (proof ${back.ms} ms) and an unshield (proof ${out.ms} ms) of notes from Lite Sync`);
  await Promise.all([a2.close(), b2.close(), af.close()]);
  await advance();

  // A device that was closed since: the spend of a note that it knows, and a new note, from the service.
  seen.delete('a3');
  const again = await open('a3', 'lite', alice);
  onlyLite(again, head.cursor);
  const now = left - parseEther('0.01') + parseEther('0.02');
  assert.equal(await again.balance(), now);
  const hashes = [...seen.get('a3')!.files].filter(([f]) => f.endsWith('.bin')).reduce((sum, [, n]) => sum + n, 0);
  assert(hashes < 32 * 20, `it read ${hashes} bytes of hashes again`);
  log(`a closed device: the new spend and note, with ${hashes} bytes of hashes`);

  // Each of these has the notes of the whole history in the end.
  wrong.add('aw');
  downFor.add('ad');
  const [full, bad, down, second] = await Promise.all([
    open('ag', 'full', alice),
    // A wrong hash: the contract refuses the tree, and the next scan reads the whole history.
    open('aw', 'lite', alice).then(async (w) => (await w.refresh(), w)),
    // No service.
    open('ad', 'lite', alice),
    // A second wallet in a document whose trees have only hashes.
    again.add(bob).then(async (w) => (await again.refresh(w.id), w)),
  ]);
  assert.deepEqual(await again.notes(), await full.notes());
  assert.deepEqual(await again.history(), await full.history());
  assert.deepEqual(await bad.notes(), await full.notes());
  assert.equal(await again.balance(second.id), pay - parseEther('0.02'));
  assert(down.lines.some((l) => l.includes('Lite Sync failed')), 'the service was down, and the wallet did not say so');
  assert.deepEqual(await down.notes(), await full.notes());
  log('a second wallet, a wrong hash, and no service: the right notes each time');
};

const syncOnly = async () => {
  await Promise.all([startService(), pages()]);
  for (const kind of ['lite', 'full'] as const) {
    if (options.skip === kind) continue;
    const w = await open(kind, kind, newPhrase());
    const s = seen.get(kind)!;
    log(`${kind}: ${(bytesOf(s) / 2 ** 20).toFixed(1)} MiB of files, ${s.rpc} RPC requests, logs from ${Math.min(...s.logsFrom)}, ${((await w.storage()) / 2 ** 20).toFixed(0)} MiB stored`);
    await w.close();
  }
};

const end = async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
};
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void end().finally(() => process.exit(1)));
try {
  browser = await puppeteer.launch({ executablePath: process.env.CHROME, headless: true, userDataDir: join(work, 'profile'), // The pages work at the same time: none may wait as a hidden tab.
    args: ['--no-first-run', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'], protocolTimeout: 900_000 });
  stops.push(() => browser.close());
  await (only ? syncOnly() : spendCheck());
  log('ok');
} finally {
  await end();
}
process.exit(0);
