// Lite Sync from end to end: RAILGUN's engine syncs from the commitments' hashes and `apps/lite-sync`, and spends the
// notes that only the service told it of. On a local fork of Sepolia: no real funds, new random phrases at each run.
//   CHROME=<Chromium> ANVIL=<anvil> bun bench/lite-spend.ts --rust ../../apps/lite-sync/target/release/lite-sync
// SEPOLIA_RPC gives another upstream (it must serve the state of a block some minutes old).
//
// The run takes Sepolia's QuickSync copy and forks the chain at its last block. It adds the fork's events to its own
// copy of the files, so a new wallet that opens after that can know them from the service alone: the check fails when
// such a wallet reads a file of the whole history, or asks the RPC for logs that the copy has.
//
//   --poi   the proofs of innocence instead: the same fork, with this file as RAILGUN's node. The wallets make their TXID
//     tree from its hashes, and the proof after a spend from the rows that the service gives them.
//   --sync eth --root <snapshot> --rpc <url>   only the first sync of an empty new wallet, with and without Lite
//     Sync, from a snapshot of a real network, with its real node (after `scripts/hashes-export.mjs`). `--skip full` leaves one out.
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { gunzipSync, gzipSync } from 'node:zlib';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { HDNodeWallet, Interface, JsonRpcProvider, Wallet, hexlify, parseEther, randomBytes, zeroPadValue } from 'ethers';
import puppeteer, { type Page } from 'puppeteer-core';

import { NETWORK_CONFIG, type NetworkName } from '@railgun-community/shared-models';
import { createDummyMerkleProof } from '@railgun-engine/merkletree/merkle-proof';
import { calculateRailgunTransactionVerificationHash } from '@railgun-engine/transaction/railgun-txid';
import { hashBoundParamsV2 } from '@railgun-engine/transaction/bound-params';
import { initPoseidonPromise, poseidonHex } from '@railgun-engine/utils/poseidon';
import { ABIRailgunSmartWallet } from '@railgun-community/engine';
import { decode, encode, type EngineCommand, type HistoryItem, type ShieldCall, type SpendCall, type SpendEstimate, type TxidStatus, type WalletInfo } from '@ender/sdk/protocol';
import { rowsOf, type Log } from '../../../apps/quicksync/src/base';
import { txidHashes } from '../../../apps/quicksync/src/txid-hash';
import { exportHashes } from '../../../scripts/hashes-export.mjs';
import { cpuWorkerOptions, engineBuildOptions } from '../build.mjs';
import { wasmPath, workerBuildOptions } from '../../web-sqlite/build.mjs';

const { values: options } = parseArgs({
  options: { rust: { type: 'string' }, sync: { type: 'string' }, root: { type: 'string' }, rpc: { type: 'string' }, skip: { type: 'string' }, poi: { type: 'boolean' } },
});
assert(process.env.CHROME && options.rust, 'usage: CHROME=<Chromium> bun bench/lite-spend.ts --rust <lite-sync>');
const only = options.sync;
/** With the proofs of innocence: a real build, and not the one for a fork. */
const withPoi = !!options.poi || !!only;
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
const [wrong, wrongTxids, downFor] = [new Set<string>(), new Set<string>(), new Set<string>()];
let rpcUrl = options.rpc ?? '';
/** RAILGUN's node: the real one, or this file (`poiCheck`). */
let poiNode = async (body: string): Promise<string> => (await fetch('https://ppoi.fdi.network', { method: 'POST', headers: { 'content-type': 'application/json' }, body })).text();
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
    if (pathname === '/poi') return new Response(await poiNode(await req.text()), { headers: { ...cors, 'content-type': 'application/json' } });
    if (pathname === '/lite/scan' || pathname === '/lite/txids') {
      if (!service || downFor.has(nameOf(req.headers.get('origin')))) return new Response('stopped', { status: 503, headers: cors });
      const res = await fetch(`http://127.0.0.1:${service.port}${pathname.slice(5)}${search}`, { method: 'POST', body: await req.arrayBuffer() });
      const body = await res.arrayBuffer();
      from.lite += body.byteLength;
      return new Response(body, { status: res.status, headers: cors });
    }
    const base = pathname.startsWith('/copy/') ? root : join(work, 'pages');
    const path = normalize(join(base, pathname.replace(/^\/copy\//, '').replace(new RegExp(`^${folder}/head.json$`), `${folder}.json`)));
    if (!path.startsWith(base) || !existsSync(path)) return new Response('not found', { status: 404, headers: cors });
    let bytes: Uint8Array<ArrayBuffer> = new Uint8Array(readFileSync(path));
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get('range') ?? '');
    if (wrong.has(nameOf(req.headers.get('origin'))) && /\/\d+\.bin$/.test(path)) bytes[40] = bytes[40]! ^ 1;
    if (wrongTxids.has(nameOf(req.headers.get('origin'))) && path.includes('txid-')) bytes[40] = bytes[40]! ^ 1;
    if (range) bytes = bytes.slice(Number(range[1]), Number(range[2]) + 1);
    if (base === root) from.files.set(pathname, (from.files.get(pathname) ?? 0) + bytes.length);
    const type = { html: 'text/html', js: 'text/javascript', wasm: 'application/wasm' }[pathname.split('.').at(-1)!] ?? 'application/octet-stream';
    return new Response(bytes, { status: range ? 206 : 200, headers: { ...cors, 'content-type': type } });
  },
});
stops.push(() => server.stop(true));

const pages = async () => {
  process.env.ENDER_FORK = withPoi ? '' : '1';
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
  await send({ type: 'start', walletSource: 'ender', poiNodeUrls: withPoi ? [`http://127.0.0.1:${server.port}/poi`] : [], storeKey });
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
  const proofs = () => page.evaluate((n, w) => (window as never as { proofs(n: string, w: string): Promise<{ id: string; data: unknown }[]> }).proofs(n, w), network as string, id);
  const txids = () => send<TxidStatus>({ type: 'txidStatus', networkName: network });
  const storage = () => page.evaluate(() => (window as never as { storage(): Promise<number> }).storage());
  log(`${name}: ${again ? 'opened again' : 'first sync'} in ${ms} ms${shown ? `, the balance after ${shown} ms` : ''}${lines.length ? `\n    ${lines.join('\n    ')}` : ''}`);
  return { name, id, address: railgunAddress, send, add, refresh, notes, history, balance, spend, proofs, txids, storage, lines, ms, close: () => page.close() };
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
/** The fork, and this run's own copy of the files, which gets the fork's events (`advance`). */
const forkOf = async () => {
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
  const advance = async (transactions: (logs: Log[]) => Promise<object[]> = async () => []) => {
    const to = await fork.getBlockNumber();
    const logs = (await fork.send('eth_getLogs', [{ address: proxyContract, fromBlock: `0x${(head.cursor + 1).toString(16)}`, toBlock: `0x${to.toString(16)}` }])) as Log[];
    for (const l of logs) l.blockTimestamp ??= (await fork.send('eth_getBlockByNumber', [l.blockNumber, false])).timestamp;
    const rows: { k: string; row: object }[] = [...rowsOf(logs), ...(await transactions(logs)).map((row) => ({ k: 'transactions', row }))];
    appendFileSync(join(root, folder, head.tail.file), rows.map((r) => `\n${JSON.stringify([r.k, r.row])}`).join(''));
    head.cursor = head.tail.toBlock = to;
    const { trees } = saveHead();
    await startService();
    log(`the copy is at block ${to}: ${rows.length} rows more, trees of ${trees}`);
  };
  return { head, saveHead, mine, shield, advance };
};
const net = (amount: bigint) => amount - (amount * 25n) / 10_000n;

const spendCheck = async () => {
  const { head, mine, shield, advance } = await forkOf();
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

type TxRow = Parameters<typeof txidHashes>[0] & { id: string; leafHash: string; verificationHash: string };
const poiCheck = async () => {
  await initPoseidonPromise;
  const { head, saveHead, mine, shield, advance } = await forkOf();
  // RAILGUN's Squid has a break in the chain of verification hashes on Sepolia, where the engine's own sync stops. In
  // this copy it has none, so that a wallet with the whole history can go to the end too.
  const read = (file: string) => readFileSync(join(root, folder, file));
  const chunks = head.chunks.map(({ file }: { file: string }) => ({ file, rows: JSON.parse(gunzipSync(read(file)).toString()) as { transactions: TxRow[] } }));
  const tail = read(head.tail.file).toString().split('\n').filter(Boolean).map((l) => JSON.parse(l) as [string, TxRow]);
  const all = [...chunks.flatMap((c: { rows: { transactions: TxRow[] } }) => c.rows.transactions), ...tail.filter(([k]) => k === 'transactions').map(([, row]) => row)].sort((a, b) => (a.id < b.id ? -1 : 1));
  const chained = (row: TxRow, before: TxRow | undefined) => (row.verificationHash = calculateRailgunTransactionVerificationHash(before?.verificationHash, row.nullifiers[0]!));
  let broken = 0;
  all.forEach((row, i) => (row.verificationHash !== chained(row, all[i - 1]) ? broken++ : 0));
  for (const { file, rows } of chunks) writeFileSync(join(root, folder, file), gzipSync(JSON.stringify(rows)));
  writeFileSync(join(root, folder, head.tail.file), tail.map((l) => JSON.stringify(l)).join('\n'));
  saveHead();
  log(`the copy's ${all.length} RAILGUN transactions; ${broken} verification hashes made again`);

  // RAILGUN's node: it knows each root of the TXID tree, up to the last transaction that it has validated.
  const zeros = Array.from({ length: 16 }).reduce<string[]>((z) => [...z, poseidonHex([z.at(-1)!, z.at(-1)!])], [2051258411002736885948763699317990061539314419500486054347250703186609807356n.toString(16).padStart(64, '0')]);
  const rootAt = (index: number) => zeros.slice(0, 16).reduce((level, zero) => Array.from({ length: Math.ceil(level.length / 2) }, (_, i) => poseidonHex([level[2 * i]!, level[2 * i + 1] ?? zero])), all.slice(0, index + 1).map((t) => t.leafHash))[0]!;
  let validated = all.length - 1;
  let asked = 0;
  const accepted = new Set<string>();
  type Submitted = { txidMerkleroot: string; txidMerklerootIndex: number; blindedCommitmentsOut: string[]; railgunTxidIfHasUnshield: string };
  const submitted: Submitted[] = [];
  const answers: Record<string, (p: never) => unknown> = {
    ppoi_validated_txid: () => ({ validatedTxidIndex: validated, validatedTxidMerkleroot: rootAt(validated) }),
    ppoi_validate_txid_merkleroot: ({ index, merkleroot }: { index: number; merkleroot: string }) => (asked++, index <= validated && rootAt(index) === merkleroot),
    ppoi_validate_poi_merkleroots: () => true,
    ppoi_pois_per_list: ({ listKeys, blindedCommitmentDatas }: { listKeys: string[]; blindedCommitmentDatas: { type: string; blindedCommitment: string }[] }) =>
      Object.fromEntries(blindedCommitmentDatas.map((b) => [b.blindedCommitment, Object.fromEntries(listKeys.map((k) => [k, b.type === 'Shield' || accepted.has(BigInt(b.blindedCommitment).toString()) ? 'Valid' : 'Missing']))])),
    ppoi_merkle_proofs: ({ blindedCommitments }: { blindedCommitments: string[] }) => blindedCommitments.map((b) => createDummyMerkleProof(b.replace(/^0x/, ''))),
    // The engine verifies its proof before it sends it.
    ppoi_submit_transact_proof: ({ transactProofData: p }: { transactProofData: Submitted }) => {
      assert.equal(p.txidMerkleroot.replace(/^0x/, ''), rootAt(Number(p.txidMerklerootIndex)), 'a proof with a root that is not the TXID tree');
      submitted.push(p);
      for (const b of [...p.blindedCommitmentsOut, p.railgunTxidIfHasUnshield]) accepted.add(BigInt(b).toString());
      return null;
    },
  };
  poiNode = async (body) => {
    const { id, method, params } = JSON.parse(body);
    if (!answers[method]) throw new Error(`the test's node does not know ${method}`);
    return JSON.stringify({ jsonrpc: '2.0', id, result: answers[method]!(params as never) });
  };

  /** The rows of the fork's spends, as RAILGUN's Squid makes them. */
  const abi = new Interface(ABIRailgunSmartWallet as never);
  const spends: Awaited<ReturnType<typeof mine>>[] = [];
  const spent = async (call: Parameters<typeof mine>[0]) => {
    const receipt = await mine(call);
    spends.push(receipt);
    calls.set(receipt.hash, call.data);
  };
  const calls = new Map<string, string>();
  const rowsOfSpends = async (logs: Log[]) => spends.splice(0).flatMap((receipt) => {
    const made = logs.filter((l) => l.transactionHash === receipt.hash).map((l) => abi.parseLog(l)).find((l) => l?.name === 'Transact')!.args;
    const block = logs.find((l) => l.transactionHash === receipt.hash)!;
    let position = Number(made.startPosition);
    const word = (n: number) => n.toString(16).padStart(64, '0');
    return [...abi.parseTransaction({ data: calls.get(receipt.hash)! })!.args[0]].map((t, i) => {
      const hasUnshield = t.boundParams.unshield !== 0n;
      const { tokenType, tokenAddress, tokenSubID } = t.unshieldPreimage.token;
      const row = {
        id: `0x${word(receipt.blockNumber)}${word(receipt.index)}${word(i)}`, blockNumber: String(receipt.blockNumber), blockTimestamp: String(Number(block.blockTimestamp)), transactionHash: receipt.hash,
        nullifiers: [...t.nullifiers] as string[], commitments: [...t.commitments] as string[], boundParamsHash: `0x${hashBoundParamsV2(t.boundParams).toString(16).padStart(64, '0')}`,
        utxoTreeIn: String(t.boundParams.treeNumber), utxoTreeOut: String(made.treeNumber), utxoBatchStartPositionOut: String(position), hasUnshield,
        unshieldToken: { tokenType: ['ERC20', 'ERC721', 'ERC1155'][Number(tokenType)], tokenAddress, tokenSubID: `0x${tokenSubID.toString(16).padStart(2, '0')}` },
        unshieldToAddress: hasUnshield ? `0x${t.unshieldPreimage.npk.slice(-40)}` : `0x${'0'.repeat(40)}`, unshieldValue: String(t.unshieldPreimage.value), verificationHash: '',
      };
      position += row.commitments.length - (hasUnshield ? 1 : 0);
      const whole: TxRow = { ...row, ...txidHashes(row) };
      chained(whole, all.at(-1));
      all.push(whole);
      return whole;
    });
  });
  /** Its TXID tree is RAILGUN's, up to the last validated transaction. */
  const atRoot = async (w: Opened) => assert.deepEqual(await w.txids(), { local: validated, validated });
  const onlyHashes = (w: Opened) => {
    onlyLite(w, head.cursor);
    assert(!w.lines.some((l) => /transactions failed|Stopping queue/.test(l)), `${w.name}: ${w.lines.join(' | ')}`);
  };

  // A payment and an unshield. The wallet that makes them closes before RAILGUN's node has seen them.
  const [alice, bob] = [newPhrase(), newPhrase()];
  const [a1, b1] = await Promise.all([open('a1', 'lite', alice), open('b1', 'lite', bob)]);
  onlyHashes(a1);
  await atRoot(a1);
  await shield(a1, parseEther('0.05'));
  await a1.refresh();
  await spent(await a1.spend('transfer', b1.address, parseEther('0.02')));
  // The change waits for its proof: this one is from a second shield.
  await shield(a1, parseEther('0.03'));
  await a1.refresh();
  await spent(await a1.spend('unshield', Wallet.createRandom().address, parseEther('0.01')));
  assert.equal(submitted.length, 0);
  await Promise.all([a1.close(), b1.close()]);
  await advance(rowsOfSpends);
  log('setup: a payment and an unshield, which RAILGUN\'s node has not validated');

  // A new device: the notes are there, and their proofs wait for the node.
  const a2 = await open('a2', 'lite', alice);
  onlyHashes(a2);
  await atRoot(a2);
  assert.equal(submitted.length, 0);
  validated = all.length - 1;
  await a2.refresh();
  await atRoot(a2);
  // RAILGUN makes the proofs after the scan, and does not wait for them.
  for (let i = 0; submitted.length < 2; i++) {
    assert(i < 600, `${submitted.length} proofs of innocence: ${a2.lines.join(' | ')}`);
    await Bun.sleep(100);
  }
  assert.equal(submitted.filter((p) => BigInt(p.railgunTxidIfHasUnshield) !== 0n).length, 1);
  onlyHashes(a2);
  log('the node validated them: the new device made both proofs of innocence, from its hashes and the service\'s rows');

  // The same data as with the whole history; wrong hashes and no service end with it too.
  wrongTxids.add('aw');
  downFor.add('ad');
  const [full, bad, down, b2] = await Promise.all([open('af', 'full', alice), open('aw', 'lite', alice), open('ad', 'lite', alice), open('b2', 'lite', bob)]);
  assert(seen.get('af')!.lite === 0);
  const want = await full.proofs();
  assert.equal(want.length, 2);
  for (const { data } of want) assert(typeof data !== 'string', String(data));
  assert(bad.lines.some((l) => l.includes('transactions failed') && l.includes('Invalid merkle root')), `the node took wrong hashes: ${bad.lines.join(' | ')}`);
  for (const w of [a2, bad, down]) {
    assert.deepEqual(await w.proofs(), want, w.name);
    await atRoot(w);
  }
  onlyHashes(b2);
  // The payee has the payment's transaction, and not the unshield's.
  const paid = await b2.proofs();
  assert.equal(paid.length, 1);
  assert.deepEqual(paid, want.filter(({ id }) => id === paid[0]!.id));
  log(`the same proof data as from the whole history, also after wrong hashes and with no service (${asked} roots asked)`);
};

const syncOnly = async () => {
  await Promise.all([options.skip !== 'lite' && startService(), pages()]);
  for (const kind of ['lite', 'full'] as const) {
    if (options.skip === kind) continue;
    const w = await open(kind, kind, newPhrase());
    const s = seen.get(kind)!;
    log(`${kind}: ${(bytesOf(s) / 2 ** 20).toFixed(1)} MiB of files, ${s.rpc} RPC requests, logs from ${Math.min(...s.logsFrom)}, ${((await w.storage()) / 2 ** 20).toFixed(0)} MiB stored, TXID tree ${JSON.stringify(await w.txids())}`);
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
  await (only ? syncOnly() : options.poi ? poiCheck() : spendCheck());
  log('ok');
} finally {
  await end();
}
process.exit(0);
