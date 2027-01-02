// `bun test` in packages/sdk: NFTs added by hand or found in the receipts of the sites' transactions, read on the chain and through a metadata fetch, sent, on a local anvil chain.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { AbiCoder, Interface, JsonRpcProvider, Transaction, Wallet, encodeBase64, id, parseEther, toUtf8Bytes, zeroPadValue } from 'ethers';

import {
  BUILT_IN_NETWORKS,
  createAccounts,
  createNfts,
  createSend,
  createSiteRequests,
  createSites,
  nftMoves,
  openWalletDb,
  resolveUri,
  type NetworkInfo,
  type NetworksState,
  type OpenSql,
  type SendService,
  type Sql,
  type Store,
  type TokensState,
  type HeldNetworks,
} from '../src';
import { getMeta } from '../src/db';
import { NFT1155_CODE, NFT721_CODE } from './nft-contracts';

const ANVIL = Bun.which('anvil');
const PORT = 23_545 + Math.floor(Math.random() * 1000);
const RPC = `http://127.0.0.1:${PORT}`;
let anvil: ReturnType<typeof Bun.spawn> | null = null;
let chain: JsonRpcProvider;

beforeAll(async () => {
  if (!ANVIL) return;
  anvil = Bun.spawn([ANVIL, '--port', String(PORT), '--silent'], { stdout: 'ignore', stderr: 'ignore' });
  chain = new JsonRpcProvider(RPC, 31337, { staticNetwork: true, cacheTimeout: -1 });
  for (let i = 0; ; i++) {
    try {
      await chain.getBlockNumber();
      break;
    } catch (e) {
      if (i > 100) throw e;
      await Bun.sleep(100);
    }
  }
});
afterAll(() => {
  chain?.destroy();
  anvil?.kill();
});

const memorySql = (): OpenSql => {
  const files = new Map<string, Database>();
  return async (name, key) => {
    if (!files.has(`${name}:${key}`)) files.set(`${name}:${key}`, new Database(':memory:'));
    const db = files.get(`${name}:${key}`)!;
    const sql: Sql = {
      exec: async (s) => void db.exec(s),
      run: async (s, p = []) => void db.query(s).run(...(p as never[])),
      all: async (s, p = []) => db.query(s).all(...(p as never[])) as never,
      close: async () => {},
    };
    return sql;
  };
};
/** `hold`: what the network list has too. */
const store = <S>(state: S): Store<S> & { hold(): () => void } => ({ getState: () => state, subscribe: () => () => {}, hold: () => () => {} });
const until = async (check: () => boolean) => {
  for (let i = 0; i < 1000 && !check(); i++) await Bun.sleep(10);
  expect(check()).toBe(true);
};

const LOCAL: NetworkInfo = { ...BUILT_IN_NETWORKS[0]!, key: 'custom-31337', chainId: 31337, name: 'Local', shortName: 'Local', rpcUrls: [RPC], builtIn: false, isTestnet: false };
const networks = store<NetworksState>({ phase: 'ready', networks: [LOCAL], active: LOCAL, showTestnets: true, error: null });
const tokens = store<TokensState>({ phase: 'ready', tokens: [], error: null });
/** With no send of its own. */
const noSends = { ...store<ReturnType<SendService['getState']>>({ phase: 'ready', transactions: [], error: null }), takeLogs: () => null };
const NFT = new Interface([
  'function mint(address to, uint256 id, string u)',
  'function mint(address to, uint256 id, uint256 v)',
  'function mintBatch(address to, uint256[] ids, uint256[] vs)',
  'function safeTransferFrom(address from, address to, uint256 id)',
]);
const GATEWAY = 'https://gw.test/ipfs/';
const json = (o: unknown) => `data:application/json;base64,${encodeBase64(toUtf8Bytes(JSON.stringify(o)))}`;

/** A metadata server through `fetchBytes`: the URLs asked for, and the pages. `down`: all, or the URLs that fail; `gate`: each answer waits for it. */
const server = (pages: Record<string, unknown>) => {
  const asked: string[] = [];
  let down: boolean | ((url: string) => boolean) = false;
  let gate: Promise<void> | null = null;
  return {
    asked,
    setDown: (d: boolean | ((url: string) => boolean)) => void (down = d),
    setGate: (g: Promise<void> | null) => void (gate = g),
    transport: {
      fetchBytes: async (url: string, maxBytes: number) => {
        asked.push(url);
        if (gate) await gate;
        if (typeof down === 'function' ? down(url) : down) throw new Error('Request timed out.');
        expect(maxBytes).toBe(100_000);
        if (!(url in pages)) return { status: 404, type: 'text/plain', bytes: toUtf8Bytes('not found') };
        return { status: 200, type: 'application/json', bytes: toUtf8Bytes(JSON.stringify(pages[url])) };
      },
    },
  };
};

const setup = async () => {
  const deployer = new Wallet('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80', chain);
  const deploy = async (code: string, arg: string) => (await (await deployer.sendTransaction({ data: code + AbiCoder.defaultAbiCoder().encode(['string'], [arg]).slice(2) })).wait())!.contractAddress!.toLowerCase();
  const words = Wallet.createRandom().mnemonic!.phrase;
  const db = await openWalletDb(memorySql(), words);
  const accounts = createAccounts();
  await accounts.open(db, words);
  const sites = createSites();
  await sites.open(db, words);
  const me = accounts.signer(0).address;
  await chain.send('anvil_setBalance', [me, `0x${parseEther('10').toString(16)}`]);
  const tx = async (to: string, data: string) => void (await (await deployer.sendTransaction({ to, data })).wait());
  const mint721 = (c: string, id: bigint, uri: string, to = me) => tx(c, NFT.encodeFunctionData('mint(address,uint256,string)', [to, id, uri]));
  const mint1155 = (c: string, id: bigint, v: bigint) => tx(c, NFT.encodeFunctionData('mint(address,uint256,uint256)', [me, id, v]));
  /** A connected site, whose address can pay fees. */
  const connect = async (url: string) => {
    const { address } = await sites.connect(url, { verification: 'BROWSER' });
    await chain.send('anvil_setBalance', [address, `0x${parseEther('1').toString(16)}`]);
    return address;
  };
  /** A transaction that the wallet sends for a site, as `site-requests.ts` does, confirmed. */
  const siteTx = async (send: SendService, address: string, to: string, data: string, n = LOCAL) => {
    const signer = sites.signerAt(address).connect(chain);
    const signed = await signer.signTransaction(await signer.populateTransaction({ to, data }));
    const { hash } = await send.submit(n, signed, { chainId: n.chainId, kind: 'site', to, token: null, symbol: 'ETH', decimals: 18, amount: '0' }, address, 'site');
    await chain.waitForTransaction(hash);
    await until(() => send.getState().transactions.some((t) => t.hash === hash && t.status === 'confirmed'));
    return send.getState().transactions.find((t) => t.hash === hash)!.id;
  };
  const sender = async (nets = networks, watchMs?: number, waitMs?: number) => {
    const send = createSend({ networks: nets, accounts, sites, tokens, pollMs: 20, watchMs, waitMs });
    await send.open(db, words);
    return send;
  };
  return { deployer, deploy, words, db, accounts, sites, me, tx, mint721, mint1155, connect, siteTx, sender };
};

const it = ANVIL ? test : test.skip;

it('nfts: added by hand (ERC-721, ERC-1155) with their metadata, on an account and on a site; add and hide', async () => {
  const w = await setup();
  const apes = await w.deploy(NFT721_CODE, 'Test Apes');
  const items = await w.deploy(NFT1155_CODE, 'https://meta.test/{id}.json');
  const site = await w.connect('https://mint.example');
  await w.mint721(apes, 1n, json({ name: 'Ape \u200b#1', image: 'ipfs://QmImg/1.png' }));
  await w.mint721(apes, 2n, 'ipfs://QmMeta/2', site);
  await w.mint721(apes, 3n, json({ name: 'Ape #3' }), w.deployer.address);
  await w.mint1155(items, 5n, 3n);
  await w.tx(items, NFT.encodeFunctionData('mintBatch', [w.me, [6n, 7n], [1n, 2n]]));
  const hex = (n: number) => n.toString(16).padStart(64, '0');
  const meta = server({
    [`${GATEWAY}QmMeta/2`]: { name: 'Ape #2', image_data: '<svg xmlns="http://www.w3.org/2000/svg"/>' },
    [`https://meta.test/${hex(5)}.json`]: { name: 'Sword', image: 'https://img.test/sword.png' },
    [`https://meta.test/${hex(6)}.json`]: { name: 'Shield', image: 'http://img.test/shield.png' },
    [`https://meta.test/${hex(7)}.json`]: { name: 'Bow', image_url: 'ar://bow' },
  });

  const nfts = createNfts({ networks, accounts: w.accounts, sites: w.sites, send: noSends, transport: meta.transport, ipfsGateway: GATEWAY });
  await nfts.open(w.db, w.words);
  for (const [c, t] of [[apes, 1], [apes, 2], [items, 5], [items, 6], [items, 7]] as const) await nfts.add(31337, c, String(t));
  const list = () => nfts.getState().nfts.map((x) => [x.contract === apes ? 'apes' : 'items', x.tokenId, x.standard, x.balance, x.name, x.collection, x.image, x.metadata]);
  expect(list()).toEqual([
    ['apes', '1', 'erc721', '1', 'Ape #1', 'Test Apes', `${GATEWAY}QmImg/1.png`, true],
    ['apes', '2', 'erc721', '1', 'Ape #2', 'Test Apes', `data:image/svg+xml;base64,${encodeBase64(toUtf8Bytes('<svg xmlns="http://www.w3.org/2000/svg"/>'))}`, true],
    ['items', '5', 'erc1155', '3', 'Sword', null, 'https://img.test/sword.png', true],
    // An http image is not read; an ar:// one goes through arweave.net.
    ['items', '6', 'erc1155', '1', 'Shield', null, null, true],
    ['items', '7', 'erc1155', '2', 'Bow', null, 'https://arweave.net/bow', true],
  ]);
  expect(nfts.getState().nfts.map((x) => x.owner)).toEqual([w.me, site, w.me, w.me, w.me].map((a) => a.toLowerCase()));
  // Only the metadata at an URL went through the transport; no image (a UI asks `nftImages`).
  expect(meta.asked.sort()).toEqual([`${GATEWAY}QmMeta/2`, ...[5, 6, 7].map((n) => `https://meta.test/${hex(n)}.json`)].sort());

  await expect(nfts.add(31337, apes, '3')).rejects.toThrow("None of the wallet's addresses holds that NFT.");
  await expect(nfts.add(31337, w.deployer.address, '1')).rejects.toThrow('is not an ERC-721 or ERC-1155 contract on Local');
  await expect(nfts.add(31337, apes, '1.5')).rejects.toThrow('whole number');

  // Hidden: off the list, also after a lock; an add brings it back, at the end.
  const names = () => list().map((x) => `${x[0]} ${x[1]}`);
  await nfts.hide(31337, apes, '1');
  expect(names()).toEqual(['apes 2', 'items 5', 'items 6', 'items 7']);
  await nfts.close();
  await nfts.open(w.db, w.words);
  await nfts.refresh();
  expect(names()).toEqual(['apes 2', 'items 5', 'items 6', 'items 7']);
  await nfts.add(31337, apes, '1');
  expect(names()).toEqual(['apes 2', 'items 5', 'items 6', 'items 7', 'apes 1']);
  await nfts.close();
}, 30_000);

it("nfts: found in the receipts of the sites' transactions: at once, and the ones from before at the next unlock; not an ad, one sent on, or a hidden one", async () => {
  const w = await setup();
  const site = await w.connect('https://mint.example');
  const apes = await w.deploy(NFT721_CODE, 'Site Apes');
  const ad = await w.deploy(NFT721_CODE, 'Visit claim-apes.com');
  const items = await w.deploy(NFT1155_CODE, json({ name: 'Ticket' }));
  const mint = (id: bigint, uri: string, to = site) => NFT.encodeFunctionData('mint(address,uint256,string)', [to, id, uri]);
  const send = await w.sender();
  // From before the list knew of receipts: two mints, one of them sent on, and an ad.
  await w.siteTx(send, site, apes, mint(1n, json({ name: 'Ape #1' })));
  await w.siteTx(send, site, apes, mint(2n, json({ name: 'Ape #2' })));
  await w.siteTx(send, site, apes, NFT.encodeFunctionData('safeTransferFrom(address,address,uint256)', [site, w.deployer.address, 2n]));
  await w.siteTx(send, site, ad, mint(1n, json({ name: 'Free' })));
  // The next unlock: the receipts are read from the network.
  await send.close();
  await send.open(w.db, w.words);
  const meta = server({});
  const nfts = createNfts({ networks, accounts: w.accounts, sites: w.sites, send, transport: meta.transport });
  await nfts.open(w.db, w.words);
  const read = async () => (JSON.parse((await getMeta(w.db, 'nfts.read')) ?? '[]') as string[]).length;
  const list = () => nfts.getState().nfts.map((x) => [x.contract === apes ? 'apes' : x.contract === items ? 'items' : x.contract, x.tokenId, x.owner, x.balance, x.name]);
  for (let i = 0; i < 500 && (await read()) < 4; i++) await Bun.sleep(10);
  expect(await read()).toBe(4);
  expect(list()).toEqual([['apes', '1', site, '1', 'Ape #1']]);

  // While the wallet is open: a mint to the site's address, one to an account, and an ERC-1155 batch.
  await w.siteTx(send, site, apes, mint(3n, json({ name: 'Ape #3' })));
  await w.siteTx(send, site, apes, mint(4n, json({ name: 'Ape #4' }), w.me));
  await w.siteTx(send, site, items, NFT.encodeFunctionData('mintBatch', [site, [6n, 7n], [1n, 2n]]));
  await until(() => nfts.getState().nfts.length === 5);
  expect(list()).toEqual([
    ['apes', '1', site, '1', 'Ape #1'],
    ['apes', '3', site, '1', 'Ape #3'],
    ['apes', '4', w.me.toLowerCase(), '1', 'Ape #4'],
    ['items', '6', site, '1', 'Ticket'],
    ['items', '7', site, '2', 'Ticket'],
  ]);
  // The site moves one away: it leaves the list, with no refresh of the rest.
  await w.siteTx(send, site, apes, NFT.encodeFunctionData('safeTransferFrom(address,address,uint256)', [site, w.deployer.address, 3n]));
  await until(() => !list().some((x) => x[1] === '3'));
  // A hidden one that comes again stays hidden; a receipt that was read is not read again.
  await nfts.hide(31337, apes, '1');
  await w.siteTx(send, site, apes, NFT.encodeFunctionData('safeTransferFrom(address,address,uint256)', [site, site, 1n]));
  for (let i = 0; i < 500 && (await read()) < 9; i++) await Bun.sleep(10);
  expect(await read()).toBe(9);
  await nfts.close();
  await nfts.open(w.db, w.words);
  await nfts.refresh();
  expect(list().map((x) => `${x[0]} ${x[1]}`)).toEqual(['apes 4', 'items 6', 'items 7']);
  await nfts.close();
  await send.close();
}, 30_000);

it('nfts: a receipt or a metadata that does not come is asked again; before the addresses are open nothing leaves the list', async () => {
  const w = await setup();
  const site = await w.connect('https://mint.example');
  const apes = await w.deploy(NFT721_CODE, 'Slow Apes');
  let list = [LOCAL];
  const nets: HeldNetworks = { getState: () => ({ phase: 'ready', networks: list, active: LOCAL, showTestnets: true, error: null }), subscribe: () => () => {}, hold: () => () => {} };
  const send = await w.sender(nets);
  await w.siteTx(send, site, apes, NFT.encodeFunctionData('mint(address,uint256,string)', [site, 1n, 'https://meta.test/1']));
  await send.close();
  await send.open(w.db, w.words);
  const meta = server({ 'https://meta.test/1': { name: 'Slow #1' } });
  meta.setDown(true);
  // The network does not answer: the receipt stays to be read.
  list = [{ ...LOCAL, rpcUrls: ['http://127.0.0.1:1'] }];
  const nfts = createNfts({ networks: nets, accounts: w.accounts, sites: w.sites, send, transport: meta.transport });
  await nfts.open(w.db, w.words);
  await nfts.refresh();
  expect([nfts.getState().nfts, await getMeta(w.db, 'nfts.read')]).toEqual([[], null]);
  // It answers, the metadata's server does not: the NFT shows with no name.
  list = [LOCAL];
  await nfts.refresh();
  expect(nfts.getState().nfts.map((x) => [x.tokenId, x.name, x.metadata, x.collection])).toEqual([['1', null, false, 'Slow Apes']]);
  meta.setDown(false);
  await nfts.refresh();
  expect(nfts.getState().nfts.map((x) => [x.name, x.metadata])).toEqual([['Slow #1', true]]);

  // The sites are not open (an error of their table): a refresh reads nothing, and an add says so.
  await w.sites.close();
  await nfts.refresh();
  expect(nfts.getState().nfts.length).toBe(1);
  await expect(nfts.add(31337, apes, '1')).rejects.toThrow('not open yet');
  await nfts.close();
  await send.close();
}, 30_000);

it("nfts: no request names two of the wallet's addresses, and a refresh of an ERC-1155 asks only about its holder", async () => {
  const w = await setup();
  const items = await w.deploy(NFT1155_CODE, json({ name: 'Item' }));
  const site = await w.connect('https://one.example');
  const other = await w.connect('https://two.example');
  await w.tx(items, NFT.encodeFunctionData('mint(address,uint256,uint256)', [site, 5n, 2n]));
  /** Each HTTP request to the RPC, as it came. */
  const seen: string[] = [];
  const proxy = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const body = await req.text();
      seen.push(body.toLowerCase());
      return new Response(await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).text(), { headers: { 'content-type': 'application/json' } });
    },
  });
  try {
    const nets = store<NetworksState>({ phase: 'ready', networks: [{ ...LOCAL, rpcUrls: [`http://127.0.0.1:${proxy.port}`] }], active: LOCAL, showTestnets: true, error: null });
    const nfts = createNfts({ networks: nets, accounts: w.accounts, sites: w.sites, send: noSends, transport: server({}).transport });
    await nfts.open(w.db, w.words);
    const mine = [w.me, site, other].map((a) => a.toLowerCase().slice(2));
    const named = (body: string) => mine.filter((a) => body.includes(a));
    expect((await nfts.add(31337, items, '5')).map((x) => [x.owner, x.balance])).toEqual([[site, '2']]);
    expect(seen.filter((b) => named(b).length > 1)).toEqual([]);
    expect(new Set(seen.flatMap(named)).size).toBe(3);
    seen.length = 0;
    await nfts.refresh();
    expect([...new Set(seen.flatMap(named))]).toEqual([site.slice(2)]);
    await nfts.close();
  } finally {
    await proxy.stop(true);
  }
}, 30_000);

it("nfts: a send from a site's address: also after a disconnect, in turn with the site's own transaction; a fee that the address cannot pay", async () => {
  const w = await setup();
  const site = await w.connect('https://sell.example');
  const apes = await w.deploy(NFT721_CODE, 'Site Apes');
  await w.mint721(apes, 1n, json({ name: 'Ape #1' }), site);
  await w.mint721(apes, 2n, json({ name: 'Ape #2' }), site);
  const send = await w.sender();
  const requests = createSiteRequests({ sites: w.sites, networks, send });
  await requests.open(w.db, w.words);
  const nfts = createNfts({ networks, accounts: w.accounts, sites: w.sites, send, transport: server({}).transport });
  await nfts.open(w.db, w.words);
  await nfts.add(31337, apes, '1');
  await nfts.add(31337, apes, '2');
  const to = Wallet.createRandom().address;
  const draft = { network: LOCAL.key, from: site, to, contract: apes, tokenId: '1' };
  await expect(nfts.preview({ ...draft, from: Wallet.createRandom().address })).rejects.toThrow('no key for that address');
  await expect(nfts.preview({ ...draft, from: 0 })).rejects.toThrow('That address does not hold that NFT.');

  // At the same time as a transaction that the site asked for: each takes its own nonce.
  const p = await nfts.preview(draft);
  expect([p.from, p.fromAddress, p.kind]).toEqual(['site', site, 'nft']);
  const asked = requests.request('https://sell.example', { method: 'eth_sendTransaction', params: [{ from: site, to, value: '0x1' }] });
  await until(() => requests.getState().requests.length === 1);
  const id = requests.getState().requests[0]!.id;
  const [hash] = await Promise.all([send.send(p), requests.approve(id)]);
  const other = (await asked) as string;
  await until(() => [hash, other].every((h) => send.getState().transactions.some((t) => t.hash === h && t.status === 'confirmed')));
  expect(new Set(await Promise.all([hash, other].map(async (h) => (await chain.getTransaction(h))!.nonce)))).toEqual(new Set([0, 1]));
  expect(send.getState().transactions.find((t) => t.hash === hash)).toMatchObject({ kind: 'nft', account: site, to, tokenId: '1' });
  await until(() => nfts.getState().nfts.map((x) => x.tokenId).join() === '2');

  // The address is the user's after a disconnect too.
  await w.sites.disconnect('sell.example');
  const q = await nfts.preview({ ...draft, tokenId: '2' });
  await chain.send('anvil_setBalance', [site, '0x1']);
  await expect(nfts.preview({ ...draft, tokenId: '2' })).rejects.toThrow(/^There is not enough ETH to pay the network fee: this address needs about 0\.\d+ ETH more\.$/);
  await chain.send('anvil_setBalance', [site, `0x${parseEther('1').toString(16)}`]);
  await send.send(q);
  await until(() => nfts.getState().nfts.length === 0);

  // A send that waits for its turn when a lock comes does not go out, also after the next unlock; nor does a preview from before.
  let go = () => {};
  const before = send.nonces.turn(31337, site, () => new Promise<void>((r) => (go = r)));
  const waiting = send.send(q).then(() => 'sent', (e: Error) => e.message);
  await send.close();
  await send.open(w.db, w.words);
  go();
  await before;
  expect(await waiting).toBe('The wallet was locked. Nothing was sent.');
  await send.close();
  await expect(send.send(q)).rejects.toThrow('Unlock the wallet first.');
  await nfts.close();
}, 30_000);

/** An RPC in front of anvil's that changes a call before it goes on (`call`), or its answer (`answer`). */
const rpcWith = (change: { call?: (c: { method: string; params: unknown[] }) => void; answer?: (c: { method: string; params: unknown[] }, a: { result?: unknown; error?: unknown }) => void }) => {
  type Call = { id: number; method: string; params: unknown[] };
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const body = (await req.json()) as Call | Call[];
      const calls = [body].flat();
      for (const c of calls) change.call?.(c);
      const answers = (await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()) as { id: number; result?: unknown } | { id: number; result?: unknown }[];
      for (const a of [answers].flat()) change.answer?.(calls.find((c) => c.id === a.id)!, a);
      return Response.json(answers);
    },
  });
  const nets = store<NetworksState>({ ...networks.getState(), networks: [{ ...LOCAL, rpcUrls: [`http://127.0.0.1:${server.port}`] }] });
  return { nets, stop: () => server.stop(true) };
};
const WAITS = 'Your last transaction from this account is still waiting. Try again when it’s confirmed.';
const IN_USE = 'Another transaction of this address still uses the nonce 0 or a later one. Nothing was sent.';
/** A site that holds one NFT, on a chain that mines nothing by itself until `end`. */
const pending = async (nets = networks, watchMs?: number) => {
  const w = await setup();
  const url = 'https://sell.example';
  const site = await w.connect(url);
  const apes = await w.deploy(NFT721_CODE, 'Site Apes');
  await w.mint721(apes, 1n, json({ name: 'Ape #1' }), site);
  const send = await w.sender(nets, watchMs, 200);
  const nfts = createNfts({ networks: nets, accounts: w.accounts, sites: w.sites, send, transport: server({}).transport });
  await nfts.open(w.db, w.words);
  await nfts.add(31337, apes, '1');
  const requests = createSiteRequests({ sites: w.sites, networks: nets, send });
  await requests.open(w.db, w.words);
  const draft = { network: LOCAL.key, from: site, to: Wallet.createRandom().address, contract: apes, tokenId: '1' };
  /** The site asks for a payment, with a high fee, and the user approves it. Gives the error of the approval, and the hash. */
  const pay = async (nonce?: string, fee = '0x174876e800') => {
    const asked = requests
      .request(url, { method: 'eth_sendTransaction', params: [{ from: site, to: draft.to, value: '0x1', gas: '0x5208', maxFeePerGas: fee, maxPriorityFeePerGas: `0x${(BigInt(fee) / 10n).toString(16)}`, ...(nonce ? { nonce } : {}) }] })
      .then((h) => h as string, () => null);
    await until(() => requests.getState().requests.length === 1);
    const error = await requests.approve(requests.getState().requests[0]!.id);
    return { error: error?.message ?? null, hash: await asked };
  };
  await chain.send('evm_setAutomine', [false]);
  return {
    ...w,
    site,
    send,
    nfts,
    draft,
    pay,
    nonceOf: async (hash: string) => (await chain.getTransaction(hash))?.nonce,
    mined: async (hash: string) => !!(await chain.getTransactionReceipt(hash)),
    end: async () => {
      await chain.send('anvil_dropAllTransactions', []);
      await chain.send('evm_setAutomine', [true]);
      await nfts.close();
      requests.close();
      await send.close();
    },
  };
};

it("nfts: a site's transaction with a nonce of its own does not replace the user's send, also after a restart", async () => {
  const late = rpcWith({
    answer: (c, a) => {
      if (c.method === 'eth_getTransactionByHash') a.result = null;
    },
  });
  const w = await pending();
  try {
    const hash = await w.send.send(await w.nfts.preview(w.draft));
    expect(await w.nonceOf(hash)).toBe(0);
    expect((await w.pay('0x0')).error).toBe(IN_USE);
    // Its own one, it can replace.
    const first = await w.pay('0x1');
    expect(await w.nonceOf(first.hash!)).toBe(1);
    // A restart: a new send service knows the nonces from the history. The next one waits for both.
    let again = await w.sender(networks, undefined, 150);
    expect([await again.nonces.holdsBack(31337, w.site, 0), await again.nonces.holdsBack(31337, w.site, 1)]).toEqual([true, false]);
    await expect(again.nonces.next(31337, w.site)).rejects.toThrow(WAITS);
    await again.close();
    // Behind an RPC that finds neither of them: no nonce, not one of theirs.
    again = await w.sender(late.nets, undefined, 150);
    expect([await again.nonces.holdsBack(31337, w.site, 0), await again.nonces.holdsBack(31337, w.site, 1)]).toEqual([true, false]);
    await expect(again.nonces.next(31337, w.site)).rejects.toThrow(WAITS);
    await again.close();
    await chain.send('evm_mine', []);
    expect(await w.mined(hash)).toBe(true);
    await until(() => w.send.getState().transactions.every((t) => t.status === 'confirmed'));
    expect(await w.send.nonces.next(31337, w.site)).toBe(2);
  } finally {
    await w.end();
    await late.stop();
  }
}, 30_000);

it('nfts: a send that the network took without an answer keeps its nonce; one that it did not take goes out again', async () => {
  // The answer to a broadcast is lost, and the pending count is late.
  // `known`: the RPC finds it by its hash. `late`: not at first. `lost`: the broadcast itself did not arrive.
  // `restart`: lost, and the wallet starts again. `down`: lost, and the RPC does not say for a while whether it has it.
  for (const how of ['known', 'late', 'lost', 'restart', 'down']) {
    let first = true;
    let raw = '';
    let late = how === 'late';
    let down = how === 'down';
    const isLost = how !== 'known' && how !== 'late';
    const rpc = rpcWith({
      call: (c) => {
        if (c.method !== 'eth_sendRawTransaction' || !first) return;
        raw = c.params[0] as string;
        if (isLost) c.params[0] = '0x00';
      },
      answer: (c, a) => {
        if (c.method === 'eth_getTransactionCount') a.result = '0x0';
        if (c.method === 'eth_getTransactionByHash' && late) a.result = null;
        if (c.method === 'eth_getTransactionByHash' && down) {
          delete a.result;
          a.error = { code: -32005, message: 'rate limit' };
        }
        if (c.method !== 'eth_sendRawTransaction' || !first) return;
        first = false;
        delete a.error;
        a.result = null;
      },
    });
    // Longer than the two tries below, which wait 200 ms each, and need longer on a busy computer.
    const w = await pending(rpc.nets, how === 'late' ? 60_000 : 2_000);
    try {
      const preview = await w.nfts.preview(w.draft);
      await expect(w.send.send(preview)).rejects.toThrow('The network did not answer.');
      const sent = Transaction.from(raw);
      expect(sent.nonce).toBe(0);
      if (how !== 'known') {
        // Nobody can say yet: neither the site nor the user sends another one.
        expect((await w.pay()).error).toBe(WAITS);
        await expect(w.send.send(preview)).rejects.toThrow(WAITS);
      }
      late = false;
      if (how === 'restart') {
        await w.send.close();
        await w.send.open(w.db, w.words);
        expect((await w.pay()).error).toBe(WAITS);
      }
      if (down) {
        // Nobody knows more, also after a while.
        await Bun.sleep(2_200);
        expect([w.send.getState().transactions[0]?.status, await w.nonceOf(sent.hash!)]).toEqual(['pending', undefined]);
        down = false;
        expect((await w.pay()).error).toBe(WAITS);
      }
      // The RPC says that it does not know it: the wallet gave it the same one again.
      for (let i = 0; i < 500 && (await w.nonceOf(sent.hash!)) === undefined; i++) await Bun.sleep(10);
      // The next one waits for its block.
      await chain.send('evm_mine', []);
      await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
      const { hash } = await w.pay();
      expect(await w.nonceOf(hash!)).toBe(1);
      await chain.send('evm_mine', []);
      expect([await w.mined(sent.hash!), await w.mined(hash!)]).toEqual([true, true]);
    } finally {
      await w.end();
      await rpc.stop();
    }
  }
}, 30_000);

it('nfts: a send that the network drops waits and goes out again, also long after; a site does not replace it', async () => {
  const w = await pending(networks, 300);
  try {
    const row = () => w.send.getState().transactions.find((t) => t.kind !== 'site');
    const hash = await w.send.send(await w.nfts.preview(w.draft));
    // The second time past the window in which the wallet looks often.
    for (const after of [0, 500]) {
      await Bun.sleep(after);
      await chain.send('anvil_dropTransaction', [hash]);
      expect(await w.nonceOf(hash)).toBeUndefined();
      expect((await w.pay('0x0')).error).toBe(IN_USE);
      expect((await w.pay()).error).toBe(WAITS);
      for (let i = 0; i < 300 && (await w.nonceOf(hash)) === undefined; i++) await Bun.sleep(10);
      expect([await w.nonceOf(hash), row()?.status]).toEqual([0, 'pending']);
    }
    await chain.send('evm_mine', []);
    const next = await w.pay();
    expect(await w.nonceOf(next.hash!)).toBe(1);
    await chain.send('evm_mine', []);
    expect([await w.mined(hash), await w.mined(next.hash!)]).toEqual([true, true]);
  } finally {
    await w.end();
  }
}, 30_000);

it('nfts: when the network loses a transaction and the one that replaced it, only the newer one goes out again', async () => {
  const w = await pending(networks, 300);
  try {
    const first = await w.pay('0x0');
    const second = await w.pay('0x0', '0x2e90edd000');
    await chain.send('anvil_dropAllTransactions', []);
    for (let i = 0; i < 300 && (await w.nonceOf(second.hash!)) === undefined; i++) await Bun.sleep(10);
    await Bun.sleep(300);
    expect([await w.nonceOf(first.hash!), await w.nonceOf(second.hash!)]).toEqual([undefined, 0]);
    await chain.send('evm_mine', []);
    await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
    // One nonce, one row: it shows the one that is in the block.
    expect(w.send.getState().transactions.map((t) => [t.hash, t.others])).toEqual([[second.hash!, [first.hash!]]]);
  } finally {
    await w.end();
  }
}, 30_000);

it('nfts: one wrong answer of the RPC neither fails a send nor lets a site replace it', async () => {
  let lie: 'hash' | 'count' | null = null;
  let lies = 0;
  const rpc = rpcWith({
    answer: (c, a) => {
      // It does not know the transaction. One time.
      if (lie === 'hash' && c.method === 'eth_getTransactionByHash') {
        a.result = null;
        lie = null;
        lies++;
      }
      // It counts one that waits as one in a block.
      if (lie === 'count' && c.method === 'eth_getTransactionCount' && c.params[1] === 'latest') a.result = '0x1';
    },
  });
  const w = await pending(rpc.nets, 300);
  const seen = new Set<string>();
  const off = w.send.subscribe(() => w.send.getState().transactions.forEach((t) => seen.add(t.status)));
  try {
    const hash = await w.send.send(await w.nfts.preview(w.draft));
    lie = 'hash';
    await until(() => lies === 1);
    await Bun.sleep(200);
    lie = 'count';
    expect((await w.pay('0x0', '0x2e90edd000')).error).toBe('The nonce 0 is used already. Nothing was sent.');
    await Bun.sleep(200);
    lie = null;
    expect((await w.pay('0x0', '0x2e90edd000')).error).toBe(IN_USE);
    expect([...seen]).toEqual(['pending']);
    await chain.send('evm_mine', []);
    expect(await w.mined(hash)).toBe(true);
  } finally {
    off();
    await w.end();
    await rpc.stop();
  }
}, 30_000);

it('nfts: a batch and its replacement on two nodes: the next send waits until one of them is in a block', async () => {
  const kept = new Map<string, unknown>();
  // The second node keeps the batch.
  const rpc = rpcWith({
    answer: (c, a) => {
      if (c.method !== 'eth_getTransactionByHash') return;
      a.result ??= kept.get(c.params[0] as string) ?? null;
    },
  });
  const w = await pending(rpc.nets);
  try {
    const preview = await w.nfts.preview(w.draft);
    const signer = w.sites.signerAt(w.site).connect(chain);
    const signed = await signer.signTransaction(await signer.populateTransaction({ to: w.draft.to, value: 1n, nonce: 0 }));
    await w.send.submit(LOCAL, signed, { chainId: 31337, kind: 'site', to: w.site, token: null, symbol: 'ETH', decimals: 18, amount: '1', nonces: [0, 1] }, w.site, 'site');
    const batch = Transaction.from(signed).hash!;
    kept.set(batch, await chain.send('eth_getTransactionByHash', [batch]));
    expect(kept.get(batch)).toBeTruthy();
    const instead = await w.pay('0x0', '0x2e90edd000');
    expect(await w.nonceOf(instead.hash!)).toBe(0);
    await expect(w.send.send(preview)).rejects.toThrow(WAITS);
    await chain.send('evm_mine', []);
    await until(() => w.send.getState().transactions.some((t) => t.hash === instead.hash && t.status === 'confirmed'));
    const sent = await w.send.send(preview);
    expect(await w.nonceOf(sent)).toBe(1);
  } finally {
    await w.end();
    await rpc.stop();
  }
}, 30_000);

it('nfts: a site does not replace a send of the user that a reorg took out of its block, also long after; a lost one leaves no gap', async () => {
  const w = await pending();
  const row = () => w.send.getState().transactions.find((t) => t.kind !== 'site');
  const old = async () => {
    await w.send.close();
    await w.db.run('UPDATE transactions SET confirmed_at = ? WHERE confirmed_at IS NOT NULL', [Date.now() - 3_600_000]);
    await w.send.open(w.db, w.words);
  };
  try {
    const hash = await w.send.send(await w.nfts.preview(w.draft));
    const raw = Transaction.from(await chain.getTransaction(hash)).serialized;
    await chain.send('evm_mine', []);
    await until(() => row()?.status === 'confirmed');
    await chain.send('anvil_rollback', [1]);
    // It waits again.
    await chain.send('eth_sendRawTransaction', [raw]).catch(() => null);
    expect(await chain.getTransactionCount(w.site, 'latest')).toBe(0);
    expect((await w.pay('0x0', '0x2e90edd000')).error).toBe(IN_USE);
    await old();
    expect((await w.pay('0x0', '0x2e90edd000')).error).toBe(IN_USE);
    await chain.send('evm_mine', []);
    expect(await w.mined(hash)).toBe(true);
    // In a block again: the site goes on after it.
    const next = await w.pay('0x1');
    expect(await w.nonceOf(next.hash!)).toBe(1);
    await chain.send('evm_mine', []);
    await until(() => w.send.getState().transactions.some((t) => t.hash === next.hash && t.status === 'confirmed'));

    // The reorg loses the site's one: nothing goes past its nonce. Long after too: it goes out again, and the next one waits for it.
    await chain.send('anvil_rollback', [1]);
    await chain.send('anvil_dropAllTransactions', []);
    expect(await chain.getTransactionCount(w.site, 'pending')).toBe(1);
    expect((await w.pay()).error).toBe(WAITS);
    await old();
    for (let i = 0; i < 300 && (await w.nonceOf(next.hash!)) === undefined; i++) await Bun.sleep(10);
    expect((await w.pay()).error).toBe(WAITS);
    await chain.send('evm_mine', []);
    const again = await w.pay();
    expect(again.error).toBeNull();
    expect(await w.nonceOf(again.hash!)).toBe(2);
  } finally {
    await w.end();
  }
}, 30_000);

it('nfts: a batch that a mined transaction replaced does not hold its second nonce', async () => {
  for (const old of [false, true]) {
    const w = await pending(networks, old ? 300 : undefined);
    try {
      // As a batch's row: its own nonce, and its authorization's.
      const signer = w.sites.signerAt(w.site).connect(chain);
      const signed = await signer.signTransaction(await signer.populateTransaction({ to: w.draft.to, value: 1n, nonce: 0 }));
      await w.send.submit(LOCAL, signed, { chainId: 31337, kind: 'site', to: w.site, token: null, symbol: 'ETH', decimals: 18, amount: '1', nonces: [0, 1] }, w.site, 'site');
      const instead = await w.pay('0x0', '0x2e90edd000');
      expect(await w.nonceOf(instead.hash!)).toBe(0);
      await chain.send('evm_mine', []);
      await until(() => w.send.getState().transactions.some((t) => t.hash === instead.hash && t.status === 'confirmed'));
      const preview = await w.nfts.preview(w.draft);
      if (old) {
        // Final, and after a restart: nothing of the batch is left but its hash.
        await chain.send('anvil_mine', ['0x80']);
        await until(() => w.send.getState().transactions[0]?.final === undefined);
        await w.send.close();
        await w.send.open(w.db, w.words);
        expect(w.send.getState().transactions).toMatchObject([{ hash: instead.hash!, nonces: [0], others: [Transaction.from(signed).hash!] }]);
      }
      const sent = await w.send.send(preview);
      expect(await w.nonceOf(sent)).toBe(1);
      await chain.send('evm_mine', []);
      expect(await w.mined(sent)).toBe(true);
    } finally {
      await w.end();
    }
  }
}, 30_000);

it('nfts: a site replaces its own transaction, but not when a send of the user waits behind it, nor one that the user sent again', async () => {
  const w = await pending(networks, 300);
  try {
    const preview = await w.nfts.preview(w.draft);
    const first = await w.pay('0x0');
    const second = await w.pay('0x0', '0x2e90edd000');
    expect(await w.nonceOf(second.hash!)).toBe(0);
    await expect(w.send.send(preview)).rejects.toThrow(WAITS);
    await chain.send('evm_mine', []);
    // What comes next does not wait for the one that was replaced.
    const hash = await w.send.send(preview);
    expect(await w.nonceOf(hash)).toBe(1);
    expect((await w.pay('0x1', '0x5d21dba000')).error).toBe(IN_USE.replace('0', '1'));
    await chain.send('evm_mine', []);
    expect([await w.mined(first.hash!), await w.mined(second.hash!), await w.mined(hash)]).toEqual([false, true, true]);
  } finally {
    await w.end();
  }

  // The site asked for the same transfer; it was dropped, and the user sends it again: one transaction, one row, and it is the user's.
  const v = await pending(networks, 300);
  try {
    const preview = await v.nfts.preview(v.draft);
    const raw = await v.sites.signerAt(v.site).signTransaction({ to: preview.call!.to, data: preview.call!.data, value: 0n, type: 2, chainId: 31337, nonce: 0, gasLimit: preview.gasLimit, maxFeePerGas: preview.maxFeePerGas, maxPriorityFeePerGas: preview.maxPriorityFeePerGas });
    const { hash } = await v.send.submit(LOCAL, raw, { chainId: 31337, kind: 'site', to: v.draft.contract, token: null, symbol: 'ETH', decimals: 18, amount: '0', nonces: [0] }, v.site, 'site');
    const row = () => v.send.getState().transactions.find((t) => t.hash === hash);
    // As a row from before the wallet kept the nonces: with none, it fails when the RPC does not know it.
    await v.send.close();
    await chain.send('anvil_dropTransaction', [hash]);
    await v.db.run("UPDATE transactions SET metadata = '{}'", []);
    await v.send.open(v.db, v.words);
    await until(() => row()?.status === 'failed');
    expect(row()?.nonces).toBeUndefined();
    expect(await v.send.send(preview)).toBe(hash);
    // Also after a lock.
    await v.send.close();
    await v.send.open(v.db, v.words);
    expect(row()).toMatchObject({ kind: 'nft', status: 'pending', nonces: [0] });
    expect((await v.pay('0x0', '0x2e90edd000')).error).toBe(IN_USE);
    await chain.send('evm_mine', []);
    expect(await v.mined(hash)).toBe(true);
  } finally {
    await v.end();
  }
}, 30_000);

it('nfts: a send whose nonce another transaction took fails, also when a lock comes during the write of its end', async () => {
  for (const locked of [false, true]) {
    const w = await pending(networks, 100);
    let release = () => {};
    try {
      const { transaction } = w.db;
      let writing = false;
      const gate = locked ? new Promise<void>((r) => (release = r)) : null;
      w.db.transaction = (go) =>
        transaction((tx) =>
          go({
            ...tx,
            run: async (q, p) => {
              if (q.startsWith('UPDATE transactions SET hash') && p?.[2] === 'failed') {
                writing = true;
                await gate;
              }
              return tx.run(q, p);
            },
          }),
        );
      await w.send.send(await w.nfts.preview(w.draft));
      await chain.send('anvil_dropAllTransactions', []);
      // From another wallet, with more gas price: the wallet's own one cannot come back before the block.
      await w.sites.signerAt(w.site).connect(chain).sendTransaction({ to: w.draft.to, value: 1n, nonce: 0, maxFeePerGas: 2n * 10n ** 11n, maxPriorityFeePerGas: 10n ** 11n, gasLimit: 21_000n });
      await chain.send('evm_mine', []);
      // A reorg can still bring it back: it waits until the other one's block is final. The next one does not wait for that.
      await Bun.sleep(300);
      expect(w.send.getState().transactions[0]?.status).toBe('pending');
      expect(await w.send.nonces.next(31337, w.site)).toBe(1);
      await chain.send('anvil_mine', ['0x80']);
      await until(() => writing);
      if (locked) {
        const closing = w.send.close();
        release();
        await closing;
        await w.send.open(w.db, w.words);
      }
      await until(() => w.send.getState().transactions[0]?.status === 'failed');
      const again = await w.send.send(await w.nfts.preview(w.draft));
      expect(await w.nonceOf(again)).toBe(1);
      await chain.send('evm_mine', []);
      expect(await w.mined(again)).toBe(true);
    } finally {
      release();
      await w.end();
    }
  }
}, 30_000);

it('nfts: a send that the network lost goes out again after a restart; the wallet keeps it until its block is final, and not in its state', async () => {
  let lose = true;
  const rpc = rpcWith({
    call: (c) => {
      if (lose && c.method === 'eth_sendRawTransaction') c.params[0] = '0x00';
    },
    answer: (c, a) => {
      if (!lose || c.method !== 'eth_sendRawTransaction') return;
      delete a.error;
      a.result = null;
    },
  });
  const w = await pending(rpc.nets, 200);
  const kept = async () => (JSON.parse((await w.db.all<{ metadata: string }>('SELECT metadata FROM transactions', []))[0]!.metadata) as { versions?: { signed?: string }[] }).versions?.[0]?.signed;
  try {
    const e = (await w.send.send(await w.nfts.preview(w.draft)).catch((x: unknown) => x)) as { hash: string };
    await Bun.sleep(500);
    expect(w.send.getState().transactions.map((t) => [t.hash, t.status])).toEqual([[e.hash, 'pending']]);
    await w.send.close();
    expect(Transaction.from(await kept()).hash).toBe(e.hash);
    lose = false;
    await w.send.open(w.db, w.words);
    expect(JSON.stringify(w.send.getState())).not.toContain('signed');
    for (let i = 0; i < 300 && (await w.nonceOf(e.hash)) === undefined; i++) await Bun.sleep(10);
    expect(await w.nonceOf(e.hash)).toBe(0);
    await chain.send('evm_mine', []);
    await until(() => w.send.getState().transactions[0]?.status === 'confirmed');
    expect(await kept()).toBeDefined();
    // anvil's final block is 64 behind.
    await chain.send('anvil_mine', ['0x80']);
    await until(() => w.send.getState().transactions[0]?.final === undefined);
    expect(await kept()).toBeUndefined();
  } finally {
    await w.end();
    await rpc.stop();
  }
}, 30_000);

it("nfts: nothing goes out from a site's address while the history is not open", async () => {
  const w = await pending();
  try {
    const preview = await w.nfts.preview(w.draft);
    const hash = await w.send.send(preview);
    for (const broken of [false, true]) {
      let release = () => {};
      const gate = new Promise<void>((r) => (release = r));
      const send = createSend({ networks, accounts: w.accounts, sites: w.sites, tokens, pollMs: 20 });
      const requests = createSiteRequests({ sites: w.sites, networks, send });
      const all: typeof w.db.all = async (q, p) => {
        if (broken) throw new Error('no history');
        await gate;
        return w.db.all(q, p);
      };
      const opening = send.open({ ...w.db, all }, w.words);
      await requests.open(w.db, w.words);
      const asked = requests.request('https://sell.example', { method: 'eth_sendTransaction', params: [{ from: w.site, to: w.draft.to, value: '0x1', nonce: '0x0', gas: '0x5208', maxFeePerGas: '0x174876e800', maxPriorityFeePerGas: '0x2540be400' }] }).catch(() => null);
      await until(() => requests.getState().requests.length === 1);
      expect((await requests.approve(requests.getState().requests[0]!.id))?.message).toBe('The history of the transactions is not open. Nothing was sent.');
      expect(await asked).toBeNull();
      await expect(send.send(preview)).rejects.toThrow('The history of the transactions is not open. Nothing was sent.');
      release();
      await opening;
      requests.close();
      await send.close();
    }
    await chain.send('evm_mine', []);
    expect(await w.mined(hash)).toBe(true);
  } finally {
    await w.end();
  }
}, 30_000);

it('nfts: an RPC that is a block behind does not lose a mint; a contract name that does not decode does not stop the read', async () => {
  let behind: string | null = null;
  /** The RPC says the network's own last block, and a node that is behind answers the calls. */
  let mixed = false;
  let receipts = 0;
  const old = (c: { method: string; params: unknown[] }) => !!behind && c.method === 'eth_call' && c.params[1] !== 'latest' && BigInt(c.params[1] as string) > BigInt(behind);
  const rpc = rpcWith({
    call: (c) => {
      if (c.method === 'eth_getTransactionReceipt') receipts++;
      if (behind && c.method === 'eth_call' && c.params[1] === 'latest') c.params[1] = behind;
    },
    answer: (c, a) => {
      if (behind && !mixed && c.method === 'eth_blockNumber') a.result = behind;
      // `name()`: a text that is no UTF-8.
      if (c.method === 'eth_call' && (c.params[0] as { data: string }).data === '0x06fdde03') a.result = AbiCoder.defaultAbiCoder().encode(['bytes'], ['0xff']);
      if (!old(c)) return;
      delete a.result;
      a.error = { code: -32000, message: 'header not found' };
    },
  });
  const w = await setup();
  const site = await w.connect('https://mint.example');
  const apes = await w.deploy(NFT721_CODE, 'Late Apes');
  const items = await w.deploy(NFT1155_CODE, json({ name: 'Item' }));
  await w.mint1155(items, 5n, 2n);
  const send = await w.sender();
  const nfts = createNfts({ networks: rpc.nets, accounts: w.accounts, sites: w.sites, send, transport: server({}).transport, retryMs: 100 });
  const ids = () => nfts.getState().nfts.map((x) => `${x.contract === apes ? 'ape' : 'item'} ${x.tokenId} ${x.owner === site ? 'site' : 'me'} ${x.balance}`);
  const mint = (id: bigint) => w.siteTx(send, site, apes, NFT.encodeFunctionData('mint(address,uint256,string)', [site, id, json({ name: `Late #${id}` })]));
  try {
    await nfts.open(w.db, w.words);
    await nfts.add(31337, items, '5');
    for (const [i, m] of [false, true].entries()) {
      mixed = m;
      behind = await chain.send('eth_blockNumber', []);
      await mint(BigInt(i + 1));
      await Bun.sleep(150);
      // A refresh meanwhile takes nothing off the list.
      await nfts.refresh();
      expect(ids()).toEqual(['item 5 me 2', 'ape 1 site 1'].slice(0, i + 1));
      behind = null;
      // It comes by itself.
      await until(() => nfts.getState().nfts.length === i + 2);
    }
    expect(nfts.getState().nfts[1]).toMatchObject({ name: 'Late #1', collection: null });
    // An ERC-1155 of the list that comes to another address of the wallet.
    behind = await chain.send('eth_blockNumber', []);
    await w.siteTx(send, site, items, NFT.encodeFunctionData('mint(address,uint256,uint256)', [site, 5n, 3n]));
    await Bun.sleep(150);
    behind = null;
    await until(() => ids().includes('item 5 site 3'));
    expect(ids()).toEqual(['item 5 me 2', 'item 5 site 3', 'ape 1 site 1', 'ape 2 site 1']);
    // An older receipt that comes late does not undo what a newer one brought: it waits until the RPC has both.
    const first = await chain.send('eth_blockNumber', []);
    behind = first;
    mixed = false;
    await w.siteTx(send, site, items, NFT.encodeFunctionData('mint(address,uint256,uint256)', [w.me, 6n, 1n]));
    const older = await chain.send('eth_blockNumber', []);
    await Bun.sleep(20);
    await w.siteTx(send, site, items, NFT.encodeFunctionData('mint(address,uint256,uint256)', [site, 6n, 4n]));
    await until(() => send.getState().transactions.every((t) => t.status === 'confirmed'));
    // A read that started at the first one's receipt ends: it did not know the second.
    await Bun.sleep(100);
    behind = older;
    await Bun.sleep(400);
    expect(ids().filter((x) => x.startsWith('item 6'))).toEqual([]);
    behind = null;
    await until(() => ids().filter((x) => x.startsWith('item 6')).length === 2);

    // A sent one leaves the list by itself, also when the RPC did not have the block at first.
    behind = await chain.send('eth_blockNumber', []);
    mixed = true;
    const sent = await send.send(await nfts.preview({ network: LOCAL.key, from: site, to: w.deployer.address, contract: apes, tokenId: '1' }));
    await until(() => send.getState().transactions.some((t) => t.hash === sent && t.status === 'confirmed'));
    await Bun.sleep(100);
    expect(ids()).toContain('ape 1 site 1');
    behind = null;
    await until(() => !ids().includes('ape 1 site 1'));

    // Each receipt is read to its end one time.
    const asked = receipts;
    await nfts.close();
    await nfts.open(w.db, w.words);
    await nfts.refresh();
    expect(receipts).toBe(asked);
  } finally {
    await nfts.close();
    await send.close();
    await rpc.stop();
  }
}, 30_000);

it('nfts: an ad whose name comes late goes, and stays when the user added it; a refresh before the addresses are open stops nothing', async () => {
  const w = await setup();
  const site = await w.connect('https://mint.example');
  const items = await w.deploy(NFT721_CODE, 'Items');
  const send = await w.sender();
  const meta = server({ 'https://meta.test/1': { name: 'Visit claim-apes.com' }, 'https://meta.test/2': { name: 'Visit claim-apes.com' }, 'https://meta.test/3': { name: 'Item #3' } });
  meta.setDown(true);
  const nfts = createNfts({ networks, accounts: w.accounts, sites: w.sites, send, transport: meta.transport });
  await nfts.open(w.db, w.words);
  const ids = () => nfts.getState().nfts.map((x) => x.tokenId);
  for (const id of [1n, 2n, 3n]) await w.siteTx(send, site, items, NFT.encodeFunctionData('mint(address,uint256,string)', [site, id, `https://meta.test/${id}`]));
  await until(() => nfts.getState().nfts.length === 3);
  await nfts.add(31337, items, '2');
  // Also after a lock.
  await nfts.close();
  meta.setDown(false);
  await nfts.open(w.db, w.words);
  await nfts.refresh();
  expect(ids()).toEqual(['2', '3']);

  // An add while the receipt's own read still waits for the metadata.
  let open = () => {};
  meta.setGate(new Promise((r) => (open = r)));
  meta.setDown(true);
  const before = meta.asked.length;
  await w.siteTx(send, site, items, NFT.encodeFunctionData('mint(address,uint256,string)', [site, 4n, 'https://meta.test/1']));
  await until(() => meta.asked.length > before);
  meta.setGate(null);
  await nfts.add(31337, items, '4');
  open();
  await Bun.sleep(100);
  meta.setDown(false);
  await nfts.refresh();
  expect(ids()).toEqual(['2', '3', '4']);

  await w.sites.close();
  await nfts.refresh();
  await w.sites.open(w.db, w.words);
  const signer = w.sites.signerAt(site).connect(chain);
  await (await signer.sendTransaction({ to: items, data: NFT.encodeFunctionData('safeTransferFrom(address,address,uint256)', [site, w.deployer.address, 3n]) })).wait();
  await nfts.refresh();
  expect(ids()).toEqual(['2', '4']);
  await nfts.close();
  await send.close();
}, 30_000);

it('nfts: send an ERC-721 and part of an ERC-1155; the list follows the confirmed sends; refusals', async () => {
  const w = await setup();
  const apes = await w.deploy(NFT721_CODE, 'Send Apes');
  const items = await w.deploy(NFT1155_CODE, json({ name: 'Item' }));
  await w.mint721(apes, 1n, json({ name: 'Ape #1' }));
  await w.mint1155(items, 5n, 3n);
  const send = await w.sender();
  const nfts = createNfts({ networks, accounts: w.accounts, sites: w.sites, send, transport: server({}).transport });
  await nfts.open(w.db, w.words);
  await nfts.add(31337, apes, '1');
  await nfts.add(31337, items, '5');
  const to = Wallet.createRandom().address;
  const draft = { network: LOCAL.key, from: 0, to, contract: apes, tokenId: '1' };

  // Refusals: to the holder, more than it holds, a contract that cannot take an NFT, one it does not hold.
  await expect(nfts.preview({ ...draft, to: w.me })).rejects.toThrow('That is the address that holds it.');
  await expect(nfts.preview({ ...draft, contract: items, tokenId: '5', amount: '4' })).rejects.toThrow('The address holds 3 of it.');
  await expect(nfts.preview({ ...draft, contract: items, tokenId: '5', amount: '0' })).rejects.toThrow('more than zero');
  await expect(nfts.preview({ ...draft, to: items })).rejects.toThrow('This transfer fails.');
  await expect(nfts.preview({ ...draft, tokenId: '2' })).rejects.toThrow('That address does not hold that NFT.');

  const p = await nfts.preview(draft);
  expect([p.kind, p.token, p.tokenId, p.amount, p.decimals, p.symbol, p.call?.to.toLowerCase(), p.call?.value]).toEqual(['nft', apes, '1', '1', 0, 'Send Apes', apes, '0']);
  const hash = await send.send(p);
  await until(() => send.getState().transactions.some((t) => t.hash === hash && t.status === 'confirmed'));
  // The confirmed send refreshes the list: the ERC-721 is gone.
  await until(() => !nfts.getState().nfts.some((x) => x.contract === apes));
  expect(await chain.call({ to: apes, data: new Interface(['function ownerOf(uint256)']).encodeFunctionData('ownerOf', [1n]) })).toBe(zeroPadValue(to.toLowerCase(), 32));

  const q = await nfts.preview({ ...draft, contract: items, tokenId: '5', amount: '2' });
  expect([q.kind, q.amount, q.symbol]).toEqual(['nft', '2', 'Item']);
  const hash2 = await send.send(q);
  await until(() => nfts.getState().nfts.some((x) => x.contract === items && x.balance === '1'));
  // The record keeps the ID, also after a lock.
  await send.close();
  await send.open(w.db, w.words);
  expect(send.getState().transactions.map((t) => [t.hash, t.kind, t.token, t.tokenId, t.amount, t.status])).toEqual([
    [hash2, 'nft', items, '5', '2', 'confirmed'],
    [hash, 'nft', apes, '1', '1', 'confirmed'],
  ]);
  await nfts.close();
  await send.close();
}, 30_000);

test('nfts: URIs, and the moves of the logs', () => {
  expect(resolveUri('ipfs://QmX/1.json')).toBe('https://ipfs.io/ipfs/QmX/1.json');
  expect(resolveUri('ipfs://ipfs/QmX/1.json', 'https://gw/ipfs/')).toBe('https://gw/ipfs/QmX/1.json');
  expect(resolveUri('ar://abc')).toBe('https://arweave.net/abc');
  expect(resolveUri(' https://x.test/1 ')).toBe('https://x.test/1');
  for (const no of ['http://x.test/1', 'https://127.0.0.1/1', 'https://192.168.1.2/a', 'https://localhost/a', 'file:///etc/passwd', 'javascript:alert(1)', 'Qm123', '']) expect(resolveUri(no)).toBe(null);
  expect(resolveUri('data:application/json,{}')).toBe('data:application/json,{}');

  const c = '0x00000000000000000000000000000000000000aa';
  const [op, from, to] = ['0x00000000000000000000000000000000000000bb', '0x00000000000000000000000000000000000000cc', '0x00000000000000000000000000000000000000DD'].map((a) => zeroPadValue(a, 32)) as [string, string, string];
  const moved = (topics: string[], data = '0x') => nftMoves({ address: '0x00000000000000000000000000000000000000AA', topics, data }).map((m) => `${m.contract === c} ${m.tokenId} ${m.from.slice(-2)} ${m.to.slice(-2)}`);
  const coder = AbiCoder.defaultAbiCoder();
  expect(moved([id('Transfer(address,address,uint256)'), from, to, zeroPadValue('0x07', 32)])).toEqual(['true 7 cc dd']);
  // An ERC-20's Transfer (3 topics) is not an NFT.
  expect(moved([id('Transfer(address,address,uint256)'), from, to], coder.encode(['uint256'], [7n]))).toEqual([]);
  expect(moved([id('TransferSingle(address,address,address,uint256,uint256)'), op, from, to], coder.encode(['uint256', 'uint256'], [5n, 3n]))).toEqual(['true 5 cc dd']);
  expect(moved([id('TransferBatch(address,address,address,uint256[],uint256[])'), op, from, to], coder.encode(['uint256[]', 'uint256[]'], [[6n, 7n, 6n], [1n, 2n, 1n]]))).toEqual(['true 6 cc dd', 'true 7 cc dd']);
  // Data that does not decode, and another event.
  expect(moved([id('TransferSingle(address,address,address,uint256,uint256)'), op, from, to], '0x01')).toEqual([]);
  expect(moved([id('Approval(address,address,uint256)'), from, to, zeroPadValue('0x07', 32)])).toEqual([]);
});

it('nfts: a hide while a refresh or a receipt reads the NFT wins', async () => {
  const w = await setup();
  const apes = await w.deploy(NFT721_CODE, 'Race Apes');
  await w.mint721(apes, 1n, 'https://meta.test/1');
  const meta = server({ 'https://meta.test/1': { name: 'Race #1' }, 'https://meta.test/2': { name: 'Race #2' } });
  meta.setDown(true);
  const site = await w.connect('https://race.example');
  const send = await w.sender();
  const nfts = createNfts({ networks, accounts: w.accounts, sites: w.sites, send, transport: meta.transport });
  await nfts.open(w.db, w.words);
  await nfts.add(31337, apes, '1');
  expect(nfts.getState().nfts.map((x) => x.metadata)).toEqual([false]);
  // A refresh reads its metadata again; the user hides it while the read waits.
  meta.setDown(false);
  let release!: () => void;
  meta.setGate(new Promise<void>((ok) => (release = ok)));
  const before = meta.asked.length;
  const refreshing = nfts.refresh();
  await until(() => meta.asked.length > before);
  await nfts.hide(31337, apes, '1');
  release();
  await refreshing;
  expect(nfts.getState().nfts).toEqual([]);
  await nfts.close();
  await nfts.open(w.db, w.words);
  expect(nfts.getState().nfts).toEqual([]);

  // A receipt brings a new one; the user hides it while its metadata read waits.
  meta.setGate(new Promise<void>((ok) => (release = ok)));
  await w.siteTx(send, site, apes, NFT.encodeFunctionData('mint(address,uint256,string)', [site, 2n, 'https://meta.test/2']));
  await until(() => meta.asked.includes('https://meta.test/2'));
  await nfts.hide(31337, apes, '2');
  release();
  await nfts.refresh();
  expect(nfts.getState().nfts).toEqual([]);
  await nfts.close();
  await send.close();
}, 30_000);

it('nfts: metadata that keeps failing does not hold up the rest, in this unlock or the next', async () => {
  const w = await setup();
  const apes = await w.deploy(NFT721_CODE, 'Many Apes');
  const ids = [1, 2, 3, 4, 5, 6];
  for (const i of ids) await w.mint721(apes, BigInt(i), `https://meta.test/${i}`);
  const meta = server(Object.fromEntries(ids.map((i) => [`https://meta.test/${i}`, { name: `Many #${i}` }])));
  meta.setDown(true);
  const nfts = createNfts({ networks, accounts: w.accounts, sites: w.sites, send: noSends, transport: meta.transport });
  await nfts.open(w.db, w.words);
  // Added by hand while the servers are down: each one failed once, #6 last.
  for (const i of ids) await nfts.add(31337, apes, String(i));
  const named = () => nfts.getState().nfts.map((x) => x.name);
  expect(named()).toEqual([null, null, null, null, null, null]);
  // #1 to #5 stay down; #6 comes back. A refresh reads 5: the oldest failures, #1 to #5, which fail again.
  meta.setDown((url) => !url.endsWith('/6'));
  const before = meta.asked.length;
  await nfts.refresh();
  expect(meta.asked.slice(before).sort()).toEqual([1, 2, 3, 4, 5].map((i) => `https://meta.test/${i}`));
  expect(named()).toEqual([null, null, null, null, null, null]);
  // The next unlock goes on from there: #6 is now the oldest failure.
  await nfts.close();
  await nfts.open(w.db, w.words);
  await until(() => nfts.getState().nfts.some((x) => x.name === 'Many #6'));
  expect(nfts.getState().nfts.map((x) => [x.tokenId, x.metadata])).toEqual(ids.map((i) => [String(i), i === 6]));
  await nfts.close();
}, 30_000);

it('nfts: a hide whose write fails changes nothing: a receipt that brings the NFT still keeps it', async () => {
  const w = await setup();
  const apes = await w.deploy(NFT721_CODE, 'Flaky Apes');
  const site = await w.connect('https://flaky.example');
  const send = await w.sender();
  const meta = server({ 'https://meta.test/1': { name: 'Flaky #1' } });
  let release!: () => void;
  meta.setGate(new Promise<void>((ok) => (release = ok)));
  // The database: its next transaction fails once.
  let failNext = false;
  const db = {
    ...w.db,
    transaction: (body: Parameters<typeof w.db.transaction>[0]) => {
      if (!failNext) return w.db.transaction(body);
      failNext = false;
      return Promise.reject(new Error('disk I/O error'));
    },
  };
  const nfts = createNfts({ networks, accounts: w.accounts, sites: w.sites, send, transport: meta.transport });
  await nfts.open(db, w.words);
  await w.siteTx(send, site, apes, NFT.encodeFunctionData('mint(address,uint256,string)', [site, 1n, 'https://meta.test/1']));
  await until(() => meta.asked.includes('https://meta.test/1'));
  failNext = true;
  await expect(nfts.hide(31337, apes, '1')).rejects.toThrow('disk I/O error');
  release();
  await until(() => nfts.getState().nfts.length > 0);
  expect(nfts.getState().nfts.map((x) => [x.tokenId, x.name])).toEqual([['1', 'Flaky #1']]);
  await nfts.close();
  await send.close();
}, 30_000);

it('nfts: metadata retries skip a network that left the list, and a read that fails on the chain counts as a try', async () => {
  const w = await setup();
  const apes = await w.deploy(NFT721_CODE, 'Far Apes');
  const ids = [1, 2, 3, 4, 5];
  for (const i of ids) await w.mint721(apes, BigInt(i), `https://meta.test/${i}`);
  const meta = server(Object.fromEntries(ids.map((i) => [`https://meta.test/${i}`, { name: `Far #${i}` }])));
  meta.setDown(true);
  // Two more networks on this chain: one leaves the list, the other's RPC stops answering.
  const GONE: NetworkInfo = { ...LOCAL, key: 'custom-999', chainId: 999 };
  const DEAD: NetworkInfo = { ...LOCAL, key: 'custom-998', chainId: 998 };
  let shown = [LOCAL, GONE, DEAD];
  const nets: Store<NetworksState> = { getState: () => ({ phase: 'ready', networks: shown, active: LOCAL, showTestnets: true, error: null }), subscribe: () => () => {} };
  const nfts = createNfts({ networks: nets, accounts: w.accounts, sites: w.sites, send: noSends, transport: meta.transport, metadataPerRefresh: 2 });
  await nfts.open(w.db, w.words);
  // Added while the servers are down, the oldest failures first: #1 and #2 on GONE, #3 and #4 on DEAD, #5 here.
  for (const [chainId, i] of [[999, 1], [999, 2], [998, 3], [998, 4], [31337, 5]] as const) await nfts.add(chainId, apes, String(i));
  shown = [LOCAL, { ...DEAD, rpcUrls: ['http://127.0.0.1:1'] }];
  meta.setDown(false);
  const before = meta.asked.length;
  // Two retries a refresh: not GONE's (no network); DEAD's, which fail on the chain. #5 waits.
  await nfts.refresh();
  expect(meta.asked.length).toBe(before);
  await nfts.refresh();
  expect(nfts.getState().nfts.find((x) => x.chainId === 31337)?.name).toBe('Far #5');
  await nfts.close();
}, 30_000);
