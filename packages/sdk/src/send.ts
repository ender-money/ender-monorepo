import { Interface, JsonRpcProvider, Transaction, formatUnits, getAddress, hexlify, isError, parseUnits, randomBytes, type AbstractProvider, type Log, type TransactionReceipt } from 'ethers';

import type { AccountsService } from './accounts';
import type { SharedSql } from './db';
import { nativeAsset, type NetworkInfo, type NetworksState } from './networks';
import type { Store } from './ports';
import { delegationOf } from './eip7702';
import { createTurns, type Known, type Nonces } from './nonces';
import { providerFor } from './rpc';
import type { WalletService } from './session';
import type { SitesService } from './sites';
import type { Arrival } from './swap-router';
import type { TokensState } from './tokens';

/** A payment from one of the wallet's public addresses. The asset that the user picks gives its network. */
export type SendDraft = {
  /** The network's key. */
  network: string;
  /** The HD index of the address that pays. */
  from: number;
  to: string;
  /** Lower case; null for the native currency. */
  token: string | null;
  /** In whole tokens, as the user types it: "0.5". */
  amount: string;
};

/**
 * What the user confirms, and what `send` signs: the same gas limit and fees. Plain JSON, so that it
 * can cross a Chrome port. Amounts are base units.
 */
export type SendPreview = {
  /**
   * `send`: a payment. `approve`: lets RAILGUN move the token, before a shield. `shield`: make
   * private. `unshield`: make public, to `to`. `transfer`: a private send, to the 0zk address `to`.
   * `swap`: a private swap, which runs at the wallet's one-time address `to`. `recover`: money that came
   * back to the used one-time address `to` goes to the private balance. `public-swap`: a swap on Uniswap's
   * router `to`, from the public address (`swap` has its quote). `batch`: calls that the address
   * makes at once, through its own EIP-7702 account (`to` is the address). `nft`: an NFT's send
   * (`token` is its contract, `tokenId` its ID, `amount` how many; `decimals` 0).
   */
  kind: 'send' | 'approve' | 'shield' | 'unshield' | 'transfer' | 'swap' | 'recover' | 'public-swap' | 'batch' | 'nft';
  network: string;
  chainId: number;
  /**
   * The HD index of the public address that pays the gas; `site`: the address of a site (`fromAddress`);
   * `sponsor` or `broadcaster`: another sends a private spend and pays its gas.
   */
  from: number | 'site' | 'sponsor' | 'broadcaster';
  /** Lower case. Null when the sponsor or a broadcaster sends it. */
  fromAddress: string | null;
  /** Checksummed. The receiver of a payment; the RAILGUN contract of an approve or a shield. */
  to: string;
  token: string | null;
  symbol: string;
  /** False for user-added tokens and custom native units. A symbol alone cannot identify them. */
  builtIn: boolean;
  decimals: number;
  amount: string;
  /** An approve: the transactions that are left for what it allows, this one too (a reset to 0, the approves, then the shield or the swap). */
  left?: number;
  gasLimit: string;
  /**
   * EIP-1559 fees. Null on a chain with no base fee: then `gasPrice`, and a legacy transaction. A
   * sponsored spend has `gasPrice` only: the proof commits to it as the least gas price.
   */
  maxFeePerGas: string | null;
  maxPriorityFeePerGas: string | null;
  gasPrice: string | null;
  /** `gasLimit` × (`maxFeePerGas` or `gasPrice`): the most that the fee can be, in wei. 0 when the sponsor pays. */
  maxFee: string;
  /**
   * The transaction to sign, when it is not a payment of `amount` to `to`. `value` is in wei. With
   * `authorizationList`, an EIP-7702 transaction (type 4).
   */
  call: {
    to: string;
    data: string;
    value: string;
    authorizationList?: { address: string; nonce: string; chainId: string; r: string; s: string; yParity: number }[];
    /**
     * A batch (`batch`): the address delegates to this contract in the same transaction (EIP-7702).
     * The send signs the authorization with the transaction's nonce + 1, once it knows the nonce:
     * signed earlier, another transaction first would make the chain skip it, and the batch would
     * call an address with no code, which does nothing.
     */
    delegateTo?: string;
  } | null;
  /** A shield, an unshield or a recovery: RAILGUN's fee, in base units of the token; the receiver gets `amount` less it. */
  railgunFee: string | null;
  /**
   * A spend, or a recovery: the token that leaves the private balance, or comes back to it (the wrapped
   * token for the native currency), the one-time address where it runs (lower case; none for a
   * private send, or a spend through a broadcaster), RAILGUN's gas estimate, and
   * the unlock that made the preview: a preview from an earlier unlock is not sent. The call comes
   * from the proof, at the send.
   */
  spend: {
    token: string;
    oneTime?: string;
    gasEstimate: string;
    session: string;
    swap?: SwapDetails;
    /** A spend that a RAILGUN broadcaster sends (`from: 'broadcaster'`): which one, and its fee (`fee`, in base units of `tokenAddress`). */
    broadcaster?: { railgunAddress: string; tokenAddress: string; feePerUnitGas: string; feesID: string; fee: string; expiration: number };
  } | null;
  /** A public swap (`public-swap`): its quote, the least that it may give, its deadline and its call. */
  swap?: SwapDetails;
  /** An NFT's send (`nft`): its ID, in decimal. */
  tokenId?: string;
  /** A swap, and an approve before one: the token that it buys, lower case; null for the native currency. */
  buy?: string | null;
  /** A swap whose result goes to another balance than the one that pays: `private` (the wallet's private balance), or a 0x address, lower case. */
  receiver?: string;
  /** A bridge (a swap, and an approve before one): the network where its result arrives, at `receiver`. `buy` is a token of that network. */
  toChainId?: number;
};

/** A private swap's quote and calls. Amounts are base units; a call's `value` is in wei. */
export type SwapDetails = {
  /** Who gave the route: 'Uniswap', or a service of the host's `SwapRouter`. */
  service: string;
  /** Lower case; null for the native currency, which arrives as its wrapped token. */
  buy: string | null;
  buySymbol: string;
  buyDecimals: number;
  /** The quote, after RAILGUN's fee on the way out; the least that the swap may give (slippage). Before RAILGUN's fee on the way back in. */
  quote: string;
  minOut: string;
  /** Unix seconds: the router refuses the swap after this. */
  deadline: number;
  calls: { to: string; data: string; value: string }[];
  /** The tokens that go from the one-time address to the private balance, whole balances. */
  shield: string[];
  /**
   * A bridge: the key of the network where `buy` arrives, and the seconds that it takes, as the
   * service expects them. Who pays out there must give at least `minOut`; else the money comes back
   * to the address that sent it.
   */
  toNetwork?: string;
  seconds?: number;
};

/** What `submit` and `expect` record of a transaction: a preview has these fields. */
export type TrackEntry = Pick<TxRecord, 'chainId' | 'kind' | 'to' | 'token' | 'symbol' | 'decimals' | 'amount'> & Pick<TxRecord, 'buy' | 'receiver' | 'toChainId' | 'nonces'>;

/** A transaction that this wallet sent. The wallet database keeps it: no indexer knows of it. */
export type TxRecord = {
  /** `chainId:hash`; a private spend that another sent has a random text in place of the hash. */
  id: string;
  chainId: number;
  /** Null: a private spend that Ender's sponsor or a broadcaster sends, until the hash is known (`expect`). */
  hash: string | null;
  /** The address that signed, lower case; for a spend that Ender's sponsor sent, the wallet's 0zk address. */
  account: string;
  kind: string;
  /**
   * `failed`: it reverted on chain (it has a block number), or it was dropped: no receipt came while
   * it was watched, and the RPC then knew nothing of it (no block number; with no hash, the private
   * balance's scan did not find it).
   */
  status: 'pending' | 'confirmed' | 'failed';
  to: string | null;
  token: string | null;
  symbol: string;
  decimals: number;
  amount: string;
  submittedAt: number;
  confirmedAt: number | null;
  blockNumber: number | null;
  /** An NFT's send (`nft`): its ID; `token` is its contract. */
  tokenId?: string;
  /** A swap, and an approve before one: the token that it buys; null for the native currency. */
  buy?: string | null;
  /** A swap whose result went to another balance than the one that paid: `private`, or a 0x address. */
  receiver?: string;
  /** A bridge: the network of `buy` and `receiver`. `confirmed` is of the network that the money left. */
  toChainId?: number;
  /** A bridge: the end of its way (`arrivals.ts`). Not given: on its way, or not known. */
  arrival?: Arrival;
  /** A private spend that another sends (`expect`): the nullifiers of the notes that it spends, which the chain shows with its transaction. */
  nullifiers?: string[];
  /** With `nullifiers`: what the transaction makes, as in its call. Another spend of the same notes has other ones. A recovery has no nullifiers, and is found by these. */
  commitments?: string[];
  /** The nonces that it takes of its address (`nonces.ts`). Not given: another sends it, or the row is older than this field. */
  nonces?: number[];
  /** False: in a block that a reorg can still take away. The wallet looks again until the block is final. Not given: final, or not in a block. */
  final?: false;
  /** A `site` transaction that was dropped, and that the user sent again: it is the user's now. */
  byUser?: boolean;
};

export type SendState = {
  phase: 'locked' | 'opening' | 'ready' | 'error';
  /** Newest first. */
  transactions: TxRecord[];
  error: string | null;
  /** The addresses (lower case) whose next transaction waits until the last one is in a block. Not given: none. */
  waiting?: { chainId: number; account: string }[];
};

export type SendService = Store<SendState> &
  WalletService & {
    /** Checks the draft, and gets the gas and the fees. Throws a `SendError`. */
    preview(draft: SendDraft): Promise<SendPreview>;
    /**
     * Signs a preview, records it, then broadcasts it. Gives the hash. Nothing is broadcast if the
     * record fails. A `network` error after the record: the RPC did not answer, the transaction can
     * still arrive, and it shows as pending. That error has the transaction's `hash`: a host shows it
     * as a transaction that waits, not as one that failed.
     * One transaction at a time for each address on each network: this one waits until the last one is
     * in a block (`waiting` in the state), for a minute at most. Then it fails, and nothing was sent.
     */
    send(preview: SendPreview): Promise<string>;
    /**
     * Records a transaction that one of the wallet's addresses signed (a site's request, from the
     * site's own address), then broadcasts it: the same order as `send`, so a lock or a crash during
     * the broadcast does not leave it out of the history. Nothing is broadcast if the record fails.
     * Rejects, with no record, when every RPC refused it. `answered`: an RPC accepted it. False: none
     * gave a clear answer, it can still arrive, and it shows as pending. The same signed transaction
     * again (a site can ask for one with a nonce that is used) has one row: a refusal leaves that row.
     */
    submit(n: NetworkInfo, signed: string, entry: TrackEntry, account: string, source: 'site'): Promise<{ hash: string; answered: boolean }>;
    /**
     * Records a private spend or a recovery before another sends it (Ender's sponsor, a broadcaster): its hash is
     * not known until they answer, so the row keeps the spent notes' nullifiers, by which the next
     * scan of the private balance finds it, and its commitments, which tell it from another spend of
     * the same notes (a recovery has only these: the notes that it makes). It fails while the history is not open: a spend that waits is not known then. `account`: the wallet's 0zk address. Gives the row's ID.
     */
    expect(entry: TrackEntry, spent: { nullifiers: string[]; commitments: string[] }, account: string, source: 'sponsor' | 'broadcaster'): Promise<string>;
    /**
     * The end of the wait of an `expect`: its hash, which is then watched; `refused`: it was not sent,
     * and the row goes; `lost`: it did not arrive, and the row is failed. A hash also ends a row that
     * was lost or dropped, and one whose transaction reverted when this is another one: what the chain
     * shows is stronger than a wait that ended. After a lock it
     * does nothing: the row stays, and the next unlock finds its end.
     */
    settle(id: string, end: { hash: string } | 'refused' | 'lost'): Promise<void>;
    /** The nonces of every address: `site-requests.ts` sends with them too. */
    nonces: Nonces;
    /**
     * The logs of a site's transaction that confirmed in this unlock, one time: the watch has its
     * receipt, so that nobody asks for it again. Null: ask the network for the receipt.
     */
    takeLogs(id: string): readonly Log[] | null;
    /** Records the end of a bridge's way. After a lock it does nothing: the next unlock asks again. */
    arrived(id: string, arrival: Arrival): Promise<void>;
  };

export class SendError extends Error {
  constructor(
    message: string,
    readonly kind: 'invalid' | 'insufficient-funds' | 'network' | 'unknown' = 'unknown',
    /** Only a send's `network` error after the record has it: the hash of the transaction, which can still arrive. */
    readonly hash?: string,
  ) {
    super(message);
    this.name = 'SendError';
  }
}

const ERC20 = new Interface(['function transfer(address to, uint256 amount) returns (bool)']);

/** What `transactions.metadata` keeps of a row: an NFT send's ID, what a swap buys and where it goes, a private spend's nullifiers and commitments, its nonces, and whether its block is final. */
type Metadata = Pick<TxRecord, 'tokenId' | 'buy' | 'receiver' | 'toChainId' | 'arrival' | 'nullifiers' | 'commitments' | 'nonces' | 'byUser' | 'final'>;
const metadataText = ({ tokenId, buy, receiver, toChainId, arrival, nullifiers, commitments, nonces, byUser, final }: Metadata): string => JSON.stringify({ tokenId, buy, receiver, toChainId, arrival, nullifiers, commitments, nonces, byUser, final });
const metadataOf = (metadata: string): Metadata => {
  try {
    const { tokenId, buy, receiver, toChainId, arrival, nullifiers, commitments, nonces, byUser, final } = JSON.parse(metadata) as { [K in keyof Metadata]?: unknown };
    return {
      ...(typeof tokenId === 'string' ? { tokenId } : {}),
      ...(typeof buy === 'string' || buy === null ? { buy } : {}),
      ...(typeof receiver === 'string' ? { receiver } : {}),
      ...(typeof toChainId === 'number' ? { toChainId } : {}),
      ...(arrival ? { arrival: arrival as Arrival } : {}),
      ...(Array.isArray(nullifiers) ? { nullifiers: nullifiers.filter((x) => typeof x === 'string') } : {}),
      ...(Array.isArray(commitments) ? { commitments: commitments.filter((x) => typeof x === 'string') } : {}),
      ...(Array.isArray(nonces) ? { nonces: nonces.filter((x) => typeof x === 'number') } : {}),
      ...(byUser === true ? { byUser } : {}),
      ...(final === false ? { final } : {}),
    };
  } catch {
    return {};
  }
};

/** `transaction_assets.token_address` for the native currency, as in `tokens`. */
const NATIVE = 'native';

/** Parsed with the asset's own decimals: never float arithmetic on an amount. */
export const parseAmount = (input: string, decimals: number): bigint => {
  const t = input.trim();
  if (!/^(\d+\.?\d*|\.\d+)$/.test(t)) throw new SendError('Enter a valid amount.', 'invalid');
  let raw: bigint;
  try {
    raw = parseUnits(t, decimals);
  } catch {
    throw new SendError(`The amount has more than ${decimals} decimal places.`, 'invalid');
  }
  if (raw <= 0n) throw new SendError('The amount must be more than zero.', 'invalid');
  return raw;
};

/** A 0x address with its checksum. Throws a `SendError` for any other text. */
export const checksummed = (address: string): string => {
  try {
    return getAddress(address.trim());
  } catch {
    throw new SendError('That is not a valid address.', 'invalid');
  }
};

export const mapError = (e: unknown): SendError => {
  if (e instanceof SendError) return e;
  if (isError(e, 'INSUFFICIENT_FUNDS')) return new SendError('The balance cannot pay the amount and the fee.', 'insufficient-funds');
  // A transfer that reverts in the estimate almost always moves more than the balance.
  if (isError(e, 'CALL_EXCEPTION')) return new SendError('This transfer fails. Check the amount and the balance.', 'invalid');
  if (isError(e, 'NETWORK_ERROR') || isError(e, 'TIMEOUT') || isError(e, 'SERVER_ERROR')) {
    return new SendError('The network did not answer. Try again.', 'network');
  }
  // An error that is none of these (a bug, an engine's): its message, and the error itself as the cause, for a host's log.
  return Object.assign(new SendError((e instanceof Error ? e.message : String(e)).slice(0, 120)), { cause: e });
};

/** What a node says when it refuses a transaction for a reason in the transaction itself (a transaction that it cannot decode too: anvil's and reth's words, and geth's `rlp: …`). */
const REFUSALS =
  /nonce too (low|high)|insufficient funds|intrinsic gas too low|gas limit|underpriced|fee cap|max fee per gas less than|less than (the )?block base fee|tip (is )?higher than|invalid sender|(tx|transaction) type not supported|invalid chain ?id|failed to decode|rlp: /i;

/**
 * The broadcast's own answer refused the transaction for a reason in it (a used nonce, too little
 * gas or funds, too low a fee): it is not on the network. Anything else (no answer, an internal
 * error, a rate limit) may have reached the network, so the record stays.
 */
const refused = (e: unknown): boolean => {
  if (isError(e, 'INSUFFICIENT_FUNDS') || isError(e, 'NONCE_EXPIRED') || isError(e, 'REPLACEMENT_UNDERPRICED')) return true;
  const x = e as { info?: { error?: { message?: unknown } }; error?: { message?: unknown } };
  const m = x?.info?.error?.message ?? x?.error?.message;
  return typeof m === 'string' && REFUSALS.test(m);
};

/**
 * `eth_sendRawTransaction` to each RPC of the network, on its own: one RPC's refusal says nothing
 * of another's answer (a FallbackProvider throws at the first refusal, while another RPC can still
 * accept). It ends at the first RPC that accepts, which is one that answers with the transaction's
 * own hash; it rejects with every error only when each RPC has failed.
 */
const broadcast = (n: Pick<NetworkInfo, 'chainId' | 'rpcUrls'>, signed: string): Promise<void> => {
  const list = n.rpcUrls.map((u) => new JsonRpcProvider(u, n.chainId, { staticNetwork: true }));
  if (!list.length) return Promise.reject([new Error('The network has no RPC.')]);
  const hash = Transaction.from(signed).hash;
  const sends = list.map(async (p) => {
    const answer: unknown = await p.send('eth_sendRawTransaction', [signed]);
    if (typeof answer !== 'string' || answer.toLowerCase() !== hash) throw new Error('The RPC did not answer with the transaction’s hash.');
  });
  // Destroyed when every answer is in: an early destroy could cancel a request still in its batch.
  void Promise.allSettled(sends).then(() => list.forEach((p) => p.destroy()));
  return new Promise<void>((resolve, reject) => {
    const errors: unknown[] = [];
    for (const s of sends) {
      s.then(
        () => resolve(),
        (e: unknown) => {
          errors.push(e);
          if (errors.length === sends.length) reject(errors);
        },
      );
    }
  });
};

/** An authorization of a preview's call, for ethers. */
export const authorization = (a: NonNullable<NonNullable<SendPreview['call']>['authorizationList']>[number]) => ({
  address: a.address,
  nonce: BigInt(a.nonce),
  chainId: BigInt(a.chainId),
  signature: { r: a.r, s: a.s, yParity: a.yParity as 0 | 1 },
});

/** EIP-1559 fees when the chain has a base fee; a gas price, for a legacy transaction, when not. */
export const fees = async (provider: AbstractProvider) => {
  const f = await provider.getFeeData();
  if (f.maxFeePerGas != null) return { maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas ?? 0n, gasPrice: null };
  // BNB Smart Chain has EIP-1559 fees with a base fee of 0, which ethers takes for none. EIP-7702 needs them.
  if (f.gasPrice != null && (await provider.getBlock('latest'))?.baseFeePerGas === 0n) return { maxFeePerGas: f.gasPrice, maxPriorityFeePerGas: f.gasPrice, gasPrice: null };
  if (f.gasPrice != null) return { maxFeePerGas: null, maxPriorityFeePerGas: null, gasPrice: f.gasPrice };
  throw new SendError('The network did not give a gas price.', 'network');
};

/** Whether the network's RPCs know the transaction: each one asked on its own, as the broadcast sends to each. */
const knownBy = async (n: Pick<NetworkInfo, 'chainId' | 'rpcUrls'>, hash: string): Promise<Known> => {
  const list = n.rpcUrls.map((u) => new JsonRpcProvider(u, n.chainId, { staticNetwork: true }));
  try {
    const answers = await Promise.all(list.map((p) => p.getTransaction(hash).then((t): Known => (t ? 'known' : 'unknown'), (): Known => 'silent')));
    return answers.includes('known') ? 'known' : !answers.includes('unknown') ? 'silent' : answers.includes('silent') ? 'partly' : 'unknown';
  } finally {
    list.forEach((p) => p.destroy());
  }
};

/** What an RPC says of a transaction now. `height`: its last block. `final`: its last block that no reorg can take away. */
type Seen = { receipt: TransactionReceipt | null; height: number; final: number };
/** Each RPC of the network that answers, each one asked on its own: one that is behind says nothing of the others. */
const seenBy = async (n: Pick<NetworkInfo, 'chainId' | 'rpcUrls'>, hash: string): Promise<Seen[]> => {
  const list = n.rpcUrls.map((u) => new JsonRpcProvider(u, n.chainId, { staticNetwork: true, batchMaxCount: 3 }));
  try {
    const answers = await Promise.all(
      list.map((p) =>
        Promise.all([p.getTransactionReceipt(hash), p.getBlockNumber(), p.getBlock('finalized').catch(() => null)]).then(
          ([receipt, height, last]): Seen => ({ receipt, height, final: last?.number ?? height - FINAL_BLOCKS }),
          () => null,
        ),
      ),
    );
    return answers.filter((x) => x !== null);
  } finally {
    list.forEach((p) => p.destroy());
  }
};

/** The receipt is asked for this long, then the row stays pending until the next unlock. */
const WATCH_MS = 10 * 60 * 1000;
/** Blocks until a block counts as final, where an RPC does not say which one is (`finalized`). */
const FINAL_BLOCKS = 256;
/** The longest pause between two looks at a block that is not final: some networks need hours. */
const FINAL_LOOK_MS = 5 * 60 * 1000;

const STILL_WAITS = 'Your last transaction from this account is still waiting. Try again when it’s confirmed.';
const WAS_LOCKED = 'The wallet was locked. Nothing was sent.';
const sleep = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));

/**
 * Public sends and their record: Ender's `src/lib/tx/` (ender-wallet). A preview first, with the
 * gas estimated on the exact call (a revert shows there, before any fee), then a send of that
 * preview. Each send is signed, recorded, then broadcast, and its receipt is watched by its hash
 * only: the RPC saw the broadcast already, so the watch tells it nothing new.
 */
export const createSend = ({
  networks,
  accounts,
  sites,
  tokens,
  pollMs = 4_000,
  watchMs = WATCH_MS,
  waitMs = watchMs / 10,
}: {
  networks: Store<NetworksState>;
  accounts: AccountsService;
  /** The keys of the sites' addresses, for a send from one; none: only the accounts send. */
  sites?: Pick<SitesService, 'signerAt'>;
  tokens: Store<TokensState>;
  /** How often a pending transaction's receipt is asked for. */
  pollMs?: number;
  /** How long a pending transaction is watched in one unlock. */
  watchMs?: number;
  /** How long a transaction waits for the one before it from the same address. */
  waitMs?: number;
}): SendService => {
  let state: SendState = { phase: 'locked', transactions: [], error: null };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<SendState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };

  /** The broadcasts from the sites' addresses that run. Kept across a lock: one that started before it can still be on its way. */
  const running = new Set<{ chainId: number; account: string; nonces: number[]; user: boolean }>();
  /** By row ID: when an RPC accepted the transaction. For a moment after that, a node behind the same URL can answer that it does not know it: it is asked again. */
  const accepted = new Map<string, number>();
  const lagMs = watchMs / 10;
  /** By row ID: the logs of the sites' transactions that confirmed, until `takeLogs`. */
  const logs = new Map<string, readonly Log[]>();

  /** `watching`: the transactions watched in this session, once each. */
  type Session = { db: SharedSql; watching: Set<string>; off: () => void };
  let session: Session | null = null;
  /** The sends and the writes that run: a lock waits for them, or a sent transaction goes unrecorded. */
  let writes: Promise<unknown> = Promise.resolve();
  const track = <T>(p: Promise<T>): Promise<T> => {
    writes = Promise.all([writes, p.catch(() => {})]);
    return p;
  };

  let turns: Promise<unknown> = Promise.resolve();
  /**
   * A change of a row that is there: one at a time, each one with the row as the last one left it.
   * An answer, a scan, a receipt and a second send of the same transaction can come together.
   */
  const turn = <T>(change: () => Promise<T>): Promise<T> => {
    const done = turns.then(change);
    turns = done.catch(() => {});
    return track(done);
  };

  const show = (s: Session, r: TxRecord): void => {
    if (session !== s) return;
    set({ transactions: [r, ...state.transactions.filter((t) => t.id !== r.id)].sort((a, b) => b.submittedAt - a.submittedAt) });
  };

  /** The row as it is now: another object after each change. None after a lock. */
  const rowNow = (s: Session, id: string): TxRecord | undefined => (session === s ? state.transactions.find((t) => t.id === id) : undefined);

  /** Writes a row's hash and end, and shows it. Only in a `turn`. */
  const update = async (s: Session, r: TxRecord): Promise<void> => {
    await s.db.run('UPDATE transactions SET hash = ?, status = ?, block_number = ?, confirmed_at = ?, metadata = ? WHERE id = ?', [r.hash ?? '', r.status, r.blockNumber, r.confirmedAt, metadataText(r), r.id]);
    show(s, r);
  };

  /** No RPC knew it at the end of its watch. It can still be mined: another node can have kept it. */
  const isDropped = (r: TxRecord): boolean => r.status === 'failed' && r.blockNumber === null && r.hash !== null;
  /** A receipt can still change it. */
  const isOpen = (r: TxRecord): boolean => r.status === 'pending' || isDropped(r);

  /** The row of a transaction that is in a block: the end that its receipt gives, which a reorg can still change. */
  const inBlock = (r: TxRecord, receipt: TransactionReceipt): TxRecord => ({ ...r, status: receipt.status === 1 ? 'confirmed' : 'failed', blockNumber: receipt.blockNumber, confirmedAt: r.confirmedAt ?? Date.now(), final: false });
  const follow = (s: Session, id: string): void => {
    const now = rowNow(s, id);
    if (now && isOpen(now)) watch(s, now);
    else if (now?.final === false) watchBlock(s, now);
  };

  /**
   * Looks again at a transaction that is in a block, until the block is final: a reorg can take it out.
   * Then it waits again, and `watch` finds its end: the network often puts it in a later block. The looks
   * get rarer, as some networks need seconds and others hours. `height`: for one that another
   * transaction with its nonce replaced, the block after which the other one cannot go away.
   */
  const watchBlock = (s: Session, r: TxRecord, height?: number): void => {
    const { hash } = r;
    const n = networks.getState().networks.find((m) => m.chainId === r.chainId);
    if (!hash || !n || s.watching.has(r.id)) return;
    s.watching.add(r.id);
    const same = (): boolean => rowNow(s, r.id) === r;
    const change = (next: TxRecord): Promise<void> =>
      turn(async () => {
        if (same()) await update(s, next);
      });
    void (async () => {
      let missing = 0;
      try {
        for (let pause = pollMs; ; pause = Math.min(pause * 2, FINAL_LOOK_MS)) {
          // One look can meet a node that has not read the block yet.
          await sleep(missing ? pollMs : pause);
          if (!same()) return;
          const seen = await seenBy(n, hash);
          if (!same()) return;
          // The RPC that is the furthest: another one can still have the block that a reorg took away.
          const found = seen.filter((x) => x.receipt).sort((a, b) => b.height - a.height);
          const done = found.find((x) => x.receipt!.blockNumber <= x.final);
          if (done) return void (await change({ ...inBlock(r, done.receipt!), final: undefined }));
          if (found[0]) {
            missing = 0;
            const next = inBlock(r, found[0].receipt!);
            if (next.blockNumber !== r.blockNumber || next.status !== r.status) return void (await change(next));
          } else if (height !== undefined) {
            if (seen.some((x) => x.final >= height)) return;
          } else if (seen.some((x) => x.height >= r.blockNumber!) && ++missing > 1) {
            return void (await change({ ...r, status: 'pending', blockNumber: null, confirmedAt: null, final: undefined }));
          }
        }
      } catch {
        // The write failed: the row stays as it was, and the next unlock looks again.
      } finally {
        s.watching.delete(r.id);
        if (rowNow(s, r.id) !== r) follow(s, r.id);
      }
    })();
  };

  /**
   * Asks for the receipt until `watchMs` ends; for a dropped transaction, one time. `r` is the row in
   * the state. If it changes, the answers are of an earlier state and decide nothing: the row as it
   * is then is watched from the start.
   */
  const watch = (s: Session, r: TxRecord): void => {
    // No hash yet: the private balance's scan finds it (`spend.ts`), and then it is watched.
    const { hash } = r;
    if (!hash) return;
    // A network that the list does not have yet (the extension reads it after the unlock) is
    // watched when it comes; one that the user removed stays pending: the wallet cannot ask.
    const n = networks.getState().networks.find((m) => m.chainId === r.chainId);
    if (!n || s.watching.has(r.id)) return;
    s.watching.add(r.id);
    const provider = providerFor(n);
    const dropped = isDropped(r);
    const until = Date.now() + (dropped ? 0 : watchMs);
    const same = (): boolean => rowNow(s, r.id) === r;
    const end = (done: TxRecord): Promise<void> =>
      turn(async () => {
        if (!same()) return;
        await update(s, done);
      });
    /** The block that had another transaction with its nonce. */
    let replacedAt: number | undefined;
    /**
     * Another transaction took its nonce: the count of the blocks is past it, and no RPC has it. Two
     * looks, as one can meet a node that is behind.
     */
    const isReplaced = async (): Promise<boolean> => {
      for (let i = 0; i < 2; i++) {
        if (i) await sleep(pollMs);
        if ((await provider.getTransactionCount(r.account, 'latest')) <= r.nonces![0]! || (await knownBy(n, hash)) !== 'unknown') return false;
      }
      replacedAt = await provider.getBlockNumber();
      return true;
    };
    void (async () => {
      try {
        // The first looks come sooner: many networks have a block each second, and the next transaction can wait for this one.
        for (let looks = 1; looks === 1 || Date.now() < until; looks++) {
          await sleep(Math.min(pollMs, looks * 1_000));
          // A dropped connection is not a failed transaction: ask again.
          const receipt = await provider.getTransactionReceipt(hash).catch(() => null);
          if (!same()) return;
          if (receipt) {
            if (r.kind === 'site' && receipt.status === 1) logs.set(r.id, receipt.logs);
            return void (await end({ ...inBlock(r, receipt), confirmedAt: Date.now() }));
          }
          if (!dropped && r.nonces && (await isReplaced().catch(() => false))) return void (await end({ ...r, status: 'failed', blockNumber: null, confirmedAt: Date.now() }));
        }
        // No receipt in the window. If no RPC of the network knows the transaction either, it is on
        // no chain: dropped. If one knows it, or does not answer, it stays pending, and the next
        // unlock watches it again.
        const gone = async (): Promise<boolean> => {
          const known = await knownBy(n, hash);
          // One RPC that is always down must not hold the nonce, and the address, for ever.
          return known === 'unknown' || (known === 'partly' && !!r.nonces);
        };
        const goneTwice = async (): Promise<boolean> => {
          if (!(await gone())) return false;
          // One look can meet a node that is behind.
          await sleep(pollMs);
          return gone();
        };
        if (!dropped && (await goneTwice())) await end({ ...r, status: 'failed', blockNumber: null, confirmedAt: Date.now() });
      } catch {
        // The write failed: the row stays as it was, and the next unlock asks again.
      } finally {
        s.watching.delete(r.id);
        provider.destroy();
        const now = rowNow(s, r.id);
        // A second reorg can bring it back, until the block of the other one is final.
        if (now && isDropped(now) && replacedAt !== undefined) watchBlock(s, now, replacedAt);
        else if (now !== r) follow(s, r.id);
      }
    })();
  };

  /** Gives false, and writes nothing, when the row is there. `source`: `local` (this service signed and broadcast it), `sponsor` (Ender's sponsor sent it) or `site` (a site's request). */
  const record = async (s: Session, r: TxRecord, source: 'local' | 'sponsor' | 'site' | 'broadcaster'): Promise<boolean> => {
    let created = false;
    // One transaction: a row without its asset would show as a send of nothing.
    await s.db.transaction(async (tx) => {
      if ((await tx.all('SELECT id FROM transactions WHERE id = ?', [r.id])).length) return;
      await tx.run(
        `INSERT INTO transactions (id, chain_id, hash, wallet_address, kind, status, to_address, submitted_at, source, metadata)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
        [r.id, r.chainId, r.hash ?? '', r.account, r.kind, r.to, r.submittedAt, source, metadataText(r)],
      );
      await tx.run(
        `INSERT INTO transaction_assets (tx_id, leg, direction, chain_id, token_address, symbol, decimals, amount)
         VALUES (?, 0, 'out', ?, ?, ?, ?, ?)`,
        [r.id, r.chainId, r.token ?? NATIVE, r.symbol, r.decimals, r.amount],
      );
      created = true;
    });
    return created;
  };

  /** A send that the RPC refused: it is not on the network, so it is not history either. */
  const forget = async (s: Session, r: TxRecord): Promise<void> => {
    // The asset row goes with it (ON DELETE CASCADE).
    await s.db.run('DELETE FROM transactions WHERE id = ?', [r.id]);
    // Also when another unlock read the row before this.
    if (state.transactions.some((t) => t.id === r.id)) set({ transactions: state.transactions.filter((t) => t.id !== r.id) });
  };

  /** A pending row of `entry`. */
  const rowOf = (entry: TrackEntry & Pick<TxRecord, 'tokenId' | 'nullifiers' | 'commitments'>, hash: string | null, account: string): TxRecord => ({
    id: `${entry.chainId}:${hash ?? hexlify(randomBytes(16))}`,
    chainId: entry.chainId,
    hash,
    account: account.toLowerCase(),
    kind: entry.kind,
    status: 'pending',
    to: entry.to,
    token: entry.token,
    symbol: entry.symbol,
    decimals: entry.decimals,
    amount: entry.amount,
    submittedAt: Date.now(),
    confirmedAt: null,
    blockNumber: null,
    ...(entry.tokenId ? { tokenId: entry.tokenId } : {}),
    ...(entry.buy !== undefined ? { buy: entry.buy } : {}),
    ...(entry.receiver ? { receiver: entry.receiver } : {}),
    ...(entry.toChainId ? { toChainId: entry.toChainId } : {}),
    ...(entry.nullifiers ? { nullifiers: entry.nullifiers } : {}),
    ...(entry.commitments ? { commitments: entry.commitments } : {}),
    ...(entry.nonces ? { nonces: entry.nonces } : {}),
  });

  /** The record first: if it fails, nothing is sent. A transaction on the network that the wallet does not know is the one result that must not happen. Gives false when the row was there. */
  const recordFirst = async (s: Session, r: TxRecord, source: 'local' | 'sponsor' | 'site' | 'broadcaster'): Promise<boolean> => {
    let created: boolean;
    try {
      created = await record(s, r, source);
    } catch (e) {
      throw new SendError(`Nothing was sent: the wallet could not record the transaction. ${e instanceof Error ? e.message : String(e)}`);
    }
    if (created) show(s, r);
    return created;
  };

  /** By row ID: the last launch of each transaction. */
  const launches = new Map<string, Promise<unknown>>();
  /**
   * Records a signed transaction, broadcasts it and watches it. Rejects with the RPC's own error, and
   * no record, when every RPC refused it. The same transaction a second time waits for the end of the
   * first: a refusal of the first takes its row away, and the second must not go out without a row.
   */
  const launch = (s: Session, n: NetworkInfo, signed: string, fresh: TxRecord, source: 'local' | 'site'): Promise<boolean> => {
    // Before any wait: a lock now cannot let another unlock take the same nonces.
    const run = { chainId: fresh.chainId, account: fresh.account, nonces: fresh.nonces ?? [], user: source === 'local' };
    if (run.nonces.length) running.add(run);
    const go = () => launchNow(s, n, signed, fresh, source);
    const last = launches.get(fresh.id);
    const done = last ? last.then(go, go) : go();
    launches.set(fresh.id, done);
    const forgetIt = (): void => void (launches.get(fresh.id) === done && launches.delete(fresh.id));
    done.then(forgetIt, forgetIt);
    return done
      .then((answered) => {
        if (answered && run.nonces.length) accepted.set(fresh.id, Date.now());
        return answered;
      })
      .finally(() => running.delete(run));
  };

  const launchNow = async (s: Session, n: NetworkInfo, signed: string, fresh: TxRecord, source: 'local' | 'site'): Promise<boolean> => {
    const created = await recordFirst(s, fresh, source);
    // The same transaction was sent before: its row stays, with its own end. One with no end waits
    // from now, and a watch that runs decides nothing with what it asked before.
    const before = created ? undefined : await turn(async () => {
      const old = rowNow(s, fresh.id);
      // A lock came: the row would keep its old end while the transaction goes out again.
      if (!old) throw new SendError('The wallet was locked. Nothing was sent.', 'invalid');
      if (!isOpen(old)) return old;
      const next: TxRecord = { ...old, status: 'pending', confirmedAt: null };
      // The same transfer, fees and nonce as the site asked for: the same transaction, and a site must not replace it any more.
      const mineNow = source === 'local' && old.kind === 'site' && !old.byUser;
      // A row from before the wallet kept the nonces has none.
      if (mineNow || (fresh.nonces && !old.nonces)) {
        Object.assign(next, { nonces: old.nonces ?? fresh.nonces, ...(mineNow ? { byUser: true } : {}) });
      }
      await update(s, next);
      return old;
    });
    const mine = rowNow(s, fresh.id);
    const follow = (): void => {
      const now = rowNow(s, fresh.id);
      if (now && isOpen(now)) watch(s, now);
    };
    try {
      // Not ethers' `broadcastTransaction`: it also asks for the block number, and a failure
      // there says nothing about the transaction.
      await broadcast(n, signed);
    } catch (errors) {
      // Every RPC refused it for a reason in the transaction: it is on none of them.
      if ((errors as unknown[]).every(refused)) {
        await turn(async () => {
          // Not a row that changed since: its receipt came.
          const now = rowNow(s, fresh.id);
          if (now && now !== mine) return;
          // ponytail: if this delete fails, the row stays pending for good (no receipt comes);
          // mark it failed at the next unlock if that is ever seen.
          if (created) await forget(s, fresh);
          else if (before && isDropped(before)) await update(s, { ...before });
        }).catch(() => {});
        // A used nonce can be its own: it was mined after its watch ended.
        follow();
        throw (errors as unknown[])[0];
      }
      follow();
      return false;
    }
    follow();
    return true;
  };

  /** What has, or can have, a nonce of an address: the history, and the broadcasts that run. */
  const takenOf = (chainId: number, address: string) => {
    // Without the history, a new transaction could replace one that waits.
    if (state.phase !== 'ready') throw new SendError('The history of the transactions is not open. Nothing was sent.', 'invalid');
    const account = address.toLowerCase();
    const rows = state.transactions.filter((t) => t.chainId === chainId && t.account === account && t.nonces);
    const confirmed = rows.filter((t) => t.blockNumber !== null);
    // In a block a moment ago: the RPC's count can be from before it.
    const mined = confirmed.filter((t) => (t.confirmedAt ?? 0) > Date.now() - WATCH_MS);
    return {
      confirmed,
      mined,
      /** Pending or dropped: a dropped one can come back from another node. Not one whose own nonce another transaction took in a block. */
      open: rows.filter((t) => isOpen(t) && !mined.some((m) => m.nonces!.includes(t.nonces![0]!))),
      runs: [...running].filter((x) => x.chainId === chainId && x.account === account),
    };
  };
  /** Whether the network has the transaction of a row now, `silent` when that is not clear. `counted`: the RPC's pending count has it. Asked at each send, and nothing is kept of the answer: what an RPC knew before says little of now. */
  const lookFor = async (r: TxRecord, counted: boolean): Promise<Known> => {
    const n = networks.getState().networks.find((m) => m.chainId === r.chainId);
    if (!n) return 'silent';
    let known = await knownBy(n, r.hash!);
    for (let i = 0; i < 3 && known !== 'known' && Date.now() - (accepted.get(r.id) ?? 0) < lagMs; i++) {
      await sleep(pollMs);
      known = await knownBy(n, r.hash!);
    }
    if (known !== 'known' || counted) return known;
    // The RPC's count does not have it, and one node can still name one that is gone: two looks must agree.
    await sleep(pollMs);
    return (await knownBy(n, r.hash!)) === 'known' ? 'known' : 'silent';
  };
  /**
   * The first nonce that is free. Null while the last transaction is not in a block, and while that is
   * not clear: an RPC is behind, or does not say what became of an earlier one. `count`: that many in a row.
   */
  const freeNonce = async (provider: AbstractProvider, chainId: number, address: string, count: number): Promise<number | null> => {
    const [latest, counted] = await Promise.all([provider.getTransactionCount(address, 'latest'), provider.getTransactionCount(address, 'pending')]);
    // The pending count has the transactions in blocks too. A lower one is late.
    const pending = Math.max(latest, counted);
    const { confirmed, mined, open, runs } = takenOf(chainId, address);
    const account = address.toLowerCase();
    // What still waits for a block, a row from before the wallet kept the nonces too. Not one whose nonce another transaction took in a block.
    const last = state.transactions.filter((t) => t.chainId === chainId && t.account === account && t.status === 'pending' && !mined.some((m) => t.nonces && m.nonces!.includes(t.nonces[0]!)));
    /** The first nonce that nothing has, as far as the count and the history reach without a gap. */
    let reach = pending;
    let waiting = runs.length > 0;
    for (const r of [...confirmed, ...last].sort((x, y) => (x.nonces?.[0] ?? 0) - (y.nonces?.[0] ?? 0))) {
      // Behind a gap (a site can choose any nonce): it waits for the ones before it, and not the other way round.
      if (r.nonces && r.nonces[0]! > reach) break;
      reach = Math.max(reach, (r.nonces?.at(-1) ?? 0) + 1);
      if (r.status !== 'pending') continue;
      waiting = true;
      // Its watch says when it is in a block, or lost. One that ended with no answer starts again.
      if (session) watch(session, r);
    }
    if (waiting) return null;
    /** The nonces that a transaction has for sure: in a block, on its way out now, or on the network. */
    const held = new Set([...mined.filter((x) => x.nonces![0]! < latest), ...runs].flatMap((x) => x.nonces!));
    // Each one that the count of the blocks does not have. An unfinished one below it lost its nonce to
    // another, and a batch its second nonce with it. A confirmed one above it: the RPC is behind, a reorg
    // took it out of its block, or a local chain started again from nothing.
    const asked = [...confirmed, ...open].filter((r) => r.nonces![0]! >= latest && r.nonces!.some((x) => !held.has(x)));
    const known = await Promise.all(asked.map((r) => lookFor(r, r.nonces!.every((x) => x < pending))));
    asked.forEach((r, i) => known[i] === 'known' && r.nonces!.forEach((x) => held.add(x)));
    // Two with the same first nonce, on two nodes: only one of them comes in a block. When one is a
    // batch, with a nonce more, nobody can say now which nonce is the next one.
    const competing = asked.some(
      (r, i) =>
        known[i] === 'known' &&
        open.some((q) => q.nonces![0] === r.nonces![0] && q.nonces!.length !== r.nonces!.length && (q.status === 'pending' || known[asked.indexOf(q)] === 'known')),
    );
    let free = pending;
    while (held.has(free)) free++;
    let first = free;
    while (Array.from({ length: count }, (_, i) => first + i).some((x) => held.has(x))) first++;
    // One that nobody has now, and no other transaction took its nonce, which is needed next. A dropped
    // one is lost, unless no RPC answers now, or the count still has its nonce. One that was in a block
    // waits for its next look (`watchBlock`), unless the chain does not reach that block: after a while
    // that is a local chain that started again.
    const height = asked.some((r) => r.final === false) ? await provider.getBlockNumber() : 0;
    const waits = (r: TxRecord) => (r.blockNumber === null ? r.status === 'pending' || r.nonces![0]! < pending : mined.includes(r) || (r.final === false && height >= r.blockNumber));
    const unclear = asked.some((r, i) => (known[i] === 'silent' || waits(r)) && r.nonces!.some((x) => x < first + count && !held.has(x)));
    // Nor past a free nonce, to find `count` in a row: the transaction would wait for that one for good.
    return unclear || competing || first !== free ? null : first;
  };
  const nonces: Nonces = {
    ...createTurns(),
    next: async (chainId, address, count = 1) => {
      const s = session;
      const n = networks.getState().networks.find((m) => m.chainId === chainId);
      if (!n) throw new SendError('That network is not in the list any more. Nothing was sent.', 'invalid');
      const provider = providerFor(n);
      const mine = { chainId, account: address.toLowerCase() };
      const until = Date.now() + waitMs;
      try {
        for (;;) {
          const free = await freeNonce(provider, chainId, address, count);
          if (session !== s) throw new SendError(WAS_LOCKED, 'invalid');
          if (free !== null) return free;
          if (Date.now() >= until) throw new SendError(STILL_WAITS, 'network');
          if (!state.waiting?.includes(mine)) set({ waiting: [...(state.waiting ?? []), mine] });
          await sleep(Math.min(pollMs, 1_000));
          if (session !== s) throw new SendError(WAS_LOCKED, 'invalid');
        }
      } finally {
        provider.destroy();
        const left = state.waiting?.filter((x) => x !== mine);
        if (left && left.length !== state.waiting!.length) set({ waiting: left.length ? left : undefined });
      }
    },
    holdsBack: async (chainId, address, nonce) => {
      const { confirmed, mined, open, runs } = takenOf(chainId, address);
      const users = (list: TxRecord[]) => list.filter((t) => (t.kind !== 'site' || t.byUser) && t.nonces!.some((x) => x >= nonce));
      if (users([...mined, ...open]).length || runs.some((x) => x.user && x.nonces.some((y) => y >= nonce))) return true;
      // In a block long ago, but the count does not have it: does it wait again, or is it of a local chain that started again?
      // With no final block yet, its next look (`watchBlock`) says which one.
      return (await Promise.all(users(confirmed).map(async (r) => r.final === false || (await lookFor(r, true)) !== 'unknown'))).some(Boolean);
    },
  };

  const call = (p: Pick<SendPreview, 'to' | 'token' | 'amount'> & Partial<Pick<SendPreview, 'call'>>) =>
    p.call
      ? {
          to: p.call.to,
          data: p.call.data,
          value: BigInt(p.call.value),
          ...(p.call.authorizationList ? { authorizationList: p.call.authorizationList.map(authorization) } : {}),
        }
      : p.token
        ? { to: p.token, data: ERC20.encodeFunctionData('transfer', [p.to, BigInt(p.amount)]) }
        : { to: p.to, value: BigInt(p.amount) };

  return {
    nonces,
    takeLogs: (id) => {
      const found = logs.get(id) ?? null;
      logs.delete(id);
      return found;
    },
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: async (db) => {
      session?.off();
      const s: Session = { db, watching: new Set(), off: () => {} };
      session = s;
      nonces.reset();
      set({ phase: 'opening', transactions: [], error: null });
      try {
        const rows = await db.all<{
          id: string;
          chain_id: number;
          hash: string;
          wallet_address: string;
          kind: string;
          status: TxRecord['status'];
          to_address: string | null;
          submitted_at: number;
          confirmed_at: number | null;
          block_number: number | null;
          token_address: string | null;
          symbol: string | null;
          decimals: number | null;
          amount: string | null;
          metadata: string;
        }>(
          `SELECT t.id, t.chain_id, t.hash, t.wallet_address, t.kind, t.status, t.to_address, t.submitted_at,
                  t.confirmed_at, t.block_number, t.metadata, a.token_address, a.symbol, a.decimals, a.amount
             FROM transactions t LEFT JOIN transaction_assets a ON a.tx_id = t.id AND a.leg = 0
            ORDER BY t.submitted_at DESC`,
        );
        if (session !== s) return;
        const transactions = rows.map(
          (r): TxRecord => ({
            id: r.id,
            chainId: r.chain_id,
            // The column takes no null: an empty text is a hash that is not known yet.
            hash: r.hash || null,
            account: r.wallet_address,
            kind: r.kind,
            status: r.status,
            to: r.to_address,
            token: r.token_address === NATIVE ? null : r.token_address,
            symbol: r.symbol ?? '',
            decimals: r.decimals ?? 18,
            amount: r.amount ?? '0',
            submittedAt: r.submitted_at,
            confirmedAt: r.confirmed_at,
            blockNumber: r.block_number,
            ...metadataOf(r.metadata),
          }),
        );
        set({ phase: 'ready', transactions });
        // The dropped ones too: one that was mined after its watch ended must not stay failed.
        const watchOpen = () => {
          if (session === s) for (const r of state.transactions) follow(s, r.id);
        };
        s.off = networks.subscribe(watchOpen);
        watchOpen();
      } catch (e) {
        if (session === s) set({ phase: 'error', error: `The transactions did not open: ${e instanceof Error ? e.message : String(e)}` });
      }
    },
    close: () => {
      session?.off();
      session = null;
      nonces.reset();
      logs.clear();
      set({ phase: 'locked', transactions: [], error: null });
      return writes.then(() => {});
    },

    preview: async (draft) => {
      // Not before both lists are read: a network or a token that the user added is not in them yet,
      // and the estimate and the balance read would give the address to an RPC before any balance read.
      if (networks.getState().phase !== 'ready') throw new SendError('The network list is not open yet.', 'invalid');
      if (tokens.getState().phase !== 'ready') throw new SendError('The token list is not open yet.', 'invalid');
      const n = networks.getState().networks.find((m) => m.key === draft.network);
      if (!n) throw new SendError('That network is not in the list.', 'invalid');
      let to: string;
      try {
        to = getAddress(draft.to.trim());
      } catch {
        throw new SendError('That is not a valid address.', 'invalid');
      }
      const fromAddress = accounts.signer(draft.from).address;
      // It succeeds on the chain, and pays a fee to move nothing.
      if (to === fromAddress) throw new SendError('That is the address that pays. Give another address.', 'invalid');
      const token = draft.token?.toLowerCase() ?? null;
      const asset = token ? tokens.getState().tokens.find((t) => t.chainId === n.chainId && t.address === token) : nativeAsset(n);
      if (!asset) throw new SendError('That token is not in the list of this network.', 'invalid');
      const amount = parseAmount(draft.amount, asset.decimals);

      const provider = providerFor(n);
      try {
        const [{ maxFeePerGas, maxPriorityFeePerGas, gasPrice }, estimate, balance] = await Promise.all([
          fees(provider),
          provider.estimateGas({ from: fromAddress, ...call({ to, token, amount: amount.toString() }) }),
          provider.getBalance(fromAddress),
        ]);
        // 20% more: the estimate can be low for a token whose gas changes with the recipient's state,
        // and too low a limit fails and still costs the fee.
        const gasLimit = (estimate * 120n) / 100n;
        const maxFee = gasLimit * (maxFeePerGas ?? gasPrice!);
        const needed = token ? maxFee : amount + maxFee;
        if (balance < needed) {
          const sym = n.nativeCurrency.symbol;
          if (token) throw new SendError(`There is not enough ${sym} to pay the network fee.`, 'insufficient-funds');
          const max = balance > maxFee ? formatUnits(balance - maxFee, n.nativeCurrency.decimals) : '0';
          throw new SendError(`There is not enough ${sym} for the amount and the network fee. You can send ${max} ${sym} at most.`, 'insufficient-funds');
        }
        return {
          kind: 'send',
          network: n.key,
          chainId: n.chainId,
          from: draft.from,
          fromAddress: fromAddress.toLowerCase(),
          to,
          token,
          symbol: asset.symbol,
          builtIn: asset.builtIn,
          decimals: asset.decimals,
          amount: amount.toString(),
          gasLimit: gasLimit.toString(),
          maxFeePerGas: maxFeePerGas?.toString() ?? null,
          maxPriorityFeePerGas: maxPriorityFeePerGas?.toString() ?? null,
          gasPrice: gasPrice?.toString() ?? null,
          maxFee: maxFee.toString(),
          call: null,
          railgunFee: null,
          spend: null,
        };
      } catch (e) {
        throw mapError(e);
      } finally {
        provider.destroy();
      }
    },

    submit: (n, signed, entry, account, source) => {
      const s = session;
      if (!s) return Promise.reject(new Error('Unlock the wallet first.'));
      const hash = Transaction.from(signed).hash!;
      return track(launch(s, n, signed, rowOf(entry, hash, account), source).then((answered) => ({ hash, answered })));
    },

    expect: async (entry, { nullifiers, commitments }, account, source) => {
      const s = session;
      if (!s) throw new SendError('The wallet was locked. Nothing was sent.', 'invalid');
      if (state.phase !== 'ready') throw new SendError('The history of the transactions is not open. Nothing was sent.', 'invalid');
      const r = rowOf({ ...entry, nullifiers, commitments }, null, account);
      await track(recordFirst(s, r, source));
      return r.id;
    },

    settle: (id, end) => {
      const s = session;
      return turn(async () => {
        const r = s && rowNow(s, id);
        if (!r || r.status === 'confirmed') return;
        if (typeof end === 'object') {
          // It has a hash that is watched, or this hash has its end in a block.
          if (r.hash && (r.status === 'pending' || (r.hash === end.hash && r.blockNumber !== null))) return;
          // The row keeps its ID: its asset row refers to it. A failed transaction in a block goes too: the spend went through in another one.
          const found: TxRecord = { ...r, hash: end.hash, status: 'pending', blockNumber: null, confirmedAt: null };
          await update(s, found);
          return watch(s, found);
        }
        if (r.hash) return;
        if (end === 'refused') return forget(s, r);
        if (r.status === 'pending') await update(s, { ...r, status: 'failed', confirmedAt: Date.now() });
      });
    },

    arrived: (id, arrival) => {
      const s = session;
      return turn(async () => {
        const r = s && rowNow(s, id);
        if (!r || r.arrival) return;
        const done = { ...r, arrival };
        await s.db.run('UPDATE transactions SET metadata = ? WHERE id = ?', [metadataText(done), id]);
        show(s, done);
      });
    },

    send: (p) => {
      const s = session;
      if (!s) return Promise.reject(new Error('Unlock the wallet first.'));
      if (p.from === 'sponsor' || p.from === 'broadcaster' || p.fromAddress === null) return Promise.reject(new SendError('Another sends this spend (the sponsor or a broadcaster), not the wallet.', 'invalid'));
      const { from, fromAddress } = p;
      // The network of the preview, as the list has it now: its RPCs, and its chain ID for the signature.
      const n = networks.getState().networks.find((m) => m.key === p.network && m.chainId === p.chainId);
      if (!n) return Promise.reject(new SendError('The network of this preview is not in the list any more.', 'invalid'));
      if (from === 'site' && !sites) return Promise.reject(new SendError('This wallet does not send from the address of a site.', 'invalid'));
      // An EIP-7702 call is type 4, with the EIP-1559 fees.
      const delegates = !!p.call?.authorizationList?.length || !!p.call?.delegateTo;
      if (delegates && p.gasPrice != null) return Promise.reject(new SendError('This network has no EIP-1559 fees for this transaction.', 'invalid'));
      // The address's own authorization takes the next nonce.
      const count = p.call?.delegateTo ? 2 : 1;
      const job = async (nonce: number): Promise<string> => {
        const provider = providerFor(n);
        try {
          const signer = (from === 'site' ? sites!.signerAt(fromAddress) : accounts.signer(from)).connect(provider);
          if (signer.address.toLowerCase() !== fromAddress) throw new SendError('The preview is not for this wallet.', 'invalid');
          let signed: string;
          try {
            // The gas and fees of the preview: what the user confirmed, not a new price.
            const fee =
              p.gasPrice != null
                ? { type: 0, gasPrice: BigInt(p.gasPrice) }
                : { type: delegates ? 4 : 2, maxFeePerGas: BigInt(p.maxFeePerGas!), maxPriorityFeePerGas: BigInt(p.maxPriorityFeePerGas!) };
            const tx = await signer.populateTransaction({ ...call(p), chainId: p.chainId, gasLimit: BigInt(p.gasLimit), nonce, ...fee });
            // The address is the authority and the sender: the chain takes the transaction's nonce
            // first, so the authorization carries the next one.
            if (p.call?.delegateTo) {
              // The address's code now: an authorization would replace another delegation, which
              // someone else's software set after the preview.
              const now = delegationOf(await provider.getCode(signer.address));
              if (now !== 'none' && now !== 'ours') throw new SendError("This address's code changed since the preview (another delegation, or a contract). Nothing was sent.", 'invalid');
              tx.authorizationList = [await signer.authorize({ address: p.call.delegateTo, nonce: BigInt(nonce) + 1n, chainId: BigInt(p.chainId) })];
            }
            signed = await signer.signTransaction(tx);
          } catch (e) {
            throw mapError(e);
          }
          const hash = Transaction.from(signed).hash!;
          // Another unlock can have given the same nonce meanwhile.
          if (session !== s) throw new SendError(WAS_LOCKED, 'invalid');
          const answered = await launch(s, n, signed, rowOf({ ...p, nonces: Array.from({ length: count }, (_, i) => nonce + i) }, hash, fromAddress), 'local').catch((e: unknown) => {
            throw mapError(e);
          });
          if (!answered) throw new SendError('The network did not answer. The transaction can still arrive: it shows as pending.', 'network', hash);
          return hash;
        } finally {
          provider.destroy();
        }
      };
      // In turn with what else goes out from this address. A lock waits for a broadcast, and not for a
      // transaction that still waits for the last one: that one ends with nothing sent.
      const live = (): void => {
        if (session !== s) throw new SendError(WAS_LOCKED, 'invalid');
      };
      return nonces.turn(p.chainId, fromAddress, async () => {
        live();
        const nonce = await nonces.next(p.chainId, fromAddress, count).catch((e: unknown) => {
          throw mapError(e);
        });
        live();
        return track(job(nonce));
      });
    },
  };
};
