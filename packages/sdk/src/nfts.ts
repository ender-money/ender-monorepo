import { AbiCoder, Interface, decodeBase64, encodeBase64, formatUnits, getAddress, id, isError, toUtf8Bytes, toUtf8String, type Log, type Result } from 'ethers';

import type { AccountsService } from './accounts';
import { getMeta, setMeta, type SharedSql } from './db';
import { isLocalHost } from './icons';
import { shownNetworks, type NetworkInfo, type NetworksState } from './networks';
import type { Store } from './ports';
import { providerFor, readerFor, type Reader } from './rpc';
import { SendError, fees, mapError, type SendPreview, type SendService, type TxRecord } from './send';
import type { WalletService } from './session';
import type { SitesService } from './sites';
import { HIDDEN, isRevert, looksLikeAd } from './tokens';
import type { TransportService } from './transport';

/**
 * The NFTs (ERC-721, ERC-1155) of the wallet's public addresses, the sites' too, with no indexer (an
 * indexer learns the addresses) and no search of a network's logs. An NFT comes to the list in two
 * ways: the user adds it (`add`), or a transaction that the wallet sent for a site brought it (the
 * logs of its receipt, which the wallet reads anyway to see that it confirmed). An NFT that someone
 * else sends to an address is added by hand.
 *
 * The chain says who holds each one (`ownerOf`, `balanceOf`), at each unlock and after a send. No
 * request names two of the wallet's addresses: an RPC would learn that they are one wallet's. Its
 * metadata (`tokenURI`, `uri`) comes through the transport, always through Nox (`fetchBytes`): its URL
 * is the contract's choice, and a server that sees who asks learns whose address it is. `ipfs://`
 * goes through an IPFS gateway, `ar://` through arweave.net. A UI shows an image through `nftImages`,
 * never from its URL.
 *
 * An NFT from a receipt that the chain or its metadata names as an ad (`looksLikeAd`) is refused: a
 * contract can put one in a transaction that has another purpose. In the wallet database: what a
 * wallet holds says much about it. Not here: private NFTs (RAILGUN can shield them).
 */

export type Nft = {
  chainId: number;
  /** Lower case. */
  contract: string;
  /** In decimal. */
  tokenId: string;
  standard: 'erc721' | 'erc1155';
  /** The wallet's address that holds it, lower case: one entry for each address that holds it. */
  owner: string;
  /** How many the address holds: 1 for an ERC-721. */
  balance: string;
  /** The metadata's name; null: it has none. */
  name: string | null;
  /** The contract's `name()`. */
  collection: string | null;
  /** An https or a `data:image` URL (an `ipfs://` one through the gateway). A UI shows it through `nftImages`, never from the URL. */
  image: string | null;
  /** False: the metadata did not come (its server, the network) when it was added; a refresh tries again. */
  metadata: boolean;
};

export type NftsState = {
  phase: 'locked' | 'opening' | 'ready' | 'error';
  /** In the order that they came. */
  nfts: Nft[];
  /** A refresh runs. */
  refreshing: boolean;
  error: string | null;
};

export type NftSendDraft = {
  /** The network's key. */
  network: string;
  /** The address that holds it, which pays the gas: an account's HD index, or the 0x address of a site. */
  from: number | string;
  to: string;
  contract: string;
  tokenId: string;
  /** How many, for an ERC-1155; an ERC-721 is 1. */
  amount?: string;
};

export type NftsService = Store<NftsState> &
  WalletService & {
    /**
     * Reads an NFT on its chain (its standard, the wallet's addresses that hold it, its metadata) and
     * keeps it, also one that was hidden. Gives its entries.
     */
    add(chainId: number, contract: string, tokenId: string): Promise<Nft[]>;
    /** Takes it off the list; a receipt does not bring it back (an `add` does). */
    hide(chainId: number, contract: string, tokenId: string): Promise<void>;
    /** Reads again who holds each NFT of the list, the metadata that did not come, and the receipts that could not be read. */
    refresh(): Promise<void>;
    /** A send of an NFT from the address that holds it: `send.send` signs it. Throws a `SendError`. */
    preview(draft: NftSendDraft): Promise<SendPreview>;
  };

export const IPFS_GATEWAY = 'https://ipfs.io/ipfs/';
const ARWEAVE = 'https://arweave.net/';
/** A metadata document larger than this is not read. */
const META_BYTES = 100_000;
/** `meta`: the NFTs that the user hid, `chainId:contract:id`. */
const HIDDEN_KEY = 'nfts.hidden';
/** `meta`: the sites' transactions whose receipts were read (`TxRecord.id`). */
const READ_KEY = 'nfts.read';
/** `meta`: the NFTs that a receipt brought before their metadata came, so that nobody checked their name for an ad. */
const UNNAMED_KEY = 'nfts.unnamed';
/** New NFTs that one transaction can bring, at most: a contract can put any number of logs in it. */
const PER_RECEIPT = 100;
const RETRIES = 5;
/** For this long after a transaction confirmed, an RPC can be behind its block. */
const BEHIND_MS = 10 * 60_000;
/** One silent RPC does not hold back a read of a holder. */
const STALL_MS = 3_000;

const NFT = new Interface([
  'function supportsInterface(bytes4) view returns (bool)',
  'function name() view returns (string)',
  'function ownerOf(uint256) view returns (address)',
  'function tokenURI(uint256) view returns (string)',
  'function uri(uint256) view returns (string)',
  'function balanceOf(address, uint256) view returns (uint256)',
  'function safeTransferFrom(address from, address to, uint256 id)',
  'function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)',
]);
/** ERC-165 interface IDs. */
const ERC721 = '0x80ac58cd';
const ERC1155 = '0xd9b67a26';
const TRANSFER = id('Transfer(address,address,uint256)');
const SINGLE = id('TransferSingle(address,address,address,uint256,uint256)');
const BATCH = id('TransferBatch(address,address,address,uint256[],uint256[])');
const CODER = AbiCoder.defaultAbiCoder();

type Standard = Nft['standard'];
type Holding = { owner: string; balance: bigint };
type Meta = { name: string | null; image: string | null };
const NONE: Meta = { name: null, image: null };

type Move = { contract: string; tokenId: string; from: string; to: string };

/** The NFTs that a log moves, with the addresses (all lower case); none for another log. */
export const nftMoves = (l: Pick<Log, 'address' | 'topics' | 'data'>): Move[] => {
  const contract = l.address.toLowerCase();
  const { topics } = l;
  // An ERC-20's Transfer has 3 topics: not an NFT.
  if (topics.length !== 4) return [];
  const at = (i: number): string => `0x${topics[i]!.slice(-40).toLowerCase()}`;
  const move = (tokenId: bigint, from: string, to: string): Move => ({ contract, tokenId: tokenId.toString(), from, to });
  try {
    if (topics[0] === TRANSFER) return [move(BigInt(topics[3]!), at(1), at(2))];
    // The first address of an ERC-1155 event is its operator.
    if (topics[0] === SINGLE) return [move(CODER.decode(['uint256', 'uint256'], l.data)[0] as bigint, at(2), at(3))];
    if (topics[0] === BATCH) return [...new Set(CODER.decode(['uint256[]', 'uint256[]'], l.data)[0] as bigint[])].map((t) => move(t, at(2), at(3)));
  } catch {
    // Data that does not decode: a contract that only looks like one.
  }
  return [];
};

/**
 * The URL that the wallet reads for a metadata or an image URI: `ipfs://` and `ar://` through their
 * gateways, an https one as it is, a `data:` one as it is. Null: none that it reads (http, a host on
 * the device's network, another scheme).
 */
export const resolveUri = (uri: string, gateway = IPFS_GATEWAY): string | null => {
  const u = uri.trim();
  if (/^data:/i.test(u)) return u;
  const ipfs = /^ipfs:\/\/(?:ipfs\/)?(.+)$/i.exec(u);
  if (ipfs) return gateway + ipfs[1];
  const ar = /^ar:\/\/(.+)$/i.exec(u);
  if (ar) return ARWEAVE + ar[1];
  try {
    const url = new URL(u);
    return url.protocol === 'https:' && !isLocalHost(url.hostname) ? url.href : null;
  } catch {
    return null;
  }
};

/** Text with no hidden characters (they can make a name show as another's), at most `max` long; null when nothing is left. */
const clean = (t: unknown, max: number): string | null => (typeof t === 'string' ? t.replace(HIDDEN, '').trim().slice(0, max) || null : null);

/** A `data:` URL's text (base64, or percent-encoded); null when it cannot be read. */
const dataText = (url: string): string | null => {
  const comma = url.indexOf(',');
  if (comma < 0) return null;
  const body = url.slice(comma + 1);
  try {
    if (/;base64$/i.test(url.slice(0, comma))) return toUtf8String(decodeBase64(body));
  } catch {
    return null;
  }
  try {
    return decodeURIComponent(body);
  } catch {
    return body;
  }
};

/** A view call's result; null when the contract reverts or gives nothing that decodes (no such function, no code). `block`: at this one; an RPC that does not have it fails. */
const read = async (p: Reader, to: string, fn: string, args: unknown[], block?: number): Promise<Result | null> => {
  let data: string;
  try {
    data = await p.call({ to, data: NFT.encodeFunctionData(fn, args), blockTag: block ?? 'latest' });
  } catch (e) {
    if (isRevert(e) || isError(e, 'BAD_DATA')) return null;
    throw e;
  }
  try {
    const r = NFT.decodeFunctionResult(fn, data);
    // ethers keeps a value that does not decode (a text that is no UTF-8) until someone reads it.
    r.toArray();
    return r;
  } catch {
    return null;
  }
};

const standardOf = async (p: Reader, contract: string, block?: number): Promise<Standard | null> => {
  const [a, b] = await Promise.all([read(p, contract, 'supportsInterface', [ERC721], block), read(p, contract, 'supportsInterface', [ERC1155], block)]);
  return a?.[0] === true ? 'erc721' : b?.[0] === true ? 'erc1155' : null;
};

/**
 * The wallet's addresses that hold it, of `own`. For an ERC-1155 the chain has no list of holders: the
 * contract is asked for each of `asked`, each in a request of its own. Null: the contract does not
 * answer as its standard says.
 */
const holdingsOf = async (n: NetworkInfo, p: Reader, contract: string, standard: Standard, tokenId: bigint, own: string[], asked: string[], block?: number): Promise<Holding[] | null> => {
  if (standard === 'erc721') {
    // No owner (it reverts): burned, or not minted.
    const r = await read(p, contract, 'ownerOf', [tokenId], block);
    const owner = r ? String(r[0]).toLowerCase() : null;
    return owner && own.includes(owner) ? [{ owner, balance: 1n }] : [];
  }
  const out: Holding[] = [];
  for (let i = 0; i < asked.length; i += 5) {
    const some = await Promise.all(
      asked.slice(i, i + 5).map(async (owner) => {
        const one = readerFor(n, STALL_MS);
        try {
          const r = await read(one, contract, 'balanceOf', [owner, tokenId], block);
          return r && { owner, balance: r[0] as bigint };
        } finally {
          one.destroy();
        }
      }),
    );
    for (const h of some) {
      if (!h) return null;
      if (h.balance > 0n) out.push(h);
    }
  }
  return out;
};

/** The metadata URI; an ERC-1155's `{id}` is the ID in 64 hex digits. Null: none. */
const uriOf = async (p: Reader, contract: string, standard: Standard, tokenId: bigint, block?: number): Promise<string | null> => {
  const r = await read(p, contract, standard === 'erc721' ? 'tokenURI' : 'uri', [tokenId], block);
  const u = r ? String(r[0]).trim() : '';
  if (!u) return null;
  return standard === 'erc1155' ? u.replace(/\{id\}/gi, tokenId.toString(16).padStart(64, '0')) : u;
};

/** `v` for a person, rounded up to 3 digits that say something. */
const about = (v: bigint, decimals: number): string => {
  const step = 10n ** BigInt(Math.max(v.toString().length - 3, 0));
  return formatUnits(((v + step - 1n) / step) * step, decimals).replace(/\.0$/, '');
};

const key = (x: { chainId: number; contract: string; tokenId: string }): string => `${x.chainId}:${x.contract}:${x.tokenId}`;

export const createNfts = ({
  networks,
  accounts,
  sites,
  send,
  transport,
  ipfsGateway = IPFS_GATEWAY,
  metadataPerRefresh = 5,
  retryMs = 15_000,
}: {
  networks: Store<NetworksState>;
  accounts: Pick<AccountsService, 'getState' | 'subscribe' | 'signer'>;
  /** The sites' addresses hold NFTs too, and send them. */
  sites: Pick<SitesService, 'getState' | 'subscribe' | 'signerAt'>;
  /** The sends: a confirmed NFT send refreshes the list, and a site's transaction can bring NFTs. */
  send: Pick<SendService, 'getState' | 'subscribe' | 'takeLogs'>;
  transport: Pick<TransportService, 'fetchBytes'>;
  /** Where `ipfs://` URIs are read: a gateway URL that ends in `/ipfs/`. */
  ipfsGateway?: string;
  /** Metadata documents that one refresh reads again, at most. */
  metadataPerRefresh?: number;
  /** What an RPC could not answer, or did not have yet, is read again after this long, then after twice as long, `RETRIES` times. */
  retryMs?: number;
}): NftsService => {
  let state: NftsState = { phase: 'locked', nfts: [], refreshing: false, error: null };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<NftsState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };

  /**
   * `refreshed`: the refresh of this unlock ran; `confirmed`: the NFT sends seen confirmed; `sendSeen`:
   * the send list was read once; `testnets`: the testnet setting at the last look (a change to on
   * reads the testnets' NFTs). `all`: the next run reads every NFT of the list. `read`: the sites'
   * transactions whose receipts were read; `failed`: the ones that did not come (asked again
   * after a while, `tries` times so far, and at a refresh); `behind`: a refresh left out a network
   * whose RPC was behind, or an NFT that it could not read; `unnamed`: the NFTs of `UNNAMED_KEY`. By NFT (`chainId:contract:id`): `rev`, its writes and hides so far (a
   * read that a newer write or a hide passed is not written); `tried`, when its metadata last failed
   * (0: never; in the database as a negative `fetched_at`).
   */
  type Session = {
    db: SharedSql;
    hidden: Set<string>;
    refreshed: boolean;
    confirmed: Set<string>;
    sendSeen: boolean;
    testnets: boolean | null;
    all: boolean;
    read: Set<string>;
    failed: Set<string>;
    unnamed: Set<string>;
    behind: boolean;
    tries: number;
    retry: ReturnType<typeof setTimeout> | undefined;
    offs: Array<() => void>;
    rev: Map<string, number>;
    tried: Map<string, number>;
  };
  let session: Session | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  let working: Promise<void> | null = null;
  let again = false;

  /** The addresses that hold NFTs are known: before, a read would find no holder, and take the NFTs off the list. */
  const ready = (): boolean => state.phase === 'ready' && accounts.getState().phase === 'ready' && sites.getState().phase === 'ready';

  /** Every public address of the wallet, lower case: the live accounts, index 0 when the book does not list it (as the public balances), and the sites'. */
  const ownAddresses = (): string[] => {
    const book = accounts.getState().accounts;
    const out = new Set(book.filter((a) => !a.archived).map((a) => a.address.toLowerCase()));
    if (!book.some((a) => a.index === 0)) out.add(accounts.signer(0).address.toLowerCase());
    for (const x of sites.getState().sites) out.add(x.address);
    return [...out];
  };

  /** The addresses to ask for an NFT of the list: its holders, and the wallet's addresses that a send of the user gave it to. */
  const askedFor = (x: { chainId: number; contract: string; tokenId: string }, own: string[]): string[] => {
    const out = new Set(state.nfts.filter((y) => key(y) === key(x)).map((y) => y.owner));
    for (const t of send.getState().transactions) {
      if (t.kind === 'nft' && t.status === 'confirmed' && t.chainId === x.chainId && t.token?.toLowerCase() === x.contract && t.tokenId === x.tokenId && t.to) out.add(t.to.toLowerCase());
    }
    return [...out].filter((a) => own.includes(a));
  };

  /** Runs a change on the database that is open now, after the changes before it. */
  const change = <T>(s: Session, job: () => Promise<T>): Promise<T> => {
    const done = queue.then(() => {
      if (session !== s || state.phase !== 'ready') throw new Error('The NFT list is not open.');
      return job();
    });
    queue = done.catch(() => {});
    return done;
  };

  /**
   * The metadata at `uri`; null when it did not come (the network, its server: try again later). A
   * document that is not JSON, or has no name or image that the wallet reads, gives nulls.
   */
  const metadataAt = async (uri: string): Promise<Meta | null> => {
    const url = resolveUri(uri, ipfsGateway);
    if (!url) return NONE;
    let text: string | null;
    if (url.startsWith('data:')) text = url.length <= META_BYTES * 2 ? dataText(url) : null;
    else {
      try {
        const res = await transport.fetchBytes(url, META_BYTES);
        if (res.status < 200 || res.status > 299) return null;
        text = toUtf8String(res.bytes);
      } catch {
        return null;
      }
    }
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(text ?? '') as Record<string, unknown>;
      if (!j || typeof j !== 'object') return NONE;
    } catch {
      return NONE;
    }
    const raw = typeof j.image === 'string' ? j.image : typeof j.image_url === 'string' ? j.image_url : null;
    let image = raw ? resolveUri(raw, ipfsGateway) : null;
    if (image?.startsWith('data:') && !/^data:image\/[a-z0-9.+-]+[;,]/i.test(image)) image = null;
    // An image in the document itself (on-chain NFTs): SVG text.
    if (!image && typeof j.image_data === 'string' && /^\s*<svg[\s>]/i.test(j.image_data)) image = `data:image/svg+xml;base64,${encodeBase64(toUtf8Bytes(j.image_data))}`;
    return { name: clean(j.name, 100), image };
  };

  /** Reads an NFT on its chain: null when the contract is no ERC-721 or ERC-1155. The metadata only when an address holds it (null: it did not come). */
  const readNft = async (n: NetworkInfo, contract: string, tokenId: bigint, own: string[], asked: string[], block?: number) => {
    const p = providerFor(n);
    try {
      const standard = await standardOf(p, contract, block);
      if (!standard) return null;
      const [holdings, collection, uri] = await Promise.all([
        holdingsOf(n, p, contract, standard, tokenId, own, asked, block),
        read(p, contract, 'name', [], block).then((r) => (r ? clean(r[0], 64) : null)),
        uriOf(p, contract, standard, tokenId, block),
      ]);
      if (!holdings) return null;
      const meta = holdings.length && uri ? await metadataAt(uri) : NONE;
      return { standard, holdings, collection, meta };
    } finally {
      p.destroy();
    }
  };

  /**
   * Writes who holds the NFT now (none: it goes); `meta` null keeps the rows' metadata, or marks it as
   * not come for a new row. In the queue. `rev`: the NFT's revision when the read started; a write or a
   * hide since then, or a hide before it, drops this one (none: the user's `add`, which always writes).
   * `tried`: its metadata failed now.
   */
  const save = async (
    s: Session,
    x: { chainId: number; contract: string; tokenId: string; standard: Standard; collection: string | null },
    holdings: Holding[],
    meta: Meta | null,
    o: { rev?: number; tried?: number } = {},
  ): Promise<void> => {
    const k = key(x);
    if (o.rev !== undefined && ((s.rev.get(k) ?? 0) !== o.rev || s.hidden.has(k))) return;
    const old = state.nfts.filter((y) => key(y) === key(x));
    const kept = meta ?? (old[0]?.metadata ? { name: old[0].name, image: old[0].image } : null);
    const rows: Nft[] = holdings.map((h) => ({
      chainId: x.chainId,
      contract: x.contract,
      tokenId: x.tokenId,
      standard: x.standard,
      owner: h.owner,
      balance: h.balance.toString(),
      name: kept ? kept.name : (old[0]?.name ?? null),
      collection: x.collection,
      image: kept ? kept.image : (old[0]?.image ?? null),
      metadata: kept !== null,
    }));
    const tried = o.tried ?? s.tried.get(k) ?? 0;
    await s.db.transaction(async (tx) => {
      const owners = holdings.map((h) => h.owner);
      await tx.run(
        `DELETE FROM nfts WHERE chain_id = ? AND contract = ? AND token_id = ?${owners.length ? ` AND wallet_address NOT IN (${owners.map(() => '?').join(', ')})` : ''}`,
        [x.chainId, x.contract, x.tokenId, ...owners],
      );
      // An upsert: the row keeps its place (rowid) in the list.
      for (const r of rows) {
        await tx.run(
          `INSERT INTO nfts (chain_id, contract, token_id, wallet_address, standard, name, image_url, collection, balance, fetched_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (chain_id, contract, token_id, wallet_address) DO UPDATE SET
             standard = excluded.standard, name = excluded.name, image_url = excluded.image_url,
             collection = excluded.collection, balance = excluded.balance, fetched_at = excluded.fetched_at`,
          [r.chainId, r.contract, r.tokenId, r.owner, r.standard, r.name, r.image, r.collection, r.balance, r.metadata ? Date.now() : tried ? -tried : 0],
        );
      }
    });
    // After the write: a write that failed passes no read by (the queue keeps others out while it runs).
    s.rev.set(k, (s.rev.get(k) ?? 0) + 1);
    if (rows[0]?.metadata) s.tried.delete(k);
    else s.tried.set(k, tried);
    if (session !== s) return;
    // At the place of its first entry; a new one at the end.
    const before = state.nfts;
    const at = before.findIndex((y) => key(y) === key(x));
    const others = before.filter((y) => key(y) !== key(x));
    const i = at < 0 ? others.length : before.slice(0, at).filter((y) => key(y) !== key(x)).length;
    set({ nfts: [...others.slice(0, i), ...rows, ...others.slice(i)] });
  };

  /** Adds an NFT to the ones with no checked name, or takes it off. In the queue. */
  const setUnnamed = async (s: Session, k: string, on: boolean): Promise<void> => {
    if (s.unnamed.has(k) === on) return;
    const next = new Set(s.unnamed);
    if (on) next.add(k);
    else next.delete(k);
    await setMeta(s.db, UNNAMED_KEY, JSON.stringify([...next]));
    s.unnamed = next;
  };

  /** A metadata retry that failed before the metadata (on the chain): its turn goes to the end. */
  const triedNow = (s: Session, x: Nft): Promise<void> =>
    change(s, async () => {
      const now = Date.now();
      await s.db.run('UPDATE nfts SET fetched_at = ? WHERE chain_id = ? AND contract = ? AND token_id = ? AND fetched_at <= 0', [-now, x.chainId, x.contract, x.tokenId]);
      if (!state.nfts.some((y) => key(y) === key(x) && y.metadata)) s.tried.set(key(x), now);
    }).catch(() => {});

  /**
   * The network's last block, to read at: with "latest", an RPC that is behind answers with an old
   * state, and says nothing of it. Null: the RPC does not have block `least` yet.
   */
  const headOf = async (n: NetworkInfo, least: number): Promise<number | null> => {
    const p = providerFor(n);
    try {
      const head = await p.getBlockNumber();
      return head < least ? null : head;
    } finally {
      p.destroy();
    }
  };

  /** The last block that a transaction of the wallet is in, of the ones that confirmed a moment ago. */
  const lastBlock = (chainId: number): number =>
    Math.max(0, ...send.getState().transactions.filter((t) => t.chainId === chainId && (t.confirmedAt ?? 0) > Date.now() - BEHIND_MS).map((t) => t.blockNumber ?? 0));

  const refreshAll = async (s: Session): Promise<void> => {
    set({ refreshing: true });
    s.behind = false;
    const heads = new Map<number, Promise<number | null>>();
    const groups = new Map<string, Nft>();
    for (const x of state.nfts) if (!groups.has(key(x))) groups.set(key(x), x);
    const list = [...groups.values()];
    // A hidden testnet is not read: its NFTs stay as they were until it shows again.
    const shown = shownNetworks(networks.getState());
    const listed = (x: Nft) => shown.some((m) => m.chainId === x.chainId);
    // The metadata to read again: the oldest tries first (never tried: first of all), of the networks
    // in the list, so that a server or an RPC that is always down does not hold up the rest, in this
    // unlock or the next. A try that fails on the chain counts too.
    const retry = new Set(
      list
        .filter((x) => !x.metadata && listed(x))
        .sort((a, b) => (s.tried.get(key(a)) ?? 0) - (s.tried.get(key(b)) ?? 0))
        .slice(0, metadataPerRefresh)
        .map(key),
    );
    // ponytail: 5 at a time, every NFT at each refresh; read only the ones that show if a long list is slow.
    for (let i = 0; i < list.length; i += 5) {
      if (session !== s) return;
      await Promise.all(
        list.slice(i, i + 5).map(async (x) => {
          // Each time: the user can turn test networks off while the refresh runs.
          const n = shownNetworks(networks.getState()).find((m) => m.chainId === x.chainId);
          if (!n) return;
          const p = providerFor(n);
          const rev = s.rev.get(key(x)) ?? 0;
          let block: number | null = null;
          try {
            const asking = heads.get(n.chainId) ?? headOf(n, lastBlock(n.chainId));
            heads.set(n.chainId, asking);
            block = await asking;
            // Before the wallet's own last transaction there: an NFT that it brought would leave the list.
            if (block === null) {
              s.behind = true;
              return;
            }
            const holdings = await holdingsOf(n, p, x.contract, x.standard, BigInt(x.tokenId), ownAddresses(), askedFor(x, ownAddresses()), block);
            // A contract that stopped answering as an NFT: its entries stay as they were.
            if (!holdings) {
              if (retry.has(key(x))) await triedNow(s, x);
              return;
            }
            let meta: Meta | null = null;
            let tried: number | undefined;
            // Turned off during the read: no metadata read.
            const stillShown = shownNetworks(networks.getState()).some((m) => m.chainId === x.chainId);
            if (holdings.length && retry.has(key(x)) && stillShown) {
              const uri = await uriOf(p, x.contract, x.standard, BigInt(x.tokenId), block);
              meta = uri ? await metadataAt(uri) : NONE;
              if (!meta) tried = Date.now();
            }
            await change(s, async () => {
              if ((s.rev.get(key(x)) ?? 0) !== rev) return;
              // The name of one that a receipt brought came only now: an ad goes, as it would have then.
              const ad = !!meta && s.unnamed.has(key(x)) && looksLikeAd(`${x.collection ?? ''} ${meta.name ?? ''}`);
              await save(s, x, ad ? [] : holdings, meta, { rev, tried });
              if (meta || !holdings.length) await setUnnamed(s, key(x), false);
            });
          } catch {
            // The network: the entries stay, and the next refresh asks again. Soon, when the RPC does answer
            // (its last block): another node behind it does not have that block yet.
            if (block !== null) s.behind = true;
            if (retry.has(key(x))) await triedNow(s, x);
          } finally {
            p.destroy();
          }
        }),
      );
    }
  };

  /** The sites' confirmed transactions to read: not read yet, on a network that shows. The oldest first. */
  const unread = (s: Session): TxRecord[] => {
    if (send.getState().phase !== 'ready' || networks.getState().phase !== 'ready') return [];
    const shown = shownNetworks(networks.getState());
    return send
      .getState()
      .transactions.filter((t) => t.kind === 'site' && t.status === 'confirmed' && t.hash && !s.read.has(t.id) && !s.failed.has(t.id) && shown.some((n) => n.chainId === t.chainId))
      .sort((a, b) => a.submittedAt - b.submittedAt);
  };

  /**
   * The NFTs that one of the sites' transactions moved to or from the wallet's addresses. False: the
   * network did not answer, or its RPC does not have the transaction's block yet.
   */
  const readReceipt = async (s: Session, t: TxRecord): Promise<boolean> => {
    const n = networks.getState().networks.find((m) => m.chainId === t.chainId);
    if (!n) return false;
    let logs = send.takeLogs(t.id);
    if (!logs) {
      // From before this unlock. A provider of its own: ethers puts one provider's requests in one HTTP request.
      const p = providerFor(n);
      try {
        logs = (await p.getTransactionReceipt(t.hash!))?.logs ?? null;
      } catch {
        return false;
      } finally {
        p.destroy();
      }
      if (!logs) return false;
    }
    const own = ownAddresses();
    /** By NFT: the wallet's addresses that it left or came to. */
    const moved = new Map<string, { contract: string; tokenId: string; at: Set<string>; came: boolean }>();
    for (const m of logs.flatMap(nftMoves)) {
      const at = [m.from, m.to].filter((a) => own.includes(a));
      if (!at.length) continue;
      const k = `${m.contract}:${m.tokenId}`;
      const x = moved.get(k) ?? { contract: m.contract, tokenId: m.tokenId, at: new Set<string>(), came: false };
      for (const a of at) x.at.add(a);
      x.came ||= own.includes(m.to);
      moved.set(k, x);
    }
    const onList = (x: { contract: string; tokenId: string }): Nft | undefined => state.nfts.find((y) => key(y) === key({ chainId: t.chainId, ...x }));
    const known = [...moved.values()].filter(onList);
    const fresh = [...moved.values()].filter((x) => x.came && !onList(x) && !s.hidden.has(key({ chainId: t.chainId, ...x }))).slice(0, PER_RECEIPT);
    const list = [...known, ...fresh];
    if (!list.length) return session === s;
    // Not before a newer transaction either: its receipt can be read already, and this would undo what it brought.
    const block = await headOf(n, Math.max(t.blockNumber ?? 0, lastBlock(t.chainId))).catch(() => null);
    if (block === null) return false;
    let ok = true;
    for (let i = 0; i < list.length; i += 5) {
      if (session !== s) return false;
      const saves = await Promise.all(
        list.slice(i, i + 5).map(async ({ contract, tokenId, at }): Promise<(() => Promise<void>) | undefined> => {
          const id = { chainId: t.chainId, contract, tokenId };
          const rev = s.rev.get(key(id)) ?? 0;
          const asked = [...new Set([...askedFor(id, own), ...at])];
          try {
            const old = onList(id);
            if (old) {
              const p = providerFor(n);
              try {
                const holdings = await holdingsOf(n, p, contract, old.standard, BigInt(tokenId), own, asked, block);
                return holdings ? () => save(s, { ...id, standard: old.standard, collection: old.collection }, holdings, null, { rev }) : undefined;
              } finally {
                p.destroy();
              }
            }
            const r = await readNft(n, contract, BigInt(tokenId), own, asked, block);
            // No NFT contract, not held now (sent on, or a log that lied), or an ad: nothing to keep.
            if (!r?.holdings.length || looksLikeAd(`${r.collection ?? ''} ${r.meta?.name ?? ''}`)) return undefined;
            // With no metadata yet it shows as it is, and a refresh asks for it again, and checks its name then.
            return async () => {
              // The user added or hid it since: `save` writes nothing.
              if ((s.rev.get(key(id)) ?? 0) !== rev || s.hidden.has(key(id))) return;
              if (!r.meta) await setUnnamed(s, key(id), true);
              await save(s, { ...id, standard: r.standard, collection: r.collection }, r.holdings, r.meta, r.meta ? { rev } : { rev, tried: Date.now() });
            };
          } catch {
            ok = false;
            return undefined;
          }
        }),
      );
      // In the order of the logs, not of the answers.
      for (const write of saves) if (write) await change(s, write).catch(() => void (ok = false));
    }
    return ok && session === s;
  };

  const readReceipts = async (s: Session): Promise<void> => {
    for (let t = unread(s)[0]; t && session === s; t = unread(s)[0]) {
      const done = await readReceipt(s, t);
      if (session !== s) return;
      if (!done) {
        s.failed.add(t.id);
        continue;
      }
      s.read.add(t.id);
      const read = [...s.read];
      await change(s, () => setMeta(s.db, READ_KEY, JSON.stringify(read))).catch(() => {});
    }
  };

  /** Another run after a while for what an RPC did not have or did not answer: longer each time, and not for ever. */
  const retryLater = (s: Session): void => {
    clearTimeout(s.retry);
    if ((!s.failed.size && !s.behind) || s.tries >= RETRIES) return;
    s.retry = setTimeout(() => {
      if (session !== s) return;
      s.failed.clear();
      s.all ||= s.behind;
      void work(s).catch(() => {});
    }, retryMs * 2 ** s.tries++);
  };

  /** One run at a time, so that an old read of an NFT does not write over a newer one. */
  const work = (s: Session): Promise<void> => {
    if (working) {
      again = true;
      return working;
    }
    working = (async () => {
      // After `working` is set: a run that ends at once would else leave it set for good.
      await null;
      try {
        do {
          again = false;
          if (!ready()) break;
          if (s.all) {
            s.all = false;
            await refreshAll(s);
          }
          if (session === s) await readReceipts(s);
        } while (again && session === s);
        if (session === s) retryLater(s);
      } finally {
        working = null;
        if (session === s && state.refreshing) set({ refreshing: false });
        // An unlock came while the old session's run ended: its own run was held back.
        if (session && session !== s) void work(session).catch(() => {});
      }
    })();
    return working;
  };

  const refresh = (): Promise<void> => {
    const s = session;
    if (!s) return Promise.reject(new Error('Unlock the wallet first.'));
    s.all = true;
    s.failed.clear();
    s.tries = 0;
    return work(s);
  };

  /** Once the networks and the addresses are read: a refresh. Later, at each NFT send and each site's transaction that confirms. */
  const follow = (s: Session) => () => {
    if (session !== s || !ready()) return;
    let go = false;
    const nets = networks.getState();
    if (!s.refreshed && nets.phase === 'ready') {
      s.refreshed = true;
      go = true;
    }
    if (nets.phase === 'ready') {
      // Test networks on again: their NFTs were not read while they were off.
      if (s.testnets === false && nets.showTestnets) go = true;
      s.testnets = nets.showTestnets;
    }
    if (send.getState().phase === 'ready') {
      const fresh = send.getState().transactions.filter((t) => t.kind === 'nft' && t.status === 'confirmed' && !s.confirmed.has(t.id));
      for (const t of fresh) s.confirmed.add(t.id);
      // The ones confirmed before this unlock are not news.
      if (s.sendSeen && fresh.length) go = true;
      s.sendSeen = true;
    }
    if (go) void refresh().catch(() => {});
    else if (unread(s).length) {
      // A new transaction: what waits gets its tries again.
      s.tries = 0;
      void work(s).catch(() => {});
    }
  };

  /** A `meta` value that is a list of texts; an empty one when it is not. */
  const listAt = async (db: SharedSql, name: string): Promise<Set<string>> => {
    try {
      const list: unknown = JSON.parse((await getMeta(db, name)) ?? '[]');
      return new Set(Array.isArray(list) ? list.filter((h): h is string => typeof h === 'string') : []);
    } catch {
      return new Set();
    }
  };

  const saveHidden = (tx: Parameters<typeof setMeta>[0], hidden: Set<string>) => setMeta(tx, HIDDEN_KEY, JSON.stringify([...hidden]));

  return {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: (db) => {
      const s: Session = { db, hidden: new Set(), refreshed: false, confirmed: new Set(), sendSeen: false, testnets: null, all: false, read: new Set(), failed: new Set(), unnamed: new Set(), behind: false, tries: 0, retry: undefined, offs: [], rev: new Map(), tried: new Map() };
      session = s;
      set({ phase: 'opening', nfts: [], refreshing: false, error: null });
      const done = queue.then(async () => {
        if (session !== s) return;
        try {
          const rows = await db.all<{
            chain_id: number;
            contract: string;
            token_id: string;
            wallet_address: string;
            standard: Standard;
            name: string | null;
            image_url: string | null;
            collection: string | null;
            balance: string;
            fetched_at: number;
          }>('SELECT chain_id, contract, token_id, wallet_address, standard, name, image_url, collection, balance, fetched_at FROM nfts ORDER BY rowid');
          const [hidden, seen, unnamed] = [await listAt(db, HIDDEN_KEY), await listAt(db, READ_KEY), await listAt(db, UNNAMED_KEY)];
          if (session !== s) return;
          s.hidden = hidden;
          s.read = seen;
          s.unnamed = unnamed;
          for (const r of rows) if (r.fetched_at <= 0) s.tried.set(`${r.chain_id}:${r.contract}:${r.token_id}`, -r.fetched_at);
          set({
            phase: 'ready',
            nfts: rows.map((r) => ({
              chainId: r.chain_id,
              contract: r.contract,
              tokenId: r.token_id,
              standard: r.standard,
              owner: r.wallet_address,
              balance: r.balance,
              name: r.name,
              collection: r.collection,
              image: r.image_url,
              metadata: r.fetched_at > 0,
            })),
          });
          s.offs = [networks, accounts, sites, send].map((x) => x.subscribe(follow(s)));
          follow(s)();
        } catch (e) {
          if (session === s) set({ phase: 'error', error: `The NFT list did not open: ${e instanceof Error ? e.message : String(e)}` });
        }
      });
      queue = done;
      return done;
    },
    close: () => {
      for (const off of session?.offs ?? []) off();
      clearTimeout(session?.retry);
      session = null;
      again = false;
      set({ phase: 'locked', nfts: [], refreshing: false, error: null });
      return Promise.all([queue, working?.catch(() => {})]).then(() => {});
    },

    add: async (chainId, input, idInput) => {
      const s = session;
      if (!s || state.phase !== 'ready') throw new Error('Unlock the wallet first.');
      if (!ready()) throw new Error("The wallet's addresses are not open yet. Try again.");
      const n = networks.getState().networks.find((m) => m.chainId === chainId);
      if (!n) throw new Error('That network is not in the list.');
      let contract: string;
      try {
        contract = getAddress(input.trim()).toLowerCase();
      } catch {
        throw new Error('That is not a valid contract address.');
      }
      const t = idInput.trim();
      if (!/^\d+$/.test(t) || BigInt(t) >= 2n ** 256n) throw new Error('The token ID must be a whole number.');
      const tokenId = BigInt(t).toString();
      let r: Awaited<ReturnType<typeof readNft>>;
      try {
        r = await readNft(n, contract, BigInt(tokenId), ownAddresses(), ownAddresses());
      } catch {
        throw new Error('The network did not answer. Try again.');
      }
      if (!r) throw new Error(`That address is not an ERC-721 or ERC-1155 contract on ${n.shortName}.`);
      const { standard, holdings, collection, meta } = r;
      if (!holdings.length) throw new Error("None of the wallet's addresses holds that NFT.");
      const x = { chainId, contract, tokenId, standard, collection };
      await change(s, async () => {
        await save(s, x, holdings, meta, meta ? {} : { tried: Date.now() });
        // The user wants this one, whatever its name says.
        await setUnnamed(s, key(x), false);
        const hidden = new Set(s.hidden);
        if (hidden.delete(key(x))) {
          await saveHidden(s.db, hidden);
          s.hidden = hidden;
        }
      });
      return state.nfts.filter((y) => key(y) === key(x));
    },

    hide: (chainId, input, tokenId) => {
      const s = session;
      if (!s) return Promise.reject(new Error('Unlock the wallet first.'));
      return change(s, async () => {
        const x = { chainId, contract: input.trim().toLowerCase(), tokenId: tokenId.trim() };
        const hidden = new Set(s.hidden).add(key(x));
        await s.db.transaction(async (tx) => {
          await tx.run('DELETE FROM nfts WHERE chain_id = ? AND contract = ? AND token_id = ?', [x.chainId, x.contract, x.tokenId]);
          await saveHidden(tx, hidden);
        });
        // After the write: a read that started before the hide is not written; a hide that failed changes nothing.
        s.rev.set(key(x), (s.rev.get(key(x)) ?? 0) + 1);
        s.hidden = hidden;
        if (session === s) set({ nfts: state.nfts.filter((y) => key(y) !== key(x)) });
      });
    },

    refresh,

    preview: async (d) => {
      if (networks.getState().phase !== 'ready') throw new SendError('The network list is not open yet.', 'invalid');
      if (state.phase !== 'ready') throw new SendError('The NFT list is not open yet.', 'invalid');
      const n = networks.getState().networks.find((m) => m.key === d.network);
      if (!n) throw new SendError('That network is not in the list.', 'invalid');
      let to: string;
      try {
        to = getAddress(d.to.trim());
      } catch {
        throw new SendError('That is not a valid address.', 'invalid');
      }
      // A site's address: only the user sends from it here, also after a disconnect. The site is not told.
      let fromAddress: string;
      try {
        fromAddress = (typeof d.from === 'string' ? sites.signerAt(d.from) : accounts.signer(d.from)).address;
      } catch (e) {
        throw new SendError(e instanceof Error ? e.message : String(e), 'invalid');
      }
      if (to === fromAddress) throw new SendError('That is the address that holds it. Give another address.', 'invalid');
      const contract = d.contract.trim().toLowerCase();
      const nft = state.nfts.find((x) => x.chainId === n.chainId && x.contract === contract && x.tokenId === d.tokenId.trim() && x.owner === fromAddress.toLowerCase());
      if (!nft) throw new SendError('That address does not hold that NFT.', 'invalid');
      let amount = 1n;
      if (nft.standard === 'erc1155') {
        const t = (d.amount ?? '1').trim();
        if (!/^\d+$/.test(t) || BigInt(t) === 0n) throw new SendError('Enter a whole number, more than zero.', 'invalid');
        amount = BigInt(t);
        if (amount > BigInt(nft.balance)) throw new SendError(`The address holds ${nft.balance} of it.`, 'insufficient-funds');
      }
      // The safe transfers: a receiver that is a contract must take NFTs, or the estimate fails (an NFT sent to a contract that cannot move it is lost).
      const data =
        nft.standard === 'erc721'
          ? NFT.encodeFunctionData('safeTransferFrom(address,address,uint256)', [fromAddress, to, BigInt(nft.tokenId)])
          : NFT.encodeFunctionData('safeTransferFrom(address,address,uint256,uint256,bytes)', [fromAddress, to, BigInt(nft.tokenId), amount, '0x']);
      const provider = providerFor(n);
      try {
        const [{ maxFeePerGas, maxPriorityFeePerGas, gasPrice }, estimate, balance] = await Promise.all([
          fees(provider),
          provider.estimateGas({ from: fromAddress, to: contract, data }),
          provider.getBalance(fromAddress),
        ]);
        // 20% more, as a payment's: too low a limit fails and still costs the fee.
        const gasLimit = (estimate * 120n) / 100n;
        const maxFee = gasLimit * (maxFeePerGas ?? gasPrice!);
        const { symbol, decimals } = n.nativeCurrency;
        if (balance < maxFee) throw new SendError(`There is not enough ${symbol} to pay the network fee: this address needs about ${about(maxFee - balance, decimals)} ${symbol} more.`, 'insufficient-funds');
        return {
          kind: 'nft',
          network: n.key,
          chainId: n.chainId,
          from: typeof d.from === 'string' ? 'site' : d.from,
          fromAddress: fromAddress.toLowerCase(),
          to,
          token: contract,
          symbol: (nft.collection ?? nft.name ?? 'NFT').slice(0, 32),
          builtIn: false,
          decimals: 0,
          amount: amount.toString(),
          gasLimit: gasLimit.toString(),
          maxFeePerGas: maxFeePerGas?.toString() ?? null,
          maxPriorityFeePerGas: maxPriorityFeePerGas?.toString() ?? null,
          gasPrice: gasPrice?.toString() ?? null,
          maxFee: maxFee.toString(),
          call: { to: getAddress(contract), data, value: '0' },
          railgunFee: null,
          spend: null,
          tokenId: nft.tokenId,
        };
      } catch (e) {
        throw mapError(e);
      } finally {
        provider.destroy();
      }
    },
  };
};
