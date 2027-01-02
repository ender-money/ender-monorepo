// `bun test` in apps/extension: a site's way into the core (`core/site.ts`) and its questions as the
// screens show them (`requestOf`): who is a site, a page's message, the limit on the questions that
// wait, and where a question shows.
import { expect, test } from 'bun:test';

import type { SiteRequest as SdkSiteRequest, SiteRequestsState } from '@ender/sdk';

import { BRIDGE_TAG, BUILT_IN_NETWORKS, ProviderError } from '@ender/sdk';
import type { NetworksState } from '@ender/sdk';

import { MAX_HELD_READS, MAX_WAITING, hideQuestions, keyHider, narrow, questionLimit, serveSites, showIn, siteOf, surfaceOf } from '../src/core/site';
import { MAX_MESSAGE, PAGE_TOKEN, SITE_PORT } from '../src/link';
import { requestOf, sitesOf } from '../src/wallet/adapt';

const ID = 'ender-id';
const TAB = { id: 7 } as chrome.tabs.Tab;
const main = (url: string): chrome.runtime.MessageSender => ({ id: ID, url, frameId: 0, tab: TAB });

test('site: the sender that Chrome names is the site: the main frame of a tab, an https page', () => {
  expect(siteOf(main('https://app.uniswap.org/swap?x=1'), ID)).toBe('https://app.uniswap.org/swap?x=1');
  // A page that the user runs on this computer.
  expect(siteOf(main('http://localhost:3000/'), ID)).toBe('http://localhost:3000/');
  expect(siteOf(main('http://127.0.0.1:8080/'), ID)).toBe('http://127.0.0.1:8080/');
  // A frame inside a page never gets the wallet.
  expect(siteOf({ ...main('https://app.uniswap.org/'), frameId: 3 }, ID)).toBeNull();
  // Plain http on the network can be changed on its way: no wallet.
  expect(siteOf(main('http://app.uniswap.org/'), ID)).toBeNull();
  // Not a tab (an extension's page), another extension, no URL, a URL that names no site.
  expect(siteOf({ id: ID, url: 'https://app.uniswap.org/', frameId: 0 }, ID)).toBeNull();
  expect(siteOf(main('https://app.uniswap.org/'), 'another-extension')).toBeNull();
  expect(siteOf({ id: ID, frameId: 0, tab: TAB }, ID)).toBeNull();
  for (const url of [`chrome-extension://${ID}/sidepanel.html`, 'file:///C:/page.html', 'data:text/html,hi', 'blob:https://a.org/1', 'about:blank']) expect(siteOf(main(url), ID)).toBeNull();
  expect(siteOf(undefined, ID)).toBeNull();
});

test("site: a page's message is data, narrowed before use", () => {
  const raw = (body: Record<string, unknown>) => JSON.stringify({ tag: 'ender:eip1193', token: PAGE_TOKEN, id: 'r1', method: 'eth_accounts', ...body });
  expect(narrow({ raw: raw({}), name: ' Uniswap ' })).toEqual({ request: { id: 'r1', method: 'eth_accounts', params: [] }, name: 'Uniswap', icon: null });
  expect(narrow({ raw: raw({ method: 'personal_sign', params: ['hi', '0x1'] }), name: '' })).toEqual({ request: { id: 'r1', method: 'personal_sign', params: ['hi', '0x1'] }, name: null, icon: null });
  // A long title is cut; a title that is not text is none.
  expect(narrow({ raw: raw({}), name: 'x'.repeat(500) })?.name).toHaveLength(100);
  expect(narrow({ raw: raw({}), name: { toString: 1 } })?.name).toBeNull();
  // Params that are not a list are none.
  expect(narrow({ raw: raw({ params: { 0: 'x' } }) })?.request.params).toEqual([]);
  // A field that names another site changes nothing: the narrowed request has no such field.
  expect(narrow({ raw: raw({ origin: 'https://other.org', url: 'https://other.org' }) })).toEqual({ request: { id: 'r1', method: 'eth_accounts', params: [] }, name: null, icon: null });
  // The URL of the page's icon: an https URL or a `data:` image, whole. Another one is none: the wallet would not read it.
  const icon = (value: unknown) => narrow({ raw: raw({}), icon: value })?.icon;
  expect(icon('https://app.example.org/favicon.ico')).toBe('https://app.example.org/favicon.ico');
  expect(icon('data:image/svg+xml,%3Csvg%3E%3C/svg%3E')).toBe('data:image/svg+xml,%3Csvg%3E%3C/svg%3E');
  for (const no of ['http://app.example.org/favicon.ico', 'data:text/html,<script>1</script>', 'javascript:alert(1)', 'chrome-extension://x/icon.png', 'file:///c:/icon.png', '//app.example.org/icon.png', '', 7, null, { href: 'https://x.org' }]) expect(icon(no)).toBeNull();
  // A URL that the SDK would cut is none: a part of a `data:` image is no image.
  expect(icon(`https://app.example.org/${'x'.repeat(2048)}`)).toBeNull();
  expect(icon(`data:image/png;base64,${'A'.repeat(2048)}`)).toBeNull();
  for (const no of [
    null,
    'text',
    { raw: 5 },
    { raw: 'not json' },
    { raw: raw({ method: 7 }) },
    { raw: raw({ method: '' }) },
    { raw: raw({ method: 'm'.repeat(101) }) },
    { raw: raw({ id: 4 }) },
    { raw: raw({ token: 'another' }) },
    { raw: raw({ params: ['x'.repeat(MAX_MESSAGE)] }) },
  ])
    expect(narrow(no)).toBeNull();
});

test('site: at most a few questions of one site at once, also transactions that are still priced', () => {
  const limit = questionLimit();
  // Transactions of one page, each still priced by the SDK: none is in the list of questions yet.
  for (let i = 0; i < MAX_WAITING; i++) expect(limit.take('a.org')).toBe(true);
  expect(limit.take('a.org')).toBe(false);
  // Another site has its own count.
  expect(limit.take('b.org')).toBe(true);
  // One ends (its question was answered, or its pricing failed): one more can start.
  limit.give('a.org');
  expect(limit.take('a.org')).toBe(true);
  expect(limit.take('a.org')).toBe(false);
  for (let i = 0; i < MAX_WAITING; i++) limit.give('a.org');
  expect(limit.take('a.org')).toBe(true);
});

test("site: the questions that go to a wallet page name a keyed RPC by its host only", () => {
  const KEYED = 'https://eth-sepolia.example-rpc.io/v2/s3cr3tK3y';
  const hide = keyHider([KEYED]);
  const question: SdkSiteRequest = {
    id: 'q1',
    origin: 'app.example.org',
    address: '0xabc',
    chainId: 11155111,
    kind: 'transaction',
    to: null,
    value: '0',
    data: '0x',
    fee: '1',
    preview: { status: 'done', simulated: false, ok: null, calls: [], changes: [], warnings: [{ title: 'Not simulated', text: `Could not simulate: request to ${KEYED}/ failed (status 500)`, danger: false }] },
  };
  const hidden = hideQuestions({ phase: 'ready', requests: [question], held: [], failed: [] }, hide);
  expect(JSON.stringify(hidden)).not.toContain('s3cr3tK3y');
  expect((hidden.requests[0] as { preview: { warnings: { text: string }[] } }).preview.warnings[0]!.text).toBe('Could not simulate: request to eth-sepolia.example-rpc.io/ failed (status 500)');
  // The rest stays as it was.
  expect(hidden.requests[0]).toMatchObject({ id: 'q1', kind: 'transaction', fee: '1' });
  // A connect goes to a page without the URL of the site's icon: the site chose it, and a page must not load it.
  const connect: SdkSiteRequest = { id: 'q2', origin: 'app.example.org', address: '0xabc', chainId: 1, kind: 'connect', name: 'Example', iconUri: 'https://tracker.example.org/pixel.png', verification: 'BROWSER', known: false };
  const forPage = hideQuestions({ phase: 'ready', requests: [connect], held: [], failed: [] }, hide);
  expect(JSON.stringify(forPage)).not.toContain('tracker.example.org');
  expect(forPage.requests[0]).toMatchObject({ id: 'q2', kind: 'connect', name: 'Example', iconUri: null });
});

test('site: a transaction that was not sent waits in the core until the user closes it, or a lock', async () => {
  const tx = (id: string): SdkSiteRequest => ({ id, origin: 'app.example.org', address: '0xabc', chainId: 1, kind: 'transaction', to: null, value: '0', data: '0x', fee: '1', preview: { status: 'pending' } });
  let state: SiteRequestsState = { phase: 'ready', requests: [], sending: 0 };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<SiteRequestsState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };
  const store = { getState: () => state, subscribe: (l: () => void) => (listeners.add(l), () => void listeners.delete(l)) };
  let error: ProviderError | null = null;
  let onEnd: (() => void) | null = null;
  const siteRequests = {
    ...store,
    approve: async (id: string) => {
      set({ requests: state.requests.filter((x) => x.id !== id) });
      await Promise.resolve();
      onEnd?.();
      return error;
    },
  };
  // The web build: no Chrome port, and no request window.
  Object.assign(globalThis, { __WEB__: true });
  try {
    const served = serveSites({ siteRequests, sites: store, vault: store, networks: store, hideKeys: (t: string) => t } as never);
    const failed = () => served.questions.getState().failed.map((f) => [f.request.id, f.error]);
    const answer = async (id: string, e: ProviderError | null) => {
      set({ requests: [tx(id)] });
      error = e;
      await served.approve(id);
    };
    await answer('sent', null);
    await answer('lock', new ProviderError(4100, 'Ender locked.'));
    expect(failed()).toEqual([]);
    // Two refusals, also one that comes while the other shows; with no signed transaction in the words.
    await answer('a', new ProviderError(-32603, 'insufficient funds (transaction="0x02", code=INSUFFICIENT_FUNDS)'));
    await answer('b', new ProviderError(-32603, 'nonce too low'));
    expect(failed()).toEqual([['a', 'insufficient funds'], ['b', 'nonce too low']]);
    expect(sitesOf(null, served.questions.getState()).failed[0]).toMatchObject({ request: { id: 'a', origin: 'https://app.example.org' }, error: 'insufficient funds' });
    served.dismiss('a');
    expect(failed()).toEqual([['b', 'nonce too low']]);
    set({ phase: 'locked' });
    expect(failed()).toEqual([]);
    // "Lock when it ends": the lock comes before the refusal gets here. The next unlock shows nothing of it.
    set({ phase: 'ready' });
    onEnd = () => set({ phase: 'locked' });
    await answer('c', new ProviderError(-32603, 'nonce too low'));
    set({ phase: 'ready' });
    expect(failed()).toEqual([]);
  } finally {
    Object.assign(globalThis, { __WEB__: false });
  }
});

test('site: while locked, a request waits for the unlock; only one that asks the user opens the lock screen', async () => {
  type Listener = (x: unknown) => void;
  const listeners = new Set<() => void>();
  let phase: 'locked' | 'ready' = 'locked';
  let none = false;
  let requests: SdkSiteRequest[] = [];
  const changed = () => listeners.forEach((l) => l());
  const store = (state: () => object) => ({ getState: state, subscribe: (l: () => void) => (listeners.add(l), () => void listeners.delete(l)) });
  const ran: string[] = [];
  /** The network that each one names: none, the site's own. */
  const at = new Map<string, number | undefined>();
  let price = () => {};
  const priced = new Promise<void>((ok) => (price = ok));
  const siteRequests = {
    ...store(() => ({ phase, requests, sending: 0 })),
    // The network that the site chose, while the wallet is open; locked, the first built-in one.
    chainOf: () => (phase === 'ready' ? 8453 : 1),
    request: async (_url: string, { method }: { method: string }, meta: { chainId?: number }) => {
      ran.push(method);
      at.set(method, meta.chainId);
      if (phase === 'locked') throw new ProviderError(4100, 'Unlock Ender first.');
      if (method === 'eth_sendTransaction') {
        await priced;
        requests = [{ id: 'q', origin: 'app.example.org' } as SdkSiteRequest];
        changed();
      }
      return `did ${method}`;
    },
  };
  let connect: Listener = () => {};
  let windows = 0;
  const globals = globalThis as unknown as { chrome?: unknown };
  const before = globals.chrome;
  globals.chrome = { runtime: { id: 'ender', onConnect: { addListener: (l: Listener) => (connect = l) }, sendMessage: async () => void windows++ } };
  try {
    const served = serveSites({
      siteRequests,
      sites: store(() => ({ phase, sites: [] })),
      vault: store(() => ({ status: none ? 'none' : phase === 'locked' ? 'locked' : 'unlocked' })),
      networks: store(() => ({ phase: phase === 'locked' ? 'closed' : 'ready' })),
      hideKeys: (t: string) => t,
    } as never);
    /** A tab of the site: what it asks, and what it got. */
    const tab = () => {
      const got = new Map<number, unknown>();
      const chains: unknown[] = [];
      let ask: Listener = () => {};
      let leave = () => {};
      connect({
        name: SITE_PORT,
        sender: { id: 'ender', frameId: 0, tab: {}, url: 'https://app.example.org/' },
        postMessage: (m: { id?: string; result?: unknown; error?: { code: number }; event?: string; payload?: unknown }) => {
          if (m.id !== undefined) got.set(Number(m.id), m.error?.code ?? m.result);
          if (m.event === 'chainChanged') chains.push(m.payload);
        },
        onMessage: { addListener: (l: Listener) => (ask = l) },
        onDisconnect: { addListener: (l: () => void) => (leave = l) },
        disconnect: () => {},
      });
      return { got, chains, leave: () => leave(), ask: (id: number, method: string) => ask({ raw: JSON.stringify({ tag: BRIDGE_TAG, token: PAGE_TOKEN, id: String(id), method }), name: null, icon: null }) };
    };
    const held = () => served.questions.getState().held;

    // A page that was open before the lock.
    phase = 'ready';
    const page = tab();
    phase = 'locked';
    changed();
    const gone = tab();
    // Reads: more than may wait. The rest is refused, and a connect is not.
    for (let i = 0; i < MAX_HELD_READS + 1; i++) page.ask(i, 'eth_blockNumber');
    gone.ask(1, 'eth_call');
    await Bun.sleep(5);
    expect([ran, windows, held(), [...page.got]]).toEqual([[], 0, [], [[MAX_HELD_READS, -32005]]]);
    page.ask(100, 'eth_requestAccounts');
    page.ask(101, 'eth_sendTransaction');
    await Bun.sleep(5);
    // One window for both.
    expect([ran, windows]).toEqual([[], 1]);
    expect(held()).toEqual([{ site: 'app.example.org', connect: true }, { site: 'app.example.org', connect: false }]);
    gone.leave();

    phase = 'ready';
    changed();
    await Bun.sleep(5);
    expect(ran.filter((m) => m === 'eth_blockNumber')).toHaveLength(MAX_HELD_READS);
    expect(ran).not.toContain('eth_call');
    expect([page.got.get(0), page.got.get(100), page.got.get(101)]).toEqual(['did eth_blockNumber', 'did eth_requestAccounts', undefined]);
    // The transaction is priced: the request window waits for its question.
    expect(held()).toEqual([{ site: 'app.example.org', connect: false }]);
    price();
    await Bun.sleep(5);
    expect([held(), served.questions.getState().requests.length]).toEqual([[], 1]);
    // Each was for the network that the page had before the lock, and the lock told it of no other. A connect takes the one after the unlock.
    expect([...at]).toEqual([['eth_blockNumber', 8453], ['eth_requestAccounts', undefined], ['eth_sendTransaction', 8453]]);
    expect(page.chains).toEqual([]);
    page.ask(200, 'eth_chainId');
    await Bun.sleep(5);
    expect(at.get('eth_chainId')).toBeUndefined();

    // What waits when the wallet is deleted is not for the next wallet.
    phase = 'locked';
    changed();
    ran.length = 0;
    page.ask(300, 'eth_call');
    page.ask(301, 'personal_sign');
    await Bun.sleep(5);
    none = true;
    changed();
    none = false;
    phase = 'ready';
    changed();
    await Bun.sleep(5);
    expect([ran, held(), page.got.get(300), page.got.get(301)]).toEqual([[], [], 4100, 4100]);
  } finally {
    globals.chrome = before;
  }
});

test('site: a question shows in the side panel, else in one request window', () => {
  expect(surfaceOf('chrome-extension://x/sidepanel.html')).toBe('panel');
  expect(surfaceOf('chrome-extension://x/request.html')).toBe('window');
  expect(surfaceOf('chrome-extension://x/request.html?kind=connect')).toBe('window');
  expect(surfaceOf('chrome-extension://x/gallery.html')).toBeNull();
  expect(surfaceOf(undefined)).toBeNull();
  expect(showIn([])).toBe('open-window');
  expect(showIn(['window'])).toBe('window');
  expect(showIn(['window', 'panel'])).toBe('panel');
  expect(showIn(['panel'])).toBe('panel');
});

test("site: the SDK's questions as the screens show them", () => {
  const base = { id: 'q1', origin: 'app.example.org', address: '0xabc', chainId: 11155111 };
  const connect: SdkSiteRequest = { ...base, kind: 'connect', name: 'Example', iconUri: 'https://app.example.org/i.png', verification: 'BROWSER', known: true };
  // The origin as a URL; no icon; the site's name as it gave it.
  expect(requestOf(connect)).toEqual({ id: 'q1', origin: 'https://app.example.org', address: '0xabc', risk: null, kind: 'connect', name: 'Example', known: true });
  // A page on this computer keeps its scheme and port.
  expect(requestOf({ ...connect, origin: 'http://localhost:3000' })?.origin).toBe('http://localhost:3000');
  // A lookalike host: the screen says why, with the host as the browser gave it (punycode).
  expect(requestOf({ ...connect, origin: 'xn--pple-43d.com' })?.risk).toContain('The host is xn--pple-43d.com.');

  expect(requestOf({ ...base, kind: 'sign', method: 'personal_sign', message: 'Sign in\nNonce: 1' })).toMatchObject({ kind: 'sign', message: 'Sign in\nNonce: 1', typed: null });
  const permit = {
    domain: { name: 'USD Coin', version: '2', chainId: 11155111, verifyingContract: '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238' },
    types: { Permit: [{ name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' }] },
    message: { owner: '0xabc', spender: '0xdef', value: '1000000' },
  };
  const typed = requestOf({ ...base, kind: 'sign', method: 'eth_signTypedData_v4', message: JSON.stringify(permit) });
  // The whole domain and message, and the primary type (the one that no other type names, when the data gives none).
  expect(typed).toMatchObject({ kind: 'sign', typed: { primaryType: 'Permit', domain: JSON.stringify(permit.domain, null, 2) }, message: JSON.stringify(permit.message, null, 2) });
  const nested = { ...permit, types: { Mail: [{ name: 'from', type: 'Person' }, { name: 'cc', type: 'Person[]' }], Person: [{ name: 'name', type: 'string' }] }, message: {} };
  expect(requestOf({ ...base, kind: 'sign', method: 'eth_signTypedData_v4', message: JSON.stringify(nested) })).toMatchObject({ typed: { primaryType: 'Mail' } });
  expect(requestOf({ ...base, kind: 'sign', method: 'eth_signTypedData_v4', message: JSON.stringify({ ...nested, primaryType: 'Person' }) })).toMatchObject({ typed: { primaryType: 'Person' } });

  // A locked wallet shows no question; the sites that wait for the unlock are URLs.
  expect(sitesOf(null, { phase: 'locked', requests: [connect], held: [{ site: 'app.example.org', connect: true }], failed: [] })).toEqual({ sites: [], requests: [], held: [{ site: 'https://app.example.org', connect: true }], failed: [], waiting: [] });
  expect(sitesOf(null, { phase: 'ready', requests: [connect], held: [], failed: [] }).requests).toHaveLength(1);
});

const networks: NetworksState = { phase: 'ready', networks: [...BUILT_IN_NETWORKS], active: BUILT_IN_NETWORKS[0]!, showTestnets: true, error: null };
const TOKEN = '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238';

test("site: a transaction and a batch as the screens show them: whole ETH, the network's key, the preview", () => {
  const base = { id: 'q2', origin: 'app.example.org', address: '0xabc', chainId: 11155111 };
  const pending = { status: 'pending' } as const;
  const tx: SdkSiteRequest = { ...base, kind: 'transaction', to: '0xdef', value: '10000000000000000', data: '0x1234', fee: '21000000000000', preview: pending };
  expect(requestOf(tx, networks)).toEqual({ id: 'q2', origin: 'https://app.example.org', address: '0xabc', risk: null, kind: 'transaction', network: 'sepolia', to: '0xdef', value: '0.01', data: '0x1234', fee: '0.000021', preview: pending });
  // A new contract has no `to`.
  expect(requestOf({ ...tx, to: null }, networks)).toMatchObject({ kind: 'transaction', to: null });
  // A preview that ended comes as the SDK gave it, with its warnings.
  const done = { status: 'done', simulated: true, ok: false, calls: ['Allow 0xdef to spend unlimited USDC'], changes: [{ text: '−1 USDC', in: false }], warnings: [{ title: 'This would fail', text: 'You would still pay the network fee.', danger: true }] } as const;
  expect(requestOf({ ...tx, preview: done }, networks)).toMatchObject({ preview: done });
  // A network that left the list: the question still shows.
  expect(requestOf({ ...tx, chainId: 999 }, networks)).toMatchObject({ network: 'chain-999', value: '0.01' });

  const calls: SdkSiteRequest = {
    ...base,
    kind: 'calls',
    calls: [
      { to: TOKEN, value: '0', data: '0x095ea7b3' },
      { to: '0xdef', value: '1500000000000000000', data: '0x' },
    ],
    fee: '50000000000000',
    delegates: true,
    preview: pending,
  };
  expect(requestOf(calls, networks)).toEqual({
    id: 'q2',
    origin: 'https://app.example.org',
    address: '0xabc',
    risk: null,
    kind: 'calls',
    network: 'sepolia',
    calls: [
      { to: TOKEN, value: '0', data: '0x095ea7b3' },
      { to: '0xdef', value: '1.5', data: '0x' },
    ],
    delegates: true,
    fee: '0.00005',
    preview: pending,
  });
  // A second batch of the same address delegates no more.
  expect(requestOf({ ...calls, delegates: false }, networks)).toMatchObject({ delegates: false });
  expect(sitesOf(null, { phase: 'ready', requests: [tx, calls], held: [], failed: [] }, networks).requests.map((r) => r.kind)).toEqual(['transaction', 'calls']);
  // Which address waits for its last transaction, by the network's key.
  expect(sitesOf(null, null, networks, { waiting: [{ chainId: 11155111, account: '0xabc' }, { chainId: 999999, account: '0xabc' }] }).waiting).toEqual([{ network: 'sepolia', address: '0xabc' }]);
});
