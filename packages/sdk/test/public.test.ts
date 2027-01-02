// `bun test` in packages/sdk: the public balances and the public send, on a local anvil chain.
// Without anvil (Foundry) on the PATH, these tests are skipped.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Transaction, JsonRpcProvider, Wallet, parseEther } from 'ethers';

import {
  BUILT_IN_TOKENS,
  type AssetBalance,
  SendError,
  createAccounts,
  createNetworks,
  createPublicBalances,
  createSend,
  createTokens,
  openAppDb,
  openWalletDb,
  type NetworkInfo,
  type NetworksState,
  type OpenSql,
  type SharedSql,
  type Sql,
  type Store,
  type TokenInfo,
  type TokensState,
  type HeldNetworks,
} from '../src';

const ANVIL = Bun.which('anvil');
const PORT = 18_545 + Math.floor(Math.random() * 1000);
const RPC = `http://127.0.0.1:${PORT}`;
/** Anvil's first funded account. */
const FUNDER = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

/** A token with 6 decimals: `balanceOf`, `transfer`, and a million TST to its deployer. From a 13-line Solidity file. */
const TOKEN_CODE =
  '0x608060405234801561001057600080fd5b5033600090815260208190526040902064e8d4a5100090556102fa806100376000396000f3fe608060405234801561001057600080fd5b50600436106100575760003560e01c806306fdde031461005c578063313ce5671461009b57806370a08231146100b557806395d89b41146100e3578063a9059cbb14610105575b600080fd5b6100856040518060400160405280600a8152602001692a32b9ba102a37b5b2b760b11b81525081565b60405161009291906101d1565b60405180910390f35b6100a3600681565b60405160ff9091168152602001610092565b6100d56100c336600461023c565b60006020819052908152604090205481565b604051908152602001610092565b610085604051806040016040528060038152602001621514d560ea1b81525081565b61011861011336600461025e565b610128565b6040519015158152602001610092565b336000908152602081905260408120548211156101755760405162461bcd60e51b815260206004820152600760248201526662616c616e636560c81b604482015260640160405180910390fd5b336000908152602081905260408120805484929061019490849061029e565b90915550506001600160a01b038316600090815260208190526040812080548492906101c19084906102b1565b9091555060019150505b92915050565b60006020808352835180602085015260005b818110156101ff578581018301518582016040015282016101e3565b506000604082860101526040601f19601f8301168501019250505092915050565b80356001600160a01b038116811461023757600080fd5b919050565b60006020828403121561024e57600080fd5b61025782610220565b9392505050565b6000806040838503121561027157600080fd5b61027a83610220565b946020939093013593505050565b634e487b7160e01b600052601160045260246000fd5b818103818111156101cb576101cb610288565b808201808211156101cb576101cb61028856fea26469706673582212207ef226a73b666960603920c8a46149055879083c8a21bb10609bd3b9bdcd507564736f6c63430008180033';

const network = (rpcUrls: string[], key = 'custom-31337'): NetworkInfo => ({
  key,
  chainId: 31337,
  name: 'Anvil',
  shortName: 'Anvil',
  nativeCurrency: { symbol: 'ETH', name: 'Ether', decimals: 18 },
  rpcUrls,
  blockExplorer: '',
  color: '#000',
  isTestnet: true,
  builtIn: false,
});
const ANVIL_NET = network([RPC]);
/** Nothing answers on port 1. */
const DEAD_NET = network(['http://127.0.0.1:1']);

/** Another chain: no network in the list for the anvil chain. Nothing answers on it. */
const OTHER_NET: NetworkInfo = { ...network(['http://127.0.0.1:1'], 'sepolia'), chainId: 11155111 };

/** The network list as the services read it: the list can change, and it can be still opening. Testnets show. */
const networksStore = (list: NetworkInfo | NetworkInfo[], phase: NetworksState['phase'] = 'ready') => {
  const all = [list].flat();
  let state: NetworksState = { phase, networks: all, active: all[0]!, showTestnets: true, error: null };
  const listeners = new Set<() => void>();
  const patch = (p: Partial<NetworksState>) => {
    state = { ...state, ...p };
    for (const l of listeners) l();
  };
  const store: HeldNetworks & { select(n: NetworkInfo | NetworkInfo[]): void; patch(p: Partial<NetworksState>): void } = {
    getState: () => state,
    subscribe: (l) => (listeners.add(l), () => listeners.delete(l)),
    select: (n) => patch({ phase: 'ready', networks: [n].flat(), active: [n].flat()[0]! }),
    patch,
    hold: () => () => {},
  };
  return store;
};

/** The token list as the services read it: the test token only, built in. */
const tokensStore = (phase: TokensState['phase'] = 'ready') => {
  let state: TokensState = { phase, tokens: [{ ...token, chainId: 31337, builtIn: true }], error: null };
  const listeners = new Set<() => void>();
  const store: Store<TokensState> & { open(): void } = {
    getState: () => state,
    subscribe: (l) => (listeners.add(l), () => listeners.delete(l)),
    open: () => {
      state = { ...state, phase: 'ready' };
      for (const l of listeners) l();
    },
  };
  return store;
};

/** An anvil node on `port`; resolves when it answers. */
const startAnvil = async (port: number, chainId: number, args: string[] = []) => {
  const proc = Bun.spawn([ANVIL!, '--port', String(port), '--chain-id', String(chainId), '--silent', ...args], { stdout: 'ignore', stderr: 'ignore' });
  // No 250 ms cache of requests: a nonce changes between two sends.
  const provider = new JsonRpcProvider(`http://127.0.0.1:${port}`, chainId, { staticNetwork: true, cacheTimeout: -1 });
  for (let i = 0; ; i++) {
    try {
      await provider.getBlockNumber();
      return { proc, provider };
    } catch (e) {
      if (i > 100) throw e;
      await Bun.sleep(100);
    }
  }
};

/** bun:sqlite as the SQL port: the same database for each name and key. */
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

let anvil: ReturnType<typeof Bun.spawn> | null = null;
let chain: JsonRpcProvider;
let funder: Wallet;
let token: TokenInfo;

beforeAll(async () => {
  if (!ANVIL) return;
  ({ proc: anvil, provider: chain } = await startAnvil(PORT, 31337));
  funder = new Wallet(FUNDER, chain);
  const deployed = await (await funder.sendTransaction({ data: TOKEN_CODE })).wait();
  token = { address: deployed!.contractAddress!.toLowerCase(), symbol: 'TST', name: 'Test Token', decimals: 6 };
  (BUILT_IN_TOKENS as Record<number, TokenInfo[]>)[31337] = [token];
});

afterAll(() => {
  chain?.destroy();
  anvil?.kill();
});

/** A new wallet: a phrase, its address book, and the wallet database. */
const wallet = async () => {
  const words = Wallet.createRandom().mnemonic!.phrase;
  const openSql = memorySql();
  const db = await openWalletDb(openSql, words);
  const accounts = createAccounts();
  await accounts.open(db, words);
  return { words, db, accounts, address: accounts.signer(0).address.toLowerCase() };
};

const fund = async (to: string, eth: string, tst = 0n) => {
  await chain.send('anvil_setBalance', [to, `0x${parseEther(eth).toString(16)}`]);
  if (tst) {
    const data = `0xa9059cbb${to.slice(2).padStart(64, '0')}${tst.toString(16).padStart(64, '0')}`;
    await (await funder.sendTransaction({ to: token.address, data })).wait();
  }
};

const tokenBalance = async (of: string): Promise<bigint> =>
  BigInt(await chain.call({ to: token.address, data: `0x70a08231${of.slice(2).padStart(64, '0')}` }));

const until = async (check: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await Bun.sleep(20);
  }
};

const it = ANVIL ? test : test.skip;

/** One address's rows on one network. */
const rowsOf = (s: { balances: AssetBalance[] }, address: string, network = 'custom-31337') =>
  s.balances.filter((r) => r.address === address && r.network === network);

it('public balances: the live read, then the cache with an error when the RPC fails, never a 0', async () => {
  const w = await wallet();
  await fund(w.address, '1.5', 250_000_000n);
  const networks = networksStore(ANVIL_NET);
  const balances = createPublicBalances({ networks, accounts: w.accounts, tokens: tokensStore() });

  // The book is empty: index 0 is read all the same.
  await balances.open(w.db, w.words);
  expect(balances.getState().phase).toBe('ready');
  expect(balances.getState().balances).toMatchObject([
    { network: 'custom-31337', chainId: 31337, address: w.address, token: null, symbol: 'ETH', builtIn: false, raw: '1500000000000000000', error: null },
    { network: 'custom-31337', chainId: 31337, address: w.address, token: token.address, symbol: 'TST', decimals: 6, raw: '250000000', error: null },
  ]);
  const readAt = balances.getState().balances.map((a) => a.readAt!);
  await balances.close();
  expect(balances.getState()).toEqual({ phase: 'locked', balances: [], failed: [] });

  // The RPC is down: the cached amounts stay, with their time and an error.
  networks.select(DEAD_NET);
  await balances.open(w.db, w.words);
  const failed = balances.getState().balances;
  expect(failed.map((a) => [a.raw, a.readAt])).toEqual([
    ['1500000000000000000', readAt[0]!],
    ['250000000', readAt[1]!],
  ]);
  expect(failed.every((a) => typeof a.error === 'string')).toBe(true);
  await balances.close();

  // A wallet that was never read: null, not 0.
  const fresh = await wallet();
  const other = createPublicBalances({ networks: networksStore(DEAD_NET), accounts: fresh.accounts, tokens: tokensStore() });
  await other.open(fresh.db, fresh.words);
  expect(other.getState().balances.map((a) => a.raw)).toEqual([null, null]);
});

it('public balances: a new address and a new network read again', async () => {
  const w = await wallet();
  const networks = networksStore(DEAD_NET);
  const balances = createPublicBalances({ networks, accounts: w.accounts, tokens: tokensStore() });
  await balances.open(w.db, w.words);
  expect([...new Set(balances.getState().balances.map((r) => r.address))]).toEqual([w.address]);

  const first = await w.accounts.create({ label: '' });
  const second = await w.accounts.create({ label: 'Two' });
  await fund(second.address, '2');
  // Index 0 is in the book now: once, not twice.
  await until(() => new Set(balances.getState().balances.map((r) => r.address)).size === 2);
  expect([...new Set(balances.getState().balances.map((r) => r.address))].sort()).toEqual([first.address, second.address].sort());

  networks.select(ANVIL_NET);
  await until(() => balances.getState().phase === 'ready' && rowsOf(balances.getState(), second.address)[0]?.raw === '2000000000000000000');
  // A rename reads nothing again.
  const reads = balances.getState();
  await w.accounts.rename(1, 'Savings');
  expect(balances.getState()).toBe(reads);
});

it('public balances: every network at once; a slow or dead one holds back no other; testnets only when shown', async () => {
  // A mainnet-like network whose RPC answers 0.8 s late (anvil behind a proxy), and one that is down.
  let slowCalls = 0;
  const slow = rpcProxy(async () => (slowCalls++, await Bun.sleep(800), null));
  try {
    const w = await wallet();
    await fund(w.address, '3');
    const SLOW_NET: NetworkInfo = { ...network([`http://127.0.0.1:${slow.port}`], 'custom-31339'), chainId: 31339, isTestnet: false };
    const DOWN_NET: NetworkInfo = { ...network(['http://127.0.0.1:1'], 'custom-5'), chainId: 5, isTestnet: false };
    const networks = networksStore([ANVIL_NET, SLOW_NET, DOWN_NET]);
    const balances = createPublicBalances({ networks, accounts: w.accounts, tokens: tokensStore() });
    const opening = balances.open(w.db, w.words);

    // In the list's order, the native currency first; the anvil chain's rows are live while the slow one still reads.
    await until(() => rowsOf(balances.getState(), w.address)[0]?.raw === '3000000000000000000');
    expect(balances.getState().phase).toBe('loading');
    expect(rowsOf(balances.getState(), w.address, 'custom-31339').map((r) => r.raw)).toEqual([null]);
    expect(balances.getState().balances.map((r) => `${r.network} ${r.symbol}`)).toEqual(['custom-31337 ETH', 'custom-31337 TST', 'custom-31339 ETH', 'custom-5 ETH']);
    await opening;
    expect(balances.getState().phase).toBe('ready');
    expect(rowsOf(balances.getState(), w.address, 'custom-31339')).toMatchObject([{ chainId: 31339, raw: '3000000000000000000', error: null }]);
    expect(rowsOf(balances.getState(), w.address, 'custom-5')).toMatchObject([{ raw: null, error: expect.any(String) }]);

    // Testnets off: the anvil chain is not read, and not listed. No other network is read again.
    const calls = slowCalls;
    networks.patch({ showTestnets: false });
    await until(() => balances.getState().phase === 'ready' && !balances.getState().balances.some((r) => r.network === 'custom-31337'));
    expect(balances.getState().balances.map((r) => r.network)).toEqual(['custom-31339', 'custom-5']);
    // On again: only the anvil chain is read.
    networks.patch({ showTestnets: true });
    expect(balances.getState().phase).toBe('loading');
    await until(() => balances.getState().phase === 'ready');
    expect(balances.getState().balances.map((r) => r.network)).toEqual(['custom-31337', 'custom-31337', 'custom-31339', 'custom-5']);
    expect(slowCalls).toBe(calls);
    // A refresh reads every network.
    await balances.refresh();
    expect(slowCalls).toBeGreaterThan(calls);
  } finally {
    slow.stop(true);
  }
});

it('tokens: added from its address on chain, read by the public balances and the send; removed with its balances', async () => {
  const w = await wallet();
  await fund(w.address, '1', 2_000_000n);
  // A second token: the same code at another address.
  const deployed = await (await funder.sendTransaction({ data: TOKEN_CODE })).wait();
  const other = deployed!.contractAddress!.toLowerCase();
  await (await funder.sendTransaction({ to: other, data: `0xa9059cbb${w.address.slice(2).padStart(64, '0')}${(7_000_000n).toString(16).padStart(64, '0')}` })).wait();

  const networks = networksStore(ANVIL_NET);
  const tokens = createTokens({ networks });
  const balances = createPublicBalances({ networks, accounts: w.accounts, tokens });
  await expect(tokens.add(31337, other)).rejects.toThrow('Unlock the wallet first.');
  await tokens.open(w.db, w.words);
  await balances.open(w.db, w.words);
  expect(tokens.getState().tokens.some((t) => t.chainId === 1 && t.symbol === 'USDC' && t.builtIn)).toBe(true);
  expect(rowsOf(balances.getState(), w.address).map((r) => r.symbol)).toEqual(['ETH', 'TST']);

  const added = await tokens.add(31337, ` ${other.toUpperCase().replace('0X', '0x')} `);
  expect(added).toEqual({ chainId: 31337, address: other, symbol: 'TST', name: 'Test Token', decimals: 6, builtIn: false });
  await until(() => rowsOf(balances.getState(), w.address).some((r) => r.token === other && r.raw === '7000000'));
  // Its symbol copies the built-in token's: the row says that the user added it.
  expect(rowsOf(balances.getState(), w.address).map((r) => [r.symbol, r.token, r.builtIn])).toEqual([
    ['ETH', null, false], // The local chain uses ETH as its symbol.
    ['TST', token.address, true],
    ['TST', other, false],
  ]);

  const refused = (p: Promise<unknown>) => p.then(() => null, (e: Error) => e.message);
  expect(await refused(tokens.add(31337, '0x1234'))).toBe('That is not a valid token address.');
  expect(await refused(tokens.add(31337, w.address))).toBe('That address is not an ERC-20 token on Anvil.');
  expect(await refused(tokens.add(31337, other))).toBe('That token is already in the list.');
  expect(await refused(tokens.add(31337, token.address))).toBe('That token is already in the list.');
  expect(await refused(tokens.add(999, other))).toBe('That network is not in the list.');
  expect(await refused(tokens.remove(31337, token.address))).toBe('Only a token that you added can be removed.');

  // The send finds it in the list.
  const send = createSend({ networks, accounts: w.accounts, tokens });
  await send.open(w.db, w.words);
  expect(await send.preview({ network: 'custom-31337', from: 0, to: Wallet.createRandom().address, token: other, amount: '1.5' })).toMatchObject({ token: other, symbol: 'TST', builtIn: false, amount: '1500000' });
  expect(await send.preview({ network: 'custom-31337', from: 0, to: Wallet.createRandom().address, token: token.address, amount: '1' })).toMatchObject({ token: token.address, builtIn: true });

  // It stays after a lock.
  await balances.close();
  await tokens.setDecimals(31337, other, 8);
  expect(await send.preview({ network: 'custom-31337', from: 0, to: Wallet.createRandom().address, token: other, amount: '0.01' })).toMatchObject({ amount: '1000000' });
  await tokens.close();
  expect(tokens.getState().tokens.some((t) => t.address === other)).toBe(false);
  await tokens.open(w.db, w.words);
  expect(tokens.getState().tokens.filter((t) => !t.builtIn)).toEqual([{ ...added, decimals: 8 }]);

  await balances.open(w.db, w.words);
  await tokens.remove(31337, other);
  await until(() => !balances.getState().balances.some((r) => r.token === other));
  await balances.close();
  expect(await (w.db as SharedSql).all('SELECT raw FROM balances WHERE token_address = ?', [other])).toEqual([]);
  expect(await (w.db as SharedSql).all('SELECT symbol FROM tokens WHERE address = ?', [other])).toEqual([]);
});

it('tokens: a balance read that ends during a remove does not bring the token back', async () => {
  const w = await wallet();
  const deployed = await (await funder.sendTransaction({ data: TOKEN_CODE })).wait();
  const other = deployed!.contractAddress!.toLowerCase();
  const real = w.db as SharedSql;
  // The wallet database, with a gate in front of its transactions. They still run one at a time, in order.
  let gate: Promise<void> | null = null;
  const db: SharedSql = { ...real, transaction: async (body) => (await gate, real.transaction(body)) };
  const networks = networksStore(ANVIL_NET);
  const tokens = createTokens({ networks });
  const balances = createPublicBalances({ networks, accounts: w.accounts, tokens });
  await tokens.open(db, w.words);
  await balances.open(db, w.words);
  await tokens.add(31337, other);
  const cachedRows = () => real.all('SELECT raw FROM balances WHERE token_address = ?', [other]);
  for (let i = 0; !(await cachedRows()).length; i++) {
    if (i > 250) throw new Error('timed out');
    await Bun.sleep(20);
  }

  let release = () => {};
  gate = new Promise((ok) => (release = ok));
  // The remove's transaction waits at the gate; the token is still in the list.
  const removing = tokens.remove(31337, other);
  // The live read ends now, and its cache write waits behind the remove.
  await balances.refresh();
  release();
  await removing;
  await balances.close();
  expect(await cachedRows()).toEqual([]);
  expect(await real.all('SELECT metadata FROM tokens WHERE address = ?', [other])).toEqual([]);
});

it('tokens: a token from a private balance is learned on its chain, kept as found, and can be removed', async () => {
  const w = await wallet();
  const deployed = await (await funder.sendTransaction({ data: TOKEN_CODE })).wait();
  const other = deployed!.contractAddress!.toLowerCase();
  const tokens = createTokens({ networks: networksStore(ANVIL_NET) });
  await tokens.open(w.db, w.words);
  const learned = await tokens.learn(31337, other);
  expect(learned).toEqual({ chainId: 31337, address: other, symbol: 'TST', name: 'Test Token', decimals: 6, builtIn: false });
  // A token in the list: that token, and no error.
  expect(await tokens.learn(31337, other)).toBe(learned);
  expect(await tokens.learn(31337, token.address)).toMatchObject({ builtIn: true });
  await expect(tokens.add(31337, other)).rejects.toThrow('That token is already in the list.');
  expect(await (w.db as SharedSql).all('SELECT metadata FROM tokens WHERE address = ?', [other])).toEqual([{ metadata: '{"added":"private"}' }]);
  // It stays after a lock, and goes with a remove.
  await tokens.close();
  await tokens.open(w.db, w.words);
  expect(tokens.getState().tokens.filter((t) => !t.builtIn)).toEqual([learned]);
  await tokens.remove(31337, other);
  expect(tokens.getState().tokens.some((t) => t.address === other)).toBe(false);
});

it('tokens: a private balance and an add bring a removed token back; what the old search of the logs kept goes at the next unlock', async () => {
  const w = await wallet();
  const deployed = await (await funder.sendTransaction({ data: TOKEN_CODE })).wait();
  const other = deployed!.contractAddress!.toLowerCase();
  const tokens = createTokens({ networks: networksStore(ANVIL_NET) });
  const db = w.db as SharedSql;
  for (const k of ['tokenDiscovery.waiting.31337', 'nftDiscovery.refused.31337', 'tokens.removed.31337', 'nfts.hidden']) await db.run('INSERT INTO meta (key, value) VALUES (?, ?)', [k, `["${other}"]`]);
  await tokens.open(w.db, w.words);
  expect((await db.all<{ key: string }>("SELECT key FROM meta WHERE key LIKE '%iscovery%' OR key LIKE '%removed%' OR key = 'nfts.hidden'")).map((r) => r.key)).toEqual(['nfts.hidden']);
  await tokens.add(31337, other);
  await tokens.remove(31337, other);
  await tokens.close();
  await tokens.open(w.db, w.words);
  expect(tokens.getState().tokens.some((t) => t.address === other)).toBe(false);
  // Private funds show nowhere else: a private balance that holds it brings it back.
  expect(await tokens.learn(31337, other)).toMatchObject({ address: other, builtIn: false });
  await tokens.remove(31337, other);
  expect(await tokens.add(31337, other)).toMatchObject({ address: other });
});

it('send: a row with no nonce of the wallet fails when the RPC does not know it after its watch; one whose RPC does not answer clearly stays pending', async () => {
  const w = await wallet();
  const db = w.db as SharedSql;
  // An RPC that answers with no result at all: that is not a "no".
  const odd = Bun.serve({ port: 0, fetch: async (req) => Response.json([(await req.json()) as { id: number } | { id: number }[]].flat().map(({ id }) => ({ jsonrpc: '2.0', id }))) });
  const ODD_NET: NetworkInfo = { ...OTHER_NET, key: 'custom-7', chainId: 7, rpcUrls: [`http://127.0.0.1:${odd.port}`] };
  // Rows that a crash left pending, from before the wallet kept the nonces: on the anvil chain, whose hash no node knows, and on networks whose RPC is dead or odd.
  // And one with a nonce, which nothing in a block has: it waits for good.
  const rows = [[31337, 'ab', '{}'], [11155111, 'cd', '{}'], [7, 'ce', '{}'], [7, 'cf', '{"nonces":[0]}'], [31337, 'ba', '{"nonces":[0]}']] as const;
  for (const [chainId, x, metadata] of rows) {
    const hash = `0x${x.repeat(32)}`;
    await db.run(
      `INSERT INTO transactions (id, chain_id, hash, wallet_address, kind, status, to_address, submitted_at, source, metadata) VALUES (?, ?, ?, ?, 'transfer', 'pending', NULL, ?, 'local', ?)`,
      [`${chainId}:${hash}`, chainId, hash, w.address, Date.now(), metadata],
    );
  }
  const send = createSend({ networks: networksStore([ANVIL_NET, OTHER_NET, ODD_NET]), accounts: w.accounts, tokens: tokensStore(), pollMs: 20, watchMs: 300 });
  try {
    await send.open(w.db, w.words);
    const statusOf = (x: string) => send.getState().transactions.find((t) => t.hash === `0x${x.repeat(32)}`);
    await until(() => statusOf('ab')?.status === 'failed', 5_000);
    expect(statusOf('ab')).toMatchObject({ status: 'failed', blockNumber: null });
    await Bun.sleep(700);
    expect(['cd', 'ce', 'cf', 'ba'].map((x) => statusOf(x)?.status)).toEqual(['pending', 'pending', 'pending', 'pending']);
    await send.close();
    expect((await db.all<{ hash: string }>("SELECT hash FROM transactions WHERE status = 'failed' AND block_number IS NULL")).map((r) => r.hash)).toEqual([`0x${'ab'.repeat(32)}`]);
  } finally {
    await send.close();
    odd.stop(true);
  }
});

it('send: a pending transaction that the RPC still knows is not dropped', async () => {
  const w = await wallet();
  const db = w.db as SharedSql;
  // A real transaction's JSON, for an RPC that answers every hash with it: it "holds" the transaction.
  await fund(w.address, '1');
  const sent = await (await w.accounts.signer(0).connect(chain).sendTransaction({ to: Wallet.createRandom().address, value: 1n })).wait();
  const json = await chain.send('eth_getTransactionByHash', [sent!.hash]);
  const holder = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const body = (await req.json()) as { id: number; method: string; params: string[] };
      const result = body.method === 'eth_getTransactionByHash' ? { ...json, hash: body.params[0], blockHash: null, blockNumber: null, transactionIndex: null } : null;
      return Response.json({ jsonrpc: '2.0', id: body.id, result });
    },
  });
  try {
    const hash = `0x${'ef'.repeat(32)}`;
    await db.run(
      `INSERT INTO transactions (id, chain_id, hash, wallet_address, kind, status, to_address, submitted_at, source, metadata) VALUES (?, 31337, ?, ?, 'transfer', 'pending', NULL, ?, 'local', '{}')`,
      [`31337:${hash}`, hash, w.address, Date.now()],
    );
    const both = network([`http://127.0.0.1:${holder.port}`]);
    const send = createSend({ networks: networksStore(both), accounts: w.accounts, tokens: tokensStore(), pollMs: 20, watchMs: 300 });
    await send.open(w.db, w.words);
    await Bun.sleep(900);
    expect(send.getState().transactions.find((t) => t.hash === hash)?.status).toBe('pending');
    await send.close();
  } finally {
    holder.stop(true);
  }
});

it('send: native and token, recorded at once, then confirmed; the record stays after a lock', async () => {
  const w = await wallet();
  await fund(w.address, '1', 100_000_000n);
  const networks = networksStore(ANVIL_NET);
  const send = createSend({ networks, accounts: w.accounts, tokens: tokensStore(), pollMs: 20 });
  await send.open(w.db, w.words);
  expect(send.getState()).toEqual({ phase: 'ready', transactions: [], error: null });

  const to = Wallet.createRandom().address;
  const preview = await send.preview({ network: 'custom-31337', from: 0, to: to.toLowerCase(), token: null, amount: '0.25' });
  expect(preview).toMatchObject({ network: 'custom-31337', chainId: 31337, from: 0, fromAddress: w.address, to, token: null, symbol: 'ETH', builtIn: false, amount: '250000000000000000' });
  expect(preview).toMatchObject({ gasPrice: null });
  expect(BigInt(preview.maxFee)).toBe(BigInt(preview.gasLimit) * BigInt(preview.maxFeePerGas!));
  // 20% above the estimate of a plain transfer.
  expect(preview.gasLimit).toBe('25200');

  const hash = await send.send(preview);
  expect(send.getState().transactions[0]).toMatchObject({ id: `31337:${hash}`, hash, status: 'pending', kind: 'send', to, amount: '250000000000000000' });
  await until(() => send.getState().transactions[0]?.status === 'confirmed');
  expect(await chain.getBalance(to)).toBe(parseEther('0.25'));
  // The fees of the preview, in an EIP-1559 transaction.
  const mined = (await chain.getTransaction(hash))!;
  expect([mined.type, mined.gasLimit, mined.maxFeePerGas]).toEqual([2, 25_200n, BigInt(preview.maxFeePerGas!)]);

  const tokenPreview = await send.preview({ network: 'custom-31337', from: 0, to, token: token.address.toUpperCase().replace('0X', '0x'), amount: '12.5' });
  expect(tokenPreview).toMatchObject({ token: token.address, symbol: 'TST', decimals: 6, amount: '12500000' });
  // A lock while the send runs: the close ends only after the broadcast.
  const sending = send.send(tokenPreview);
  await until(() => send.getState().transactions.length === 2);
  await send.close();
  const rows = await (w.db as SharedSql).all<{ hash: string; status: string }>("SELECT hash, status FROM transactions WHERE kind = 'send' ORDER BY submitted_at");
  const tokenHash = await sending;
  expect(rows).toEqual([
    { hash, status: 'confirmed' },
    { hash: tokenHash, status: 'pending' },
  ]);
  expect(send.getState().transactions).toEqual([]);
  expect(await tokenBalance(to)).toBe(12_500_000n);

  // The next unlock, before the network list has the anvil chain: the pending one waits for it.
  networks.select(OTHER_NET);
  await send.open(w.db, w.words);
  const [last, firstTx] = send.getState().transactions;
  expect(last).toMatchObject({ hash: tokenHash, status: 'pending', token: token.address, symbol: 'TST', decimals: 6, amount: '12500000' });
  expect(firstTx).toMatchObject({ hash, status: 'confirmed', token: null, symbol: 'ETH' });
  expect(firstTx!.blockNumber).toBeGreaterThan(0);
  await Bun.sleep(100);
  expect(send.getState().transactions[0]!.status).toBe('pending');
  networks.select(ANVIL_NET);
  await until(() => send.getState().transactions[0]?.status === 'confirmed');
  const stored = await (w.db as SharedSql).all<{ status: string }>('SELECT status FROM transactions ORDER BY submitted_at');
  expect(stored.map((r) => r.status)).toEqual(['confirmed', 'confirmed']);
});

it('send: two payments from one account at once: the second waits for the block of the first, and a count that is late gives no used nonce', async () => {
  // An RPC that counts no transaction that waits, and for a moment after a block not the last one of it.
  let behind = false;
  const proxy = rpcProxy(async (b) => (b.method === 'eth_getTransactionCount' && (behind || b.params[1] === 'pending') ? { jsonrpc: '2.0', id: b.id, result: '0x0' } : null));
  const w = await wallet();
  await fund(w.address, '1');
  const send = createSend({ networks: networksStore(network([`http://127.0.0.1:${proxy.port}`])), accounts: w.accounts, tokens: tokensStore(), pollMs: 20, waitMs: 1_000 });
  await send.open(w.db, w.words);
  const to = Wallet.createRandom().address;
  const preview = await send.preview({ network: 'custom-31337', from: 0, to, token: null, amount: '0.1' });
  await chain.send('evm_setAutomine', [false]);
  try {
    // More gas price: with the same nonce it would replace the first one.
    const dearer = { ...preview, maxFeePerGas: String(BigInt(preview.maxFeePerGas!) * 2n), maxPriorityFeePerGas: String(BigInt(preview.maxPriorityFeePerGas!) * 2n) };
    // At the same time: the first one goes out, and the second one ends its wait with nothing sent.
    const [one, two] = await Promise.allSettled([send.send(preview), send.send(dearer)]);
    expect(two).toMatchObject({ status: 'rejected', reason: { message: 'Your last transaction from this account is still waiting. Try again when it’s confirmed.' } });
    const first = (one as PromiseFulfilledResult<string>).value;
    expect(send.getState().transactions.map((t) => t.hash)).toEqual([first]);
    // Another account does not wait.
    await w.accounts.create({ label: 'One' });
    const other = await w.accounts.create({ label: 'Two' });
    expect(other.address.toLowerCase()).not.toBe(w.address);
    await chain.send('anvil_setBalance', [other.address, `0x${parseEther('1').toString(16)}`]);
    const free = await send.send(await send.preview({ network: 'custom-31337', from: other.index, to, token: null, amount: '0.1' }));
    expect((await chain.getTransaction(free))!.from.toLowerCase()).toBe(other.address.toLowerCase());
    expect(send.getState().waiting).toBeUndefined();

    const next = send.send(dearer);
    await until(() => send.getState().waiting?.length === 1);
    expect(send.getState().waiting).toEqual([{ chainId: 31337, account: w.address.toLowerCase() }]);
    behind = true;
    await chain.send('evm_mine', []);
    const second = await next;
    await chain.send('evm_mine', []);
    await until(() => send.getState().transactions.every((t) => t.status === 'confirmed'));
    expect([(await chain.getTransaction(first))!.nonce, (await chain.getTransaction(second))!.nonce]).toEqual([0, 1]);
    expect(await chain.getBalance(to)).toBe(parseEther('0.3'));

    // A lock while it waits: it stops at once, and nothing goes out.
    const third = await send.send(dearer);
    const stopped = send.send(dearer).then(() => null, (e: Error) => e.message);
    await until(() => send.getState().waiting?.length === 1);
    const closing = send.close();
    // Not an address in the locked state, also while the one that waited still ends.
    expect(send.getState()).toEqual({ phase: 'locked', transactions: [], error: null, waiting: undefined });
    expect(send.getState().waiting).toBeUndefined();
    await closing;
    expect(await stopped).toBe('The wallet was locked. Nothing was sent.');
    expect(send.getState().waiting).toBeUndefined();
    expect((await chain.getTransaction(third))!.nonce).toBe(2);
    await chain.send('evm_mine', []);
    expect(await chain.getTransactionCount(w.address)).toBe(3);
  } finally {
    await chain.send('evm_setAutomine', [true]);
    await send.close();
    proxy.stop(true);
  }
});

it('send: a transaction that a reorg takes out of its block waits again; it fails when another one has its nonce in a final block; a final one is not looked at any more', async () => {
  // anvil's own final block is 64 behind. Here the test says which one it is.
  let final = 0;
  let receipts = 0;
  const proxy = rpcProxy(async (b) => {
    if (b.method === 'eth_getTransactionReceipt') receipts++;
    if (b.method !== 'eth_getBlockByNumber' || b.params[0] !== 'finalized') return null;
    return { jsonrpc: '2.0', id: b.id, result: await chain.send('eth_getBlockByNumber', [`0x${final.toString(16)}`, false]) };
  });
  const w = await wallet();
  await fund(w.address, '1');
  const send = createSend({ networks: networksStore(network([`http://127.0.0.1:${proxy.port}`])), accounts: w.accounts, tokens: tokensStore(), pollMs: 20, waitMs: 1_000 });
  await send.open(w.db, w.words);
  const to = Wallet.createRandom().address;
  const preview = await send.preview({ network: 'custom-31337', from: 0, to, token: null, amount: '0.1' });
  const row = (hash: string) => send.getState().transactions.find((t) => t.hash === hash)!;
  const stored = async (hash: string) => (await (w.db as SharedSql).all<{ status: string; metadata: string }>('SELECT status, metadata FROM transactions WHERE hash = ?', [hash]))[0]!;
  await chain.send('evm_setAutomine', [false]);
  try {
    const hash = await send.send(preview);
    const raw = Transaction.from(await chain.getTransaction(hash)).serialized;
    await chain.send('evm_mine', []);
    await until(() => row(hash).status === 'confirmed');
    expect(row(hash).final).toBe(false);
    const block = row(hash).blockNumber!;

    // Another chain, as long as the old one, without it.
    await chain.send('anvil_rollback', [1]);
    await chain.send('anvil_dropAllTransactions', []);
    await chain.send('evm_mine', []);
    await until(() => row(hash).status === 'pending');
    expect(row(hash)).toMatchObject({ blockNumber: null, confirmedAt: null });
    expect((await stored(hash)).status).toBe('pending');
    // The network takes it again, in a later block.
    await chain.send('eth_sendRawTransaction', [raw]);
    await chain.send('evm_mine', []);
    await until(() => row(hash).status === 'confirmed');
    expect(row(hash).blockNumber).toBe(block + 1);

    // A restart: the look goes on, and ends when the block is final.
    await send.close();
    await send.open(w.db, w.words);
    expect(row(hash).final).toBe(false);
    final = block + 1;
    await until(() => row(hash).final === undefined);
    expect(JSON.parse((await stored(hash)).metadata).final).toBeUndefined();
    expect(row(hash).status).toBe('confirmed');
    const asked = receipts;
    await Bun.sleep(150);
    expect(receipts).toBe(asked);

    // The next one: after a reorg, another transaction from another wallet has its nonce.
    const lost = await send.send(preview);
    const lostRaw = Transaction.from(await chain.getTransaction(lost)).serialized;
    await chain.send('evm_mine', []);
    await until(() => row(lost).status === 'confirmed');
    await chain.send('anvil_rollback', [1]);
    await chain.send('anvil_dropAllTransactions', []);
    const signer = w.accounts.signer(0).connect(chain);
    const other = await signer.sendTransaction({ to, value: 1n, nonce: 1 });
    await chain.send('evm_mine', []);
    await until(() => row(lost).status === 'pending');
    // Not failed yet: that block is not final. The next payment takes the next nonce.
    await Bun.sleep(300);
    expect(row(lost)).toMatchObject({ status: 'pending', blockNumber: null });
    expect(await send.nonces.next(31337, w.address)).toBe(2);
    // A second reorg brings it back.
    await chain.send('anvil_rollback', [1]);
    await chain.send('anvil_dropAllTransactions', []);
    await chain.send('eth_sendRawTransaction', [lostRaw]);
    await chain.send('evm_mine', []);
    await until(() => row(lost).status === 'confirmed');
    expect(await chain.getTransactionReceipt(other.hash)).toBeNull();

    // A third one takes it away for good.
    await chain.send('anvil_rollback', [1]);
    await chain.send('anvil_dropAllTransactions', []);
    await signer.sendTransaction({ to, value: 2n, nonce: 1 });
    await chain.send('evm_mine', []);
    await until(() => row(lost).status === 'pending');
    await Bun.sleep(200);
    final = await chain.getBlockNumber();
    await until(() => row(lost).status === 'failed');
    expect(row(lost).blockNumber).toBeNull();
    expect(JSON.parse((await stored(lost)).metadata).versions).toBeUndefined();
  } finally {
    await chain.send('evm_setAutomine', [true]);
    await send.close();
    proxy.stop(true);
  }
}, 20_000);

it('send: an RPC that does not answer leaves a payment pending, also past its window; the same RPC or another one then gives its end', async () => {
  let down = false;
  let gone = false;
  const proxy = rpcProxy(async (b) => {
    if (down && b.method !== 'eth_sendRawTransaction') return rpcError(b, -32005, 'rate limit exceeded');
    return gone && /eth_getTransaction(ByHash|Receipt)/.test(b.method) ? { jsonrpc: '2.0', id: b.id, result: null } : null;
  });
  const w = await wallet();
  await fund(w.address, '1');
  const networks = networksStore(network([`http://127.0.0.1:${proxy.port}`]));
  const send = createSend({ networks, accounts: w.accounts, tokens: tokensStore(), pollMs: 20, watchMs: 300, waitMs: 200 });
  await send.open(w.db, w.words);
  const to = Wallet.createRandom().address;
  const preview = await send.preview({ network: 'custom-31337', from: 0, to, token: null, amount: '0.1' });
  const status = () => send.getState().transactions[0]?.status;
  await chain.send('evm_setAutomine', [false]);
  try {
    await send.send(preview);
    down = true;
    await Bun.sleep(700);
    expect(status()).toBe('pending');
    // Nothing else goes out from there meanwhile: it could pay twice.
    await expect(send.send(preview)).rejects.toThrow();
    expect(send.getState().transactions).toHaveLength(1);
    // It answers again: no lock or new payment is needed.
    await chain.send('evm_mine', []);
    down = false;
    await until(() => status() === 'confirmed');

    // Down for good: the user takes another RPC, which has it.
    await send.send(preview);
    down = true;
    await chain.send('evm_mine', []);
    await Bun.sleep(100);
    expect(status()).toBe('pending');
    networks.select(ANVIL_NET);
    await until(() => status() === 'confirmed');
    expect(await chain.getBalance(to)).toBe(parseEther('0.2'));

    // An RPC that answers, and does not know it: it still waits, also past its window, and a later block has it.
    down = false;
    networks.select(network([`http://127.0.0.1:${proxy.port}`]));
    gone = true;
    await send.send(preview);
    await Bun.sleep(700);
    expect(status()).toBe('pending');
    await expect(send.send(preview)).rejects.toThrow('is still waiting');
    gone = false;
    await chain.send('evm_mine', []);
    await until(() => status() === 'confirmed');
    expect(await chain.getTransactionCount(w.address)).toBe(3);
  } finally {
    await chain.send('evm_setAutomine', [true]);
    await send.close();
    proxy.stop(true);
  }
}, 20_000);

it('send: the 256 blocks count only on a network whose RPC has no final block', async () => {
  // What the RPC says of `finalized`: no answer now, the block before the payment's, or that it has no such block.
  let says: 'limited' | 'syncing' | 'temporary' | 'empty' | 'early' | 'none' = 'limited';
  let asked = 0;
  let block = 0;
  const proxy = rpcProxy(async (b) => {
    if (b.method === 'eth_blockNumber') return { jsonrpc: '2.0', id: b.id, result: `0x${(block + 1_000).toString(16)}` };
    if (b.method !== 'eth_getBlockByNumber' || b.params[0] !== 'finalized') return null;
    asked++;
    if (says === 'limited') return rpcError(b, -32005, 'finalized: rate limit exceeded');
    if (says === 'syncing') return rpcError(b, -32000, 'finalized block not found: the node is syncing');
    if (says === 'temporary') return rpcError(b, -32601, 'finalized is temporarily unavailable');
    if (says === 'empty') return { jsonrpc: '2.0', id: b.id };
    if (says === 'none') return rpcError(b, -32000, 'finalized block not found');
    return { jsonrpc: '2.0', id: b.id, result: await chain.send('eth_getBlockByNumber', [`0x${(block - 1).toString(16)}`, false]) };
  });
  const w = await wallet();
  await fund(w.address, '1');
  block = (await chain.getBlockNumber()) + 1;
  const send = createSend({ networks: networksStore(network([`http://127.0.0.1:${proxy.port}`])), accounts: w.accounts, tokens: tokensStore(), pollMs: 10 });
  await send.open(w.db, w.words);
  try {
    await send.send(await send.preview({ network: 'custom-31337', from: 0, to: Wallet.createRandom().address, token: null, amount: '0.1' }));
    await until(() => send.getState().transactions[0]?.status === 'confirmed');
    for (const next of ['limited', 'syncing', 'temporary', 'empty', 'early'] as const) {
      says = next;
      // A new unlock: its looks come soon again.
      await send.close();
      await send.open(w.db, w.words);
      const before = asked;
      await until(() => asked > before + 1);
      expect([next, send.getState().transactions[0]!.final]).toEqual([next, false]);
    }
    says = 'none';
    await until(() => send.getState().transactions[0]!.final === undefined);
    expect(send.getState().transactions[0]!.status).toBe('confirmed');
  } finally {
    await send.close();
    proxy.stop(true);
  }
});

it('send: a network that is removed or hidden is asked nothing and gets nothing; its payments go on when it is back, with the RPC that it has then', async () => {
  let calls = 0;
  const proxy = rpcProxy(async () => (calls++, null));
  const first = network([`http://127.0.0.1:${proxy.port}`]);
  const w = await wallet();
  await fund(w.address, '1');
  const networks = networksStore(first);
  const send = createSend({ networks, accounts: w.accounts, tokens: tokensStore(), pollMs: 20, waitMs: 2_000 });
  await send.open(w.db, w.words);
  const to = Wallet.createRandom().address;
  const preview = await send.preview({ network: 'custom-31337', from: 0, to, token: null, amount: '0.1' });
  const quiet = async () => {
    // One request can be on its way.
    await Bun.sleep(60);
    const before = calls;
    await Bun.sleep(200);
    expect(calls).toBe(before);
  };
  await chain.send('evm_setAutomine', [false]);
  try {
    await send.send(preview);
    for (const away of [() => networks.select(OTHER_NET), () => networks.patch({ showTestnets: false })]) {
      const next = send.send(preview).then(() => 'sent', (e: Error) => e.message);
      await until(() => send.getState().waiting?.length === 1);
      away();
      expect(await next).toBe('That network is not in the list any more. Nothing was sent.');
      await quiet();
      expect(send.getState().transactions.map((t) => t.status)).toEqual(['pending']);
      await expect(send.send(preview)).rejects.toThrow('That network is not in the list any more. Nothing was sent.');
      networks.patch({ networks: [first], showTestnets: true });
      const back = calls;
      await until(() => calls > back);
    }
    // Another RPC: the old one is not asked again, and the new one says how it ended.
    networks.select(ANVIL_NET);
    await quiet();
    await chain.send('evm_mine', []);
    await until(() => send.getState().transactions[0]?.status === 'confirmed');
    expect(await chain.getTransactionCount(w.address)).toBe(1);
    // The look for its final block moves too.
    networks.select(first);
    const before = calls;
    await until(() => calls > before);
    networks.select(ANVIL_NET);
    await quiet();
  } finally {
    await chain.send('evm_setAutomine', [true]);
    await send.close();
    proxy.stop(true);
  }
}, 20_000);

it('send: nothing is asked before the network list is read: the RPC of a built-in network is not the one that the user chose', async () => {
  let calls = 0;
  const proxy = rpcProxy(async () => (calls++, null));
  const w = await wallet();
  await fund(w.address, '1');
  const networks = networksStore(ANVIL_NET);
  const send = createSend({ networks, accounts: w.accounts, tokens: tokensStore(), pollMs: 20 });
  await send.open(w.db, w.words);
  await chain.send('evm_setAutomine', [false]);
  try {
    await send.send(await send.preview({ network: 'custom-31337', from: 0, to: Wallet.createRandom().address, token: null, amount: '0.1' }));
    await send.close();
    networks.patch({ phase: 'opening', networks: [network([`http://127.0.0.1:${proxy.port}`])] });
    await send.open(w.db, w.words);
    for (const phase of ['opening', 'error', 'closed'] as const) {
      networks.patch({ phase });
      await Bun.sleep(150);
    }
    expect(calls).toBe(0);
    networks.patch({ phase: 'ready' });
    await until(() => calls > 0);
  } finally {
    await chain.send('evm_setAutomine', [true]);
    await send.close();
    proxy.stop(true);
  }
});

it('send: a network stays in the list from the send until the transaction is out; its RPC can change at any time', async () => {
  const w = await wallet();
  await fund(w.address, '1');
  const networks = createNetworks({ showTestnets: true, probe: async () => {} });
  await networks.open(await openAppDb(memorySql(), 'ab'.repeat(32)));
  let hold: Promise<void> | null = null;
  const proxy = rpcProxy(async (b) => (b.method === 'eth_sendRawTransaction' ? (await hold, null) : null));
  const draft = { chainId: 31337, name: 'Anvil', nativeCurrency: { symbol: 'ETH', name: 'Ether', decimals: 18 }, rpcUrls: [`http://127.0.0.1:${proxy.port}`], blockExplorer: '', isTestnet: true };
  const { key } = await networks.add(draft);
  const send = createSend({ networks, accounts: w.accounts, tokens: tokensStore(), pollMs: 20 });
  await send.open(w.db, w.words);
  await chain.send('evm_setAutomine', [false]);
  let release = () => {};
  const ON = 'A transaction on Anvil is being sent. You can remove this network after that.';
  try {
    hold = new Promise((ok) => (release = ok));
    const sending = send.send(await send.preview({ network: key, from: 0, to: Wallet.createRandom().address, token: null, amount: '0.1' }));
    expect(networks.getState().busy).toEqual([31337]);
    for (const change of [() => networks.remove(key), () => networks.update(key, { ...draft, chainId: 31338 }), () => networks.setShowTestnets(false)]) await expect(change()).rejects.toThrow(ON);
    expect(networks.getState().networks.find((n) => n.key === key)?.chainId).toBe(31337);
    await networks.update(key, { ...draft, name: 'Other' });
    expect(networks.getState().networks.find((n) => n.key === key)?.name).toBe('Other');
    // Other networks are free, also a built-in one.
    await networks.remove('polygon');
    await networks.restore('polygon');
    release();
    await sending;
    // It waits for its block: the user can take another RPC for it.
    expect([networks.getState().busy, send.getState().transactions[0]?.status]).toEqual([undefined, 'pending']);
    await networks.update(key, { ...draft, rpcUrls: [RPC] });
    await chain.send('evm_mine', []);
    await until(() => send.getState().transactions[0]?.status === 'confirmed');
  } finally {
    release();
    await chain.send('evm_setAutomine', [true]);
    await send.close();
    proxy.stop(true);
  }
});

it('send: nothing is sent when the record fails; a send that the RPC refuses leaves no record', async () => {
  const w = await wallet();
  await fund(w.address, '1');
  const networks = networksStore(ANVIL_NET);
  const to = Wallet.createRandom().address;

  // The wallet database refuses the write.
  const full: SharedSql = { ...w.db, transaction: () => Promise.reject(new Error('disk full')) };
  const broken = createSend({ networks, accounts: w.accounts, tokens: tokensStore(), pollMs: 20 });
  await broken.open(full, w.words);
  const preview = await broken.preview({ network: 'custom-31337', from: 0, to, token: null, amount: '0.1' });
  await expect(broken.send(preview)).rejects.toThrow('Nothing was sent: the wallet could not record the transaction. disk full');
  expect(await chain.getTransactionCount(w.address)).toBe(0);
  expect(broken.getState().transactions).toEqual([]);
  await broken.close();

  // A gas limit below a transfer's 21,000: the RPC refuses it, and the record goes.
  const send = createSend({ networks, accounts: w.accounts, tokens: tokensStore(), pollMs: 20 });
  await send.open(w.db, w.words);
  await expect(send.send({ ...preview, gasLimit: '20000' })).rejects.toThrow();
  expect(send.getState().transactions).toEqual([]);
  expect(await (w.db as SharedSql).all('SELECT id FROM transactions')).toEqual([]);
  expect(await (w.db as SharedSql).all('SELECT tx_id FROM transaction_assets')).toEqual([]);
  expect(await chain.getTransactionCount(w.address)).toBe(0);
});

type Call = { id: number; method: string; params: unknown[] };
/** A JSON-RPC proxy to anvil. `hook` answers a call itself, or gives null to pass it on (after any wait). */
const rpcProxy = (hook: (b: Call) => Promise<object | null>) =>
  Bun.serve({
    port: 0,
    fetch: async (req) => {
      const body = (await req.json()) as Call | Call[];
      const answer = async (b: Call) =>
        (await hook(b)) ?? (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
      return Response.json(Array.isArray(body) ? await Promise.all(body.map(answer)) : await answer(body));
    },
  });
const rpcError = (b: Call, code: number, message: string) => ({ jsonrpc: '2.0', id: b.id, error: { code, message } });

/** An account with funds behind an RPC that `hook` can change, a transaction to send, and the only row of the history. */
const sender = async (hook: (b: Call) => Promise<object | null>, opts: { watchMs?: number; waitMs?: number } = {}) => {
  const proxy = rpcProxy(hook);
  const w = await wallet();
  await fund(w.address, '5');
  const n = network([`http://127.0.0.1:${proxy.port}`]);
  const networks = networksStore(n);
  const send = createSend({ networks, accounts: w.accounts, tokens: tokensStore(), pollMs: 30, watchMs: 1_000, waitMs: 2_000, ...opts });
  await send.open(w.db, w.words);
  const to = Wallet.createRandom().address;
  const preview = await send.preview({ network: n.key, from: 0, to, token: null, amount: '0.1' });
  return {
    ...w,
    n,
    networks,
    send,
    to,
    preview,
    row: () => send.getState().transactions[0],
    /** As a site's, with a nonce that it chose. */
    submit: async (nonce: number, value: bigint, gasPrice = 10n ** 10n) =>
      (await send.submit(n, await w.accounts.signer(0).signTransaction({ chainId: 31337, to, value, gasPrice, gasLimit: 21_000, nonce }), { chainId: 31337, kind: 'site', to, token: null, symbol: 'ETH', decimals: 18, amount: value.toString(), nonces: [nonce] }, w.address, 'site')).hash,
    stop: async () => {
      await send.close();
      proxy.stop(true);
      await chain.send('evm_setAutomine', [true]);
    },
  };
};

it('send: a receipt that does not say whether the transaction worked is no answer', async () => {
  let odd = true;
  const w = await sender(async (b) => {
    if (!odd || b.method !== 'eth_getTransactionReceipt') return null;
    const { status: _, ...result } = (await chain.send(b.method, b.params)) ?? {};
    return { jsonrpc: '2.0', id: b.id, result };
  });
  try {
    await w.send.send(w.preview);
    await Bun.sleep(300);
    expect(w.row()?.status).toBe('pending');
    odd = false;
    await until(() => w.row()?.status === 'confirmed');
  } finally {
    await w.stop();
  }
});

it('send: nothing sends a transaction again while it goes out for the first time; a refusal of one that the RPC has keeps its row', async () => {
  let sent = 0;
  let release = () => {};
  const gate = new Promise<void>((ok) => (release = ok));
  const w = await sender(async (b) => {
    if (b.method !== 'eth_sendRawTransaction') return null;
    sent++;
    await chain.send(b.method, b.params);
    await gate;
    return rpcError(b, -32000, 'nonce too low');
  });
  try {
    const sending = w.send.send(w.preview).catch((e: SendError) => e.hash);
    await until(() => sent === 1);
    // The list changes, as at each send: that is no reason to look.
    w.networks.patch({ busy: [1, 31337] });
    await Bun.sleep(200);
    release();
    expect(await sending).toBe(w.row()!.hash!);
    await until(() => w.row()?.status === 'confirmed');
    expect([sent, await chain.getBalance(w.to)]).toEqual([1, parseEther('0.1')]);
  } finally {
    release();
    await w.stop();
  }
});

it('send: one that was replaced does not go out again, also when its look started before', async () => {
  let delayed = false;
  let release = () => {};
  const gate = new Promise<void>((ok) => (release = ok));
  const out: string[] = [];
  const w = await sender(async (b) => {
    if (b.method === 'eth_getTransactionByHash') {
      if (!delayed) {
        delayed = true;
        await gate;
      }
      return { jsonrpc: '2.0', id: b.id, result: null };
    }
    if (b.method !== 'eth_sendRawTransaction') return null;
    out.push(Transaction.from(b.params[0] as string).hash!);
    return { jsonrpc: '2.0', id: b.id, result: out.at(-1) };
  });
  try {
    const a = await w.submit(0, 2n);
    await until(() => delayed);
    const second = w.submit(0, 1n);
    await Bun.sleep(50);
    release();
    const b = await second;
    await until(() => out.length >= 4);
    expect(out.slice(out.indexOf(b))).not.toContain(a);
    expect(w.send.getState().transactions).toMatchObject([{ hash: b, amount: '1', others: [a] }]);
  } finally {
    release();
    await w.stop();
  }
});

it('send: one that a mined transaction replaced holds nothing, and is asked about no more when that is final', async () => {
  let asked: string[] = [];
  const w = await sender(async (b) => {
    if (b.method === 'eth_getTransactionReceipt') asked.push(b.params[0] as string);
    return b.method === 'eth_getTransactionByHash' ? rpcError(b, -32000, 'archive unavailable') : null;
  });
  const kept = async () => (await (w.db as SharedSql).all<{ metadata: string }>('SELECT metadata FROM transactions'))[0]!.metadata;
  try {
    await chain.send('evm_setAutomine', [false]);
    const a = await w.submit(0, 2n);
    const b = await w.submit(0, 2n, 2n * 10n ** 10n);
    expect(await kept()).toContain('"signed"');
    await chain.send('evm_mine', []);
    await until(() => w.row()?.status === 'confirmed');
    expect(await w.send.nonces.next(31337, w.address)).toBe(1);
    await chain.send('anvil_mine', ['0x80']);
    await until(() => w.row()?.final === undefined);
    expect(w.send.getState().transactions).toMatchObject([{ hash: b, others: [a] }]);
    expect(await kept()).not.toContain('"signed"');
    asked = [];
    w.networks.patch({ busy: [31337] });
    await w.send.close();
    await w.send.open(w.db, w.words);
    await Bun.sleep(200);
    expect(asked).toEqual([]);
    expect(await w.send.nonces.next(31337, w.address)).toBe(1);
  } finally {
    await w.stop();
  }
});

it('send: what the wallet sends again by itself stops at a lock and when the network goes', async () => {
  let sent = 0;
  const w = await sender(async (b) => (b.method === 'eth_sendRawTransaction' ? { jsonrpc: '2.0', id: b.id, result: Transaction.from(b.params[0] as string).hash } : null));
  // The RPC that the user takes then: it does not know the transaction, and is too busy to take it.
  const busy = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const body = await req.text();
      if (body.includes('eth_sendRawTransaction')) {
        sent++;
        return new Response('busy', { status: 429, headers: { 'Retry-After': '100' } });
      }
      return fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    },
  });
  try {
    await w.send.send(w.preview);
    w.networks.select(network([`http://127.0.0.1:${busy.port}`]));
    // At once, not at the next look.
    await until(() => sent === 1, 1_000);
    w.networks.select(OTHER_NET);
    await w.send.close();
    await Bun.sleep(400);
    expect([sent, await chain.getBalance(w.to)]).toEqual([1, 0n]);
  } finally {
    busy.stop(true);
    await w.stop();
  }
});

it('send: nothing goes out after the time that the user waits for', async () => {
  for (const stall of ['eth_getTransactionCount', 'eth_getTransactionReceipt']) {
    let stalled = false;
    let release = () => {};
    const gate = new Promise<void>((ok) => (release = ok));
    const w = await sender(async (b) => (stalled && b.method === stall ? (await gate, null) : null), { waitMs: 400 });
    try {
      await chain.send('evm_setAutomine', [false]);
      await w.send.send(w.preview);
      const started = Date.now();
      const second = w.send.send(w.preview).catch((e: Error) => e.message);
      await until(() => !!w.send.getState().waiting?.length);
      stalled = true;
      // The network can take it now, and the RPC says so too late.
      await chain.send('evm_mine', []);
      expect(await second).toContain('is still waiting');
      expect(Date.now() - started).toBeLessThan(800);
      release();
      await Bun.sleep(200);
      await chain.send('evm_mine', []);
      expect([await chain.getTransactionCount(w.address), await chain.getBalance(w.to)]).toEqual([1, parseEther('0.1')]);
      expect(w.send.getState().waiting).toBeUndefined();
    } finally {
      release();
      await w.stop();
    }
  }
});

it('send: the RPC can change while the transaction goes out: the new one gets it', async () => {
  let held = false;
  let release = () => {};
  const gate = new Promise<void>((ok) => (release = ok));
  // It takes the transaction and never says anything; the network does not get it.
  const w = await sender(async (b) => {
    if (b.method !== 'eth_sendRawTransaction') return null;
    held = true;
    await gate;
    return { jsonrpc: '2.0', id: b.id, result: null };
  });
  try {
    const sending = w.send.send(w.preview).catch((e: SendError) => e.hash);
    await until(() => held);
    w.networks.select(ANVIL_NET);
    release();
    expect(await sending).toBe(w.row()!.hash!);
    await until(() => w.row()?.status === 'confirmed');
    expect(await chain.getBalance(w.to)).toBe(parseEther('0.1'));
  } finally {
    release();
    await w.stop();
  }
});

it('send: another RPC is asked at once, also when the old one hangs', async () => {
  let hangs = false;
  const w = await sender(async () => (hangs ? new Promise<never>(() => {}) : null));
  try {
    await chain.send('evm_setAutomine', [false]);
    await w.send.send(w.preview);
    hangs = true;
    await chain.send('evm_mine', []);
    await Bun.sleep(200);
    expect(w.row()?.status).toBe('pending');
    w.networks.select(ANVIL_NET);
    await until(() => w.row()?.status === 'confirmed', 1_000);
  } finally {
    await w.stop();
  }
});

it('send: a look from before the network went does nothing when the network is back', async () => {
  let letGo = () => {};
  let stuck = false;
  const gate = new Promise<void>((ok) => (letGo = ok));
  const sent: string[] = [];
  const w = await sender(async (b) => {
    if (b.method === 'eth_sendRawTransaction') {
      sent.push(Transaction.from(b.params[0] as string).hash!);
      return { jsonrpc: '2.0', id: b.id, result: sent.at(-1) };
    }
    if (b.method !== 'eth_getTransactionByHash') return null;
    if (stuck) return { jsonrpc: '2.0', id: b.id, result: { hash: b.params[0] } };
    stuck = true;
    await gate;
    return { jsonrpc: '2.0', id: b.id, result: null };
  });
  try {
    const old = await w.submit(0, 2n);
    await until(() => stuck);
    w.networks.patch({ showTestnets: false });
    w.networks.patch({ showTestnets: true });
    const next = await w.submit(0, 1n, 2n * 10n ** 10n);
    letGo();
    await Bun.sleep(150);
    expect(sent).toEqual([old, next]);
  } finally {
    letGo();
    await w.stop();
  }
});

it('send: a refused one whose record cannot be removed shows as pending, and the error does not say that nothing was sent', async () => {
  let refuses = true;
  const w = await sender(async (b) => (refuses && b.method === 'eth_sendRawTransaction' ? { jsonrpc: '2.0', id: b.id, error: { code: -32000, message: 'insufficient funds' } } : null));
  const run = w.db.run.bind(w.db);
  w.db.run = async (q, args) => {
    if (q.startsWith('DELETE FROM transactions')) throw new Error('disk full');
    return run(q, args);
  };
  try {
    const error = await w.send.send(w.preview).then(() => null, (e: SendError) => e);
    expect([w.row()?.status, error?.hash]).toEqual(['pending', w.row()!.hash!]);
    expect(error?.message).toContain('can still arrive');
    // Its worker sends it, as the row says.
    refuses = false;
    await until(() => w.row()?.status === 'confirmed');
  } finally {
    await w.stop();
  }
});

it('send: another transaction took the nonce, a reorg took that one away, and a third took it later: not "Failed" before the third is final', async () => {
  let final = 0;
  let down = false;
  /** An RPC keeps the state of its last blocks only. */
  let kept = 0;
  const w = await sender(async (b) => {
    if (b.method === 'eth_getTransactionCount' && Number(b.params[1]) < kept) return { jsonrpc: '2.0', id: b.id, error: { code: -32000, message: 'missing trie node' } };
    if (down && b.method === 'eth_getBlockByNumber' && b.params[0] !== 'finalized') return { jsonrpc: '2.0', id: b.id, error: { code: -32000, message: 'server busy' } };
    return b.method === 'eth_getBlockByNumber' && b.params[0] === 'finalized' ? { jsonrpc: '2.0', id: b.id, result: { number: `0x${final.toString(16)}` } } : null;
  });
  const other = async (value: bigint) => {
    await w.accounts.signer(0).connect(chain).sendTransaction({ to: w.to, value, nonce: 0 });
    await chain.send('evm_mine', []);
  };
  const taken = async () => (JSON.parse((await w.db.all<{ metadata: string }>('SELECT metadata FROM transactions'))[0]!.metadata) as { takenAt?: { height: number } }).takenAt?.height;
  try {
    await chain.send('evm_setAutomine', [false]);
    await w.submit(0, 1n);
    await chain.send('anvil_dropAllTransactions', []);
    await other(2n);
    const first = await chain.getBlockNumber();
    for (let i = 0; (await taken()) !== first; i++) {
      if (i > 100) throw new Error('the row does not say that its nonce is taken');
      await Bun.sleep(20);
    }
    // The reorg comes while the wallet is locked.
    await w.send.close();
    await chain.send('anvil_rollback', [1]);
    await chain.send('anvil_dropAllTransactions', []);
    await chain.send('evm_mine', []);
    await other(3n);
    final = first;
    kept = await chain.getBlockNumber();
    await w.send.open(w.db, w.words);
    await Bun.sleep(250);
    expect(w.row()?.status).toBe('pending');
    // No answer now: it still waits.
    down = true;
    final = await chain.getBlockNumber();
    await Bun.sleep(250);
    expect(w.row()?.status).toBe('pending');
    down = false;
    await until(() => w.row()?.status === 'failed');
  } finally {
    await w.stop();
  }
});

it('send: the first of two with one nonce was in a block, and a reorg took it out: the row shows the newest again', async () => {
  let first = '';
  const w = await sender(async (b) => {
    if (b.method === 'eth_sendRawTransaction') first ||= b.params[0] as string;
    return b.method === 'eth_getBlockByNumber' && b.params[0] === 'finalized' ? { jsonrpc: '2.0', id: b.id, result: { number: '0x0' } } : null;
  });
  try {
    await chain.send('evm_setAutomine', [false]);
    const old = await w.submit(0, 2n);
    const next = await w.submit(0, 1n, 2n * 10n ** 10n);
    await chain.send('anvil_dropAllTransactions', []);
    await chain.send('eth_sendRawTransaction', [first]);
    await chain.send('evm_mine', []);
    await until(() => w.row()?.status === 'confirmed' && w.row()?.hash === old);
    await chain.send('anvil_rollback', [1]);
    await chain.send('anvil_dropAllTransactions', []);
    await until(() => w.row()?.status === 'pending');
    expect([w.row()?.hash, w.row()?.amount]).toEqual([next, '1']);
  } finally {
    await w.stop();
  }
});

it('send: the nonce is not from the count of an RPC that the user replaced meanwhile', async () => {
  let letGo = () => {};
  let asked = false;
  const gate = new Promise<void>((ok) => (letGo = ok));
  const w = await sender(async (b) => {
    if (b.method !== 'eth_getTransactionCount') return null;
    asked = true;
    await gate;
    return { jsonrpc: '2.0', id: b.id, result: b.params[1] === 'pending' ? '0x1' : '0x0' };
  });
  try {
    const sending = w.send.send(w.preview);
    await until(() => asked);
    w.networks.select(ANVIL_NET);
    letGo();
    await sending;
    expect(w.row()?.nonces).toEqual([0]);
  } finally {
    letGo();
    await w.stop();
  }
});

it('send: the nonce is not from a replaced RPC, also when that one changes during its last question', async () => {
  let stale = false;
  let asked = false;
  let letGo = () => {};
  const gate = new Promise<void>((ok) => (letGo = ok));
  const w = await sender(async (b) => {
    if (!stale) return null;
    if (b.method === 'eth_getTransactionCount') return { jsonrpc: '2.0', id: b.id, result: b.params[1] === 'pending' ? '0x2' : '0x0' };
    if (b.method === 'eth_getTransactionByHash') {
      asked = true;
      await gate;
    }
    return null;
  });
  try {
    await w.send.send(w.preview);
    await until(() => w.row()?.status === 'confirmed');
    stale = true;
    const sending = w.send.send(w.preview);
    await until(() => asked);
    w.networks.select(ANVIL_NET);
    letGo();
    await sending;
    expect(w.row()?.nonces).toEqual([1]);
  } finally {
    letGo();
    await w.stop();
  }
});

it('send: the late answer of a replaced RPC does not fail one that the sponsor sent', async () => {
  let asked = 0;
  let letGo = () => {};
  const gate = new Promise<void>((ok) => (letGo = ok));
  const w = await sender(
    async (b) => {
      if (b.method !== 'eth_getTransactionReceipt' && b.method !== 'eth_getTransactionByHash') return null;
      if (b.method === 'eth_getTransactionByHash' && ++asked === 2) await gate;
      return { jsonrpc: '2.0', id: b.id, result: null };
    },
    { watchMs: 150 },
  );
  try {
    const tx = await w.accounts.signer(0).connect(chain).sendTransaction({ to: w.to, value: 1n });
    await tx.wait();
    const id = await w.send.expect(w.preview, { nullifiers: [], commitments: [] }, '0zk', 'sponsor');
    await w.send.settle(id, { hash: tx.hash });
    await until(() => asked === 2);
    w.networks.select(ANVIL_NET);
    letGo();
    await until(() => w.row()?.status !== 'pending');
    await Bun.sleep(100);
    expect(w.row()?.status).toBe('confirmed');
  } finally {
    letGo();
    await w.stop();
  }
});

it('send: a step that waited behind a stuck look at the old RPC does nothing with the new one', async () => {
  let letOld = () => {};
  let letNew = () => {};
  const oldGate = new Promise<void>((ok) => (letOld = ok));
  const newGate = new Promise<void>((ok) => (letNew = ok));
  let stuck = false;
  const sent: string[] = [];
  const take = (b: Call) => {
    sent.push(Transaction.from(b.params[0] as string).hash!);
    return { jsonrpc: '2.0', id: b.id, result: sent.at(-1) };
  };
  const w = await sender(
    async (b) => {
      if (b.method === 'eth_sendRawTransaction') return take(b);
      if (b.method === 'eth_getTransactionReceipt' && !stuck) {
        stuck = true;
        await oldGate;
      }
      return null;
    },
    { waitMs: 700 },
  );
  let looks = 0;
  const other = rpcProxy(async (b) => {
    if (b.method === 'eth_sendRawTransaction') return take(b);
    if (b.method !== 'eth_getTransactionByHash') return null;
    if (++looks !== 2) return { jsonrpc: '2.0', id: b.id, result: { hash: b.params[0] } };
    await newGate;
    return { jsonrpc: '2.0', id: b.id, result: null };
  });
  try {
    const old = await w.submit(0, 2n);
    const waits = w.send.send(w.preview).catch((e: Error) => e.message);
    await until(() => stuck);
    await Bun.sleep(90);
    w.networks.select(network([`http://127.0.0.1:${other.port}`]));
    await until(() => looks === 1);
    letOld();
    await until(() => looks === 2);
    expect(await waits).toContain('still waiting');
    // The look that is stuck started before it: it must not send the old one again after this.
    const launched = w.submit(0, 1n, 2n * 10n ** 10n);
    letNew();
    const next = await launched;
    await Bun.sleep(150);
    expect(sent.lastIndexOf(old)).toBeLessThan(sent.indexOf(next));
  } finally {
    letOld();
    letNew();
    await w.stop();
    other.stop(true);
  }
});

it('send: only the primary RPC gets the payment, and its refusal leaves no record', async () => {
  // One refuses every broadcast at once; the other passes it on 300 ms later.
  const refuses = rpcProxy(async (b) => (b.method === 'eth_sendRawTransaction' ? rpcError(b, -32000, 'insufficient funds for gas * price + value') : null));
  const slow = rpcProxy(async (b) => (b.method === 'eth_sendRawTransaction' ? (await Bun.sleep(300), null) : null));
  try {
    const w = await wallet();
    await fund(w.address, '1');
    const two = network([`http://127.0.0.1:${slow.port}`, `http://127.0.0.1:${refuses.port}`]);
    const send = createSend({ networks: networksStore(two), accounts: w.accounts, tokens: tokensStore(), pollMs: 20 });
    await send.open(w.db, w.words);
    const to = Wallet.createRandom().address;
    const hash = await send.send(await send.preview({ network: 'custom-31337', from: 0, to, token: null, amount: '0.1' }));
    expect(await chain.getBalance(to)).toBe(parseEther('0.1'));
    expect(await (w.db as SharedSql).all('SELECT hash FROM transactions')).toEqual([{ hash }]);
    await until(() => send.getState().transactions[0]?.status === 'confirmed');

    // The primary one refuses: the record goes, and the other one is not asked.
    const both = createSend({ networks: networksStore(network([`http://127.0.0.1:${refuses.port}`, `http://127.0.0.1:${slow.port}`])), accounts: w.accounts, tokens: tokensStore() });
    await both.open(w.db, w.words);
    await expect(both.send(await both.preview({ network: 'custom-31337', from: 0, to, token: null, amount: '0.1' }))).rejects.toThrow('The balance cannot pay the amount and the fee.');
    expect(await (w.db as SharedSql).all('SELECT hash FROM transactions')).toEqual([{ hash }]);
  } finally {
    refuses.stop(true);
    slow.stop(true);
  }
});

it('send: a transaction that the node cannot decode is refused, with no record, not shown as pending', async () => {
  // anvil's and reth's words, and geth's (an RLP integer with a leading zero byte).
  const anvil = rpcProxy(async (b) => (b.method === 'eth_sendRawTransaction' ? rpcError(b, -32602, 'Failed to decode transaction') : null));
  const geth = rpcProxy(async (b) => (b.method === 'eth_sendRawTransaction' ? rpcError(b, -32000, 'rlp: non-canonical integer (leading zero bytes) for *big.Int, decoding into (types.SetCodeTx).AuthList') : null));
  try {
    const w = await wallet();
    await fund(w.address, '1');
    for (const node of [anvil, geth]) {
      const send = createSend({ networks: networksStore(network([`http://127.0.0.1:${node.port}`])), accounts: w.accounts, tokens: tokensStore() });
      await send.open(w.db, w.words);
      const failed = await send.send(await send.preview({ network: 'custom-31337', from: 0, to: Wallet.createRandom().address, token: null, amount: '0.1' })).then(
        () => null,
        (e: Error) => e.message,
      );
      expect(failed).not.toBeNull();
      expect(failed).not.toContain('did not answer');
      expect(send.getState().transactions).toEqual([]);
      expect(await (w.db as SharedSql).all('SELECT hash FROM transactions')).toEqual([]);
      await send.close();
    }
  } finally {
    anvil.stop(true);
    geth.stop(true);
  }
});

it('send: a broadcast that the RPC does not answer gives its hash with the error, and the transaction can still arrive', async () => {
  // The proxy passes the broadcast on to anvil, then answers with an internal error.
  const proxy = rpcProxy(async (b) => {
    if (b.method !== 'eth_sendRawTransaction') return null;
    await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
    return rpcError(b, -32603, 'internal error');
  });
  try {
    const w = await wallet();
    await fund(w.address, '1');
    const send = createSend({ networks: networksStore(network([`http://127.0.0.1:${proxy.port}`])), accounts: w.accounts, tokens: tokensStore(), pollMs: 20 });
    await send.open(w.db, w.words);
    const to = Wallet.createRandom().address;
    const failed = await send.send(await send.preview({ network: 'custom-31337', from: 0, to, token: null, amount: '0.1' })).then(
      () => null,
      (e: unknown) => e,
    );
    expect(failed).toBeInstanceOf(SendError);
    expect((failed as SendError).kind).toBe('network');
    // The record waits, with the hash that the error gives; then the chain has the payment.
    expect((failed as SendError).hash).toBe(send.getState().transactions[0]!.hash);
    await until(() => send.getState().transactions[0]?.status === 'confirmed');
    expect(await chain.getBalance(to)).toBe(parseEther('0.1'));
  } finally {
    proxy.stop(true);
  }
});

it('send: an accepted broadcast keeps its record when another call to the RPC fails', async () => {
  // A proxy to anvil that fails every eth_blockNumber with an internal error.
  const proxy = rpcProxy(async (b) => (b.method === 'eth_blockNumber' ? rpcError(b, -32603, 'internal error') : null));
  try {
    const w = await wallet();
    await fund(w.address, '1');
    const send = createSend({ networks: networksStore(network([`http://127.0.0.1:${proxy.port}`])), accounts: w.accounts, tokens: tokensStore(), pollMs: 20 });
    await send.open(w.db, w.words);
    const to = Wallet.createRandom().address;
    const hash = await send.send(await send.preview({ network: 'custom-31337', from: 0, to, token: null, amount: '0.1' }));
    expect(await chain.getBalance(to)).toBe(parseEther('0.1'));
    expect(send.getState().transactions.map((t) => t.hash)).toEqual([hash]);
    expect(await (w.db as SharedSql).all('SELECT hash FROM transactions')).toEqual([{ hash }]);
  } finally {
    proxy.stop(true);
  }
});

it('send: a chain with no base fee gets a legacy transaction at its gas price', async () => {
  const port = PORT + 1;
  const old = await startAnvil(port, 31338, ['--hardfork', 'berlin']);
  try {
    const w = await wallet();
    await old.provider.send('anvil_setBalance', [w.address, `0x${parseEther('1').toString(16)}`]);
    const legacy: NetworkInfo = { ...network([`http://127.0.0.1:${port}`], 'custom-31338'), chainId: 31338 };
    // Two networks: the draft names the one that pays.
    const send = createSend({ networks: networksStore([ANVIL_NET, legacy]), accounts: w.accounts, tokens: tokensStore(), pollMs: 20 });
    await send.open(w.db, w.words);
    const to = Wallet.createRandom().address;
    const preview = await send.preview({ network: 'custom-31338', from: 0, to, token: null, amount: '0.1' });
    expect(preview).toMatchObject({ network: 'custom-31338', chainId: 31338, maxFeePerGas: null, maxPriorityFeePerGas: null });
    expect(BigInt(preview.maxFee)).toBe(BigInt(preview.gasLimit) * BigInt(preview.gasPrice!));
    const hash = await send.send(preview);
    await until(() => send.getState().transactions[0]?.status === 'confirmed');
    const mined = (await old.provider.getTransaction(hash))!;
    expect([mined.type, mined.gasPrice, mined.chainId]).toEqual([0, BigInt(preview.gasPrice!), 31338n]);
    expect(await old.provider.getBalance(to)).toBe(parseEther('0.1'));
  } finally {
    old.provider.destroy();
    old.proc.kill();
  }
});

it('public balances and the preview: nothing before the network list and the token list are open', async () => {
  const w = await wallet();
  await fund(w.address, '1');
  const networks = networksStore(ANVIL_NET, 'opening');
  const tokens = tokensStore('opening');
  const balances = createPublicBalances({ networks, accounts: w.accounts, tokens });
  await balances.open(w.db, w.words);
  expect(balances.getState()).toEqual({ phase: 'loading', balances: [], failed: [] });
  const send = createSend({ networks, accounts: w.accounts, tokens });
  await send.open(w.db, w.words);
  const draft = { network: 'custom-31337', from: 0, to: Wallet.createRandom().address, token: null, amount: '0.1' };
  await expect(send.preview(draft)).rejects.toThrow('The network list is not open yet.');

  networks.select(ANVIL_NET);
  await Bun.sleep(50);
  expect(balances.getState()).toEqual({ phase: 'loading', balances: [], failed: [] });
  // The native currency too: the estimate and the balance read would give the address to the RPC.
  await expect(send.preview(draft)).rejects.toThrow('The token list is not open yet.');
  tokens.open();
  await until(() => balances.getState().phase === 'ready');
  expect(balances.getState().balances[0]!.raw).toBe('1000000000000000000');
});

it('send: the preview refuses a bad draft before any fee', async () => {
  const w = await wallet();
  await fund(w.address, '1', 5_000_000n);
  const send = createSend({ networks: networksStore(ANVIL_NET), accounts: w.accounts, tokens: tokensStore() });
  await send.open(w.db, w.words);
  const to = Wallet.createRandom().address;
  const refused = (draft: Partial<Parameters<typeof send.preview>[0]>) =>
    send.preview({ network: 'custom-31337', from: 0, to, token: null, amount: '0.1', ...draft }).then(
      () => null,
      (e: SendError) => [e.kind, e.message],
    );

  expect(await refused({ network: 'arbitrum' })).toEqual(['invalid', 'That network is not in the list.']);
  expect(await refused({ to: '0x1234' })).toEqual(['invalid', 'That is not a valid address.']);
  expect(await refused({ to: w.address })).toEqual(['invalid', 'That is the address that pays. Give another address.']);
  expect(await refused({ amount: '0' })).toEqual(['invalid', 'The amount must be more than zero.']);
  expect(await refused({ amount: '1e5' })).toEqual(['invalid', 'Enter a valid amount.']);
  expect(await refused({ token: token.address, amount: '1.0000001' })).toEqual(['invalid', 'The amount has more than 6 decimal places.']);
  expect(await refused({ token: '0x0000000000000000000000000000000000000001' })).toEqual(['invalid', 'That token is not in the list of this network.']);
  // More tokens than the balance: the estimate reverts.
  expect(await refused({ token: token.address, amount: '6' })).toEqual(['invalid', 'This transfer fails. Check the amount and the balance.']);
  // The whole balance: no room for the fee, and the most that can go.
  const [kind, message] = (await refused({ amount: '1' }))!;
  expect(kind).toBe('insufficient-funds');
  expect(message).toMatch(/^There is not enough ETH for the amount and the network fee\. You can send 0\.99\d+ ETH at most\.$/);
});
