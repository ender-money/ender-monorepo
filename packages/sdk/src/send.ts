import { Interface, JsonRpcProvider, Network, Transaction, formatUnits, getAddress, hexlify, isError, isHexString, parseUnits, randomBytes, type AbstractProvider, type Log, type TransactionReceipt } from 'ethers';

import type { AccountsService } from './accounts';
import type { SharedSql } from './db';
import { nativeAsset, shownNetworks, type HeldNetworks, type NetworkInfo } from './networks';
import type { Store } from './ports';
import { delegationOf } from './eip7702';
import { createTurns, type Known, type Nonces } from './nonces';
import { providerFor, rpcErrorOf, rpcOf } from './rpc';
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
  /** `chainId:hash`, of the first transaction of the row; a private spend that another sent has a random text in place of the hash. */
  id: string;
  chainId: number;
  /** Null: a private spend that Ender's sponsor or a broadcaster sends, until the hash is known (`expect`). */
  hash: string | null;
  /** The address that signed, lower case; for a spend that Ender's sponsor sent, the wallet's 0zk address. */
  account: string;
  kind: string;
  /**
   * `failed`: it reverted in a block (it has a block number), or another transaction has its nonce, in a
   * block that is final (no block number). Never because an RPC does not know it: until its nonce is
   * used, any later block can have it. Only one with no nonce of the wallet's own (another sends it: the
   * sponsor, a broadcaster) is also failed when it is not found: by the RPC after a while, or, with no
   * hash, by the private balance's scan.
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
  /** The hashes of the other transactions that the wallet signed with the same nonce: ones that this one replaced, or that replaced it. Not given: none. */
  others?: string[];
  /** False: in a block that a reorg can still take away. The wallet looks again until the block is final. Not given: final, or not in a block. */
  final?: false;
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
     * in a block (`waiting` in the state). A minute after the call it fails, and nothing was sent.
     */
    send(preview: SendPreview): Promise<string>;
    /**
     * Records a transaction that one of the wallet's addresses signed (a site's request, from the
     * site's own address), then broadcasts it: the same order as `send`, so a lock or a crash during
     * the broadcast does not leave it out of the history. Nothing is broadcast if the record fails.
     * Rejects, with no record, when the RPC refused it. `answered`: the RPC accepted it. False: it
     * gave no clear answer, it can still arrive, and it shows as pending. One with the nonce of a
     * transaction that waits (a site can choose its nonce) replaces it, in the same row: a refusal
     * leaves that row as it was. `until`: after this time nothing is sent (`Nonces.until`).
     */
    submit(n: NetworkInfo, signed: string, entry: TrackEntry, account: string, source: 'site', until?: number): Promise<{ hash: string; answered: boolean }>;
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
     * was lost, and one whose transaction reverted when this is another one: what the chain
     * shows is stronger than a wait that ended. After a lock it
     * does nothing: the row stays, and the next unlock finds its end.
     */
    settle(id: string, end: { hash: string } | 'refused' | 'lost'): Promise<void>;
    /** The nonces of every address: `site-requests.ts` sends with them too. */
    nonces: Nonces;
    /**
     * The logs of a site's transaction that confirmed in this unlock, one time: the wallet has its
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
 * `eth_sendRawTransaction`. Accepted is an answer with the transaction's own hash. Not ethers'
 * `broadcastTransaction`: it also asks for the block number, and a failure there says nothing about
 * the transaction. `retry`: again when the RPC is busy (429), which must not go on after a lock for
 * one that the wallet sends again by itself.
 */
const broadcast = async (n: Pick<NetworkInfo, 'chainId' | 'rpcUrls'>, signed: string, retry = true): Promise<void> => {
  const provider = providerFor(n, 1, retry);
  try {
    const answer: unknown = await provider.send('eth_sendRawTransaction', [signed]);
    if (typeof answer !== 'string' || answer.toLowerCase() !== Transaction.from(signed).hash) throw new Error('The RPC did not answer with the transaction’s hash.');
  } finally {
    provider.destroy();
  }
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

/** Whether the network's RPC knows the transaction. Only a clear `null` is a no: an answer with no result, or with another transaction, says nothing. */
const knownBy = async (n: Pick<NetworkInfo, 'chainId' | 'rpcUrls'>, hash: string): Promise<Known> => {
  const provider = providerFor(n, 1);
  try {
    const tx: unknown = await provider.send('eth_getTransactionByHash', [hash]);
    return tx === null ? 'unknown' : (tx as { hash?: unknown } | undefined)?.hash === hash ? 'known' : 'silent';
  } catch {
    return 'silent';
  } finally {
    provider.destroy();
  }
};

/** The `status` of a receipt as the RPC gave it: 1, it worked; 0, it reverted. Undefined: the RPC did not say, which is no answer. */
export const receiptStatus = (receipt: object): 0 | 1 | undefined => {
  const { status } = receipt as { status?: unknown };
  return status === '0x1' ? 1 : status === '0x0' ? 0 : undefined;
};
/** The transaction's receipt; null: it is in no block. Throws when the RPC does not answer, or not as it must: that is no answer. */
const receiptOf = async (provider: JsonRpcProvider, n: Pick<NetworkInfo, 'chainId'>, hash: string): Promise<TransactionReceipt | null> => {
  const r: unknown = await provider.send('eth_getTransactionReceipt', [hash]);
  if (r === null) return null;
  if (typeof r !== 'object' || receiptStatus(r) === undefined) throw new Error('The RPC gave no receipt.');
  const receipt = provider._wrapTransactionReceipt(r as never, Network.from(n.chainId));
  if (receipt.hash !== hash) throw new Error('The RPC gave another receipt.');
  return receipt;
};

/** An RPC without the `finalized` block: it does not know the word, or the chain has no such block. Not a fault for a moment: that RPC is asked again. */
const hasNoFinal = (e: unknown): boolean => {
  const r = rpcErrorOf(e);
  if (!r || /temporar|sync|unavailable|limit|too many|time(d )?-?out|internal|busy|overload|try again|retry/i.test(r.message)) return false;
  return [-32601, -32602, -39001].includes(r.code) || /(unknown|invalid) block|block not found|finali[sz]ed.*(not (found|supported)|unsupported|unknown|invalid)|(not supported|unsupported|unknown|invalid).*finali[sz]ed/i.test(r.message);
};

/** The network's last block, and its last block that no reorg can take away. Null: the RPC did not say. The 256 blocks count only on a network whose RPC clearly has no `finalized` block: one that failed to say it is asked again. */
const headsOf = async (provider: JsonRpcProvider): Promise<{ height: number | null; final: number | null }> => {
  const [height, final] = await Promise.all([
    provider.getBlockNumber().catch(() => null),
    provider.send('eth_getBlockByNumber', ['finalized', false]).then(
      (b: { number?: unknown } | null | undefined) => (b === null ? 'none' : isHexString(b?.number) ? Number(b.number) : null),
      (e: unknown) => (hasNoFinal(e) ? 'none' : null),
    ),
  ]);
  return { height, final: final !== 'none' ? final : height === null ? null : height - FINAL_BLOCKS };
};

/** The hash of the block at a height. Undefined: the RPC did not say. */
const blockHashAt = async (provider: JsonRpcProvider, height: number): Promise<string | undefined> => {
  const b: unknown = await provider.send('eth_getBlockByNumber', [`0x${height.toString(16)}`, false]).catch(() => undefined);
  const { number, hash } = (b ?? {}) as { number?: unknown; hash?: unknown };
  return isHexString(number) && Number(number) === height && isHexString(hash, 32) ? hash : undefined;
};

/** The pause between two looks at a pending transaction grows to `pollMs`; after this long it is about a minute. */
const WATCH_MS = 10 * 60 * 1000;
/** How long a transaction may take from the user's yes to its signature: after that it is not sent. */
const WAIT_MS = 60 * 1000;
/** Blocks until a block counts as final, on a network whose RPC has no `finalized` block. */
const FINAL_BLOCKS = 256;
/** The longest pause between two looks: at a block that is not final (some networks need hours), or while the RPC is down. */
const FINAL_LOOK_MS = 5 * 60 * 1000;
/** The pause between two looks at a transaction that waits longer than `WATCH_MS`. */
const LONG_LOOK_MS = 60 * 1000;

const STILL_WAITS = 'Your last transaction from this account is still waiting. Try again when it’s confirmed.';
const TOO_LATE = 'The network took too long to answer. Nothing was sent. Try again.';
const WAS_LOCKED = 'The wallet was locked. Nothing was sent.';
const NO_NETWORK = 'That network is not in the list any more. Nothing was sent.';
const sleep = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));
/** The end of a job, good or bad, with nothing of its result: a queue must not keep a signed transaction in memory. */
const ended = (p: Promise<unknown>): Promise<void> => p.then(() => {}, () => {});

/** Throws after `until` (`Nonces.until`): the user does not expect the transaction to go out any more. */
export const inTime = (until: number): void => {
  if (Date.now() > until) throw new SendError(TOO_LATE, 'network');
};

/** The fields of a row that one signed transaction gives. */
const SHOWN = ['hash', 'kind', 'to', 'token', 'symbol', 'decimals', 'amount', 'submittedAt', 'nonces', 'tokenId', 'buy', 'receiver', 'toChainId'] as const;
type Shown = Pick<TxRecord, (typeof SHOWN)[number]>;
/** One transaction of a row. `signed`: itself, to send it again; not given: a row from before the wallet kept it, or another sent it. */
type Version = Shown & { signed?: string };
const shownOf = (r: Shown): Shown => Object.fromEntries(SHOWN.filter((k) => r[k] !== undefined).map((k) => [k, r[k]])) as Shown;
/** The row as it shows one of its transactions. */
const withShown = (r: TxRecord, v: Shown): TxRecord => {
  const rest: Partial<TxRecord> = { ...r };
  for (const k of SHOWN) delete rest[k];
  return { ...rest, ...shownOf(v) } as TxRecord;
};

/**
 * One nonce of an address on a network, and all that the wallet signed with it: only one of them can
 * be in a block. `r`: what the pages get; it shows the one that is in a block, else the newest.
 * `versions`: each one, the newest last; none when the row has its end. `takenAt`: a block that had
 * another transaction with the nonce before it.
 */
type Row = { r: TxRecord; versions: Version[]; takenAt?: { height: number; hash: string } };

/** It has its end, which nothing changes any more: its block is final, or the block of another transaction with its nonce. */
const isOver = (r: TxRecord): boolean => r.status !== 'pending' && r.final === undefined;
const hashesOf = (x: Row): string[] => x.versions.flatMap((v) => v.hash ?? []);

/** What `transactions.metadata` keeps of a row beside the columns. */
const metadataText = ({ r, versions, takenAt }: Row): string => {
  const { tokenId, buy, receiver, toChainId, arrival, nullifiers, commitments, nonces, others, final } = r;
  return JSON.stringify({ tokenId, buy, receiver, toChainId, arrival, nullifiers, commitments, nonces, others, final, takenAt, versions: versions.some((v) => v.signed) ? versions : undefined });
};
/** The versions that a row kept: each signed transaction must be the one of its hash. */
const versionsOf = (given: unknown): Version[] =>
  (Array.isArray(given) ? (given as Version[]) : []).filter((v) => {
    try {
      return typeof v.hash === 'string' && (v.signed === undefined || Transaction.from(v.signed).hash === v.hash);
    } catch {
      return false;
    }
  });
/** A row of the database: `r` has the columns. */
const rowFrom = (r: TxRecord, metadata: string): Row => {
  let kept: { [K in keyof TxRecord]?: unknown } & { versions?: unknown; takenAt?: unknown } = {};
  try {
    kept = JSON.parse(metadata) as typeof kept;
  } catch {
    // The columns only.
  }
  const { tokenId, buy, receiver, toChainId, arrival, nullifiers, commitments, nonces, others, final, takenAt } = kept;
  const full: TxRecord = {
    ...r,
    ...(typeof tokenId === 'string' ? { tokenId } : {}),
    ...(typeof buy === 'string' || buy === null ? { buy } : {}),
    ...(typeof receiver === 'string' ? { receiver } : {}),
    ...(typeof toChainId === 'number' ? { toChainId } : {}),
    ...(arrival ? { arrival: arrival as Arrival } : {}),
    ...(Array.isArray(nullifiers) ? { nullifiers: nullifiers.filter((x) => typeof x === 'string') } : {}),
    ...(Array.isArray(commitments) ? { commitments: commitments.filter((x) => typeof x === 'string') } : {}),
    ...(Array.isArray(nonces) ? { nonces: nonces.filter((x) => typeof x === 'number') } : {}),
    ...(Array.isArray(others) ? { others: others.filter((x) => typeof x === 'string') } : {}),
    ...(final === false ? { final } : {}),
  };
  if (isOver(full)) return { r: full, versions: [] };
  const versions = versionsOf(kept.versions);
  const { height, hash } = (takenAt ?? {}) as { height?: unknown; hash?: unknown };
  return { r: full, versions: versions.length ? versions : full.hash ? [shownOf(full)] : [], ...(typeof height === 'number' && typeof hash === 'string' ? { takenAt: { height, hash } } : {}) };
};

/**
 * Public sends and their record. A preview first, with the gas estimated on the exact call (a revert
 * shows there, before any fee), then a send of that preview.
 *
 * - One row for each nonce of an address (`Row`): a transaction, and the ones that replace it.
 * - One worker for each address on each network (`Lane`): it records, sends, looks and sends again,
 *   one step at a time, so no two steps see the row at two moments.
 * - The chain gives the status. Its nonce is not used: pending, and the same signed transaction goes
 *   out again when the RPC does not know it (with the same nonce, it cannot pay two times). One of the
 *   row's own is in a block: confirmed, or failed when it reverted. Another transaction used the
 *   nonce, in a block that is final: failed.
 * - A row whose end is final is closed: its signed transactions go, and nothing is asked about it.
 */
export const createSend = ({
  networks,
  accounts,
  sites,
  tokens,
  pollMs = 4_000,
  watchMs = WATCH_MS,
  waitMs = WAIT_MS,
}: {
  networks: HeldNetworks;
  accounts: AccountsService;
  /** The keys of the sites' addresses, for a send from one; none: only the accounts send. */
  sites?: Pick<SitesService, 'signerAt'>;
  tokens: Store<TokensState>;
  /** How often a pending transaction is looked at. */
  pollMs?: number;
  /** How long a pending transaction is looked at often; then rarely. */
  watchMs?: number;
  /** How long a transaction may take from the user's yes to its signature, the wait for the one before it too. */
  waitMs?: number;
}): SendService => {
  let state: SendState = { phase: 'locked', transactions: [], error: null };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<SendState>): void => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };

  /** The launches that run. Kept across a lock: one that started before it still goes out. */
  const running = new Set<{ chainId: number; account: string; nonces: number[]; hash: string; user: boolean }>();
  /** By RPC and hash: when the wallet last gave it the transaction. For a moment after that, a node behind the same URL can answer that it does not know it. */
  const given = new Map<string, number>();
  const givenKey = (n: Pick<NetworkInfo, 'rpcUrls'>, hash: string): string => `${rpcOf(n)} ${hash}`;
  const lagMs = watchMs / 10;
  /** By row ID: the logs of the sites' transactions that confirmed, until `takeLogs`. */
  const logs = new Map<string, readonly Log[]>();

  /**
   * The worker of one address on one network. `steps`: what it does, in turn. `rpc`: the one that it
   * asks. The pause to its next look comes from `looks` (since it woke), `often` (until then it looks
   * often), `silent` (looks with no clear answer) and `calm` (looks at blocks where nothing changed).
   * `missed`: the rows whose block did not have them at the last look. `era`: it moves when the network
   * goes, comes back or has another RPC; a step from before that, also one that still waits for its turn, does nothing more.
   */
  type Lane = { chainId: number; account: string; rpc: string | null; steps: Promise<unknown>; timer?: ReturnType<typeof setTimeout>; looks: number; often: number; silent: number; calm: number; missed: Set<string>; era: number };
  /** `rows`: the history of this unlock, by row ID. It stays after a lock for what still runs. */
  type Session = { db: SharedSql; rows: Map<string, Row>; lanes: Map<string, Lane>; off: () => void };
  let session: Session | null = null;
  /** The launches and the writes that run: a lock waits for them, or a sent transaction goes unrecorded. */
  let writes: Promise<unknown> = Promise.resolve();
  const track = <T>(p: Promise<T>): Promise<T> => {
    writes = ended(Promise.all([writes, ended(p)]));
    return p;
  };
  let turns: Promise<unknown> = Promise.resolve();
  /** A change of a row that is there: one at a time, each one with the row as the last one left it. A look, a scan of the private balance and an arrival can come together. */
  const turn = <T>(change: () => Promise<T>): Promise<T> => {
    const done = turns.then(change);
    turns = ended(done);
    return track(done);
  };

  const show = (s: Session): void => {
    if (session === s) set({ transactions: [...s.rows.values()].map((x) => x.r).sort((a, b) => b.submittedAt - a.submittedAt) });
  };

  /**
   * The network as the list shows it now. None: the user removed it, or hid the testnets, or the list is
   * not read yet (it then has the built-in networks with their own RPCs). The wallet asks such a network
   * nothing, and sends nothing there.
   */
  const networkOf = (chainId: number): NetworkInfo | undefined => {
    const list = networks.getState();
    return list.phase === 'ready' ? shownNetworks(list).find((m) => m.chainId === chainId) : undefined;
  };
  const rpcNow = (chainId: number): string | null => {
    const n = networkOf(chainId);
    return n ? rpcOf(n) : null;
  };

  /** Writes a row as it is now, and shows it. Only in a `turn`. */
  const save = async (s: Session, before: Row, next: Row): Promise<Row> => {
    const others = [...new Set([...(next.r.others ?? []), ...hashesOf(next)])].filter((h) => h !== next.r.hash);
    const r: TxRecord = { ...next.r };
    delete r.others;
    if (others.length) r.others = others;
    const row: Row = isOver(r) ? { r, versions: [] } : { ...next, r };
    const write = async (db: Pick<SharedSql, 'run'>): Promise<void> => {
      await db.run('UPDATE transactions SET hash = ?, kind = ?, status = ?, to_address = ?, submitted_at = ?, block_number = ?, confirmed_at = ?, metadata = ? WHERE id = ?', [
        r.hash ?? '', r.kind, r.status, r.to, r.submittedAt, r.blockNumber, r.confirmedAt, metadataText(row), r.id,
      ]);
      const old = before.r;
      if (old.token !== r.token || old.symbol !== r.symbol || old.decimals !== r.decimals || old.amount !== r.amount) {
        await db.run('UPDATE transaction_assets SET token_address = ?, symbol = ?, decimals = ?, amount = ? WHERE tx_id = ? AND leg = 0', [r.token ?? NATIVE, r.symbol, r.decimals, r.amount, r.id]);
      }
    };
    // One transaction: another replacement's amount must not stand beside this one's hash.
    await s.db.transaction(write);
    s.rows.set(r.id, row);
    show(s);
    return row;
  };
  /** Changes a row, unless it changed since `seen`: what was read then says nothing of the row as it is now. */
  const change = (s: Session, seen: Row, next: Row): Promise<Row | null> => turn(async () => (s.rows.get(seen.r.id) === seen ? save(s, seen, next) : null));

  /** A new row. The record first: if it fails, nothing is sent. A transaction on the network that the wallet does not know is the one result that must not happen. */
  const add = async (s: Session, row: Row, source: 'local' | 'sponsor' | 'site' | 'broadcaster'): Promise<Row> => {
    const { r } = row;
    try {
      // One transaction: a row without its asset would show as a send of nothing.
      await track(
        s.db.transaction(async (tx) => {
          await tx.run(
            `INSERT INTO transactions (id, chain_id, hash, wallet_address, kind, status, to_address, submitted_at, source, metadata)
             VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
            [r.id, r.chainId, r.hash ?? '', r.account, r.kind, r.to, r.submittedAt, source, metadataText(row)],
          );
          await tx.run(
            `INSERT INTO transaction_assets (tx_id, leg, direction, chain_id, token_address, symbol, decimals, amount)
             VALUES (?, 0, 'out', ?, ?, ?, ?, ?)`,
            [r.id, r.chainId, r.token ?? NATIVE, r.symbol, r.decimals, r.amount],
          );
        }),
      );
    } catch (e) {
      throw new SendError(`Nothing was sent: the wallet could not record the transaction. ${e instanceof Error ? e.message : String(e)}`);
    }
    s.rows.set(r.id, row);
    show(s);
    return row;
  };
  /** One that was not sent: it is not history. Only in a `turn`. */
  const forget = async (s: Session, id: string): Promise<void> => {
    // The asset row goes with it (ON DELETE CASCADE).
    await s.db.run('DELETE FROM transactions WHERE id = ?', [id]);
    // Also from an unlock that read the row before this.
    for (const x of new Set([s, session])) {
      if (x?.rows.delete(id)) show(x);
    }
  };

  const laneOf = (s: Session, chainId: number, address: string): Lane => {
    const account = address.toLowerCase();
    const key = `${chainId}:${account}`;
    let lane = s.lanes.get(key);
    if (!lane) s.lanes.set(key, (lane = { chainId, account, rpc: rpcNow(chainId), steps: Promise.resolve(), looks: 0, often: 0, silent: 0, calm: 0, missed: new Set(), era: 0 }));
    return lane;
  };
  const rowsIn = (s: Session, lane: Lane): Row[] => [...s.rows.values()].filter((x) => x.r.chainId === lane.chainId && x.r.account === lane.account);
  /** The rows that the chain can still change. One with no hash yet is not one of them: the private balance's scan finds it (`spend.ts`). */
  const openIn = (s: Session, lane: Lane): Row[] => rowsIn(s, lane).filter((x) => !isOver(x.r) && x.versions.length);
  /** The next step of the lane, after the ones before it. */
  const step = <T>(lane: Lane, job: () => Promise<T>): Promise<T> => {
    const done = lane.steps.then(job);
    lane.steps = ended(done);
    return done;
  };

  /** When the lane looks next. Never: nothing is open, the network is not in the list, or the wallet is locked. */
  const plan = (s: Session, lane: Lane, pause?: number): void => {
    clearTimeout(lane.timer);
    const rows = openIn(s, lane);
    if (session !== s || !rows.length || !networkOf(lane.chainId)) return;
    lane.looks += 1;
    // The first looks come sooner: many networks have a block each second, and the next transaction can wait for this one.
    const often = Date.now() < lane.often;
    const waits = rows.some((x) => x.r.status === 'pending' && x.takenAt === undefined);
    const rare = Math.min(watchMs, LONG_LOOK_MS);
    const next = !waits ? pollMs * 2 ** lane.calm : often ? Math.min(pollMs, lane.looks * 1_000) : rare;
    const most = !waits ? FINAL_LOOK_MS : often ? rare : Math.min(watchMs, FINAL_LOOK_MS);
    lane.timer = setTimeout(
      () => {
        const { era } = lane;
        step(lane, () => look(s, lane, era))
          // A write failed: the row stays as it was, and the next look finds the same.
          .catch(() => {})
          .finally(() => plan(s, lane));
      },
      pause ?? Math.min(next * 2 ** lane.silent, most),
    );
  };
  /** Something new: a transaction, an unlock, another RPC. The lane looks often again. */
  const wake = (s: Session, lane: Lane, pause?: number): void => {
    Object.assign(lane, { rpc: rpcNow(lane.chainId), looks: 0, often: Date.now() + watchMs, silent: 0, calm: 0 });
    plan(s, lane, pause);
  };

  /**
   * One look at each open row of the lane, and what comes of it: its end, its wait, or the same signed
   * transaction once more. Only in a `step`. An answer that is not clear changes nothing.
   */
  const look = async (s: Session, lane: Lane, era: number): Promise<void> => {
    const n = networkOf(lane.chainId);
    const rows = openIn(s, lane);
    if (session !== s || lane.era !== era || !n || !rows.length) return;
    const rpc = rpcOf(n);
    /** Not after a lock, and not with the answers of an RPC that the user replaced. */
    const live = (): boolean => session === s && lane.era === era && rpcNow(lane.chainId) === rpc;
    const provider = providerFor(n, 3, false);
    /** Undefined: no clear answer. */
    const ask = <T>(p: Promise<T>): Promise<T | undefined> => p.catch(() => undefined);
    let clear = true;
    let moved = false;
    try {
      const [used, ...receipts] = await Promise.all([
        rows.some((x) => x.r.nonces) ? ask(provider.getTransactionCount(lane.account, 'latest')) : 0,
        ...rows.map(async (x) => {
          const all = await Promise.all(hashesOf(x).map((h) => ask(receiptOf(provider, n, h))));
          return all.find((r) => r) ?? (all.includes(undefined) ? undefined : null);
        }),
      ]);
      if (!live()) return;
      const isSame = (r: TxRecord, got: TransactionReceipt): boolean => r.hash === got.hash && r.blockNumber === got.blockNumber && r.status === (got.status ? 'confirmed' : 'failed');
      const needsHeads = rows.some(({ r }, i) => (receipts[i] ? isSame(r, receipts[i]) : receipts[i] === null && r.blockNumber === null && !!r.nonces && used !== undefined && used > r.nonces[0]!));
      const { height, final } = needsHeads ? await headsOf(provider) : { height: null, final: null };
      for (const [i, x] of rows.entries()) {
        if (!live()) return;
        const { r, versions, takenAt } = x;
        const got = receipts[i];
        const nonce = r.nonces?.[0];
        if (got) {
          lane.missed.delete(r.id);
          if (isSame(r, got)) {
            if (final !== null && got.blockNumber <= final) await change(s, x, { r: { ...r, final: undefined }, versions });
            else clear &&= final !== null;
            continue;
          }
          moved = true;
          const own = versions.find((v) => v.hash === got.hash)!;
          if (own.kind === 'site' && got.status) logs.set(r.id, got.logs);
          await change(s, x, { r: { ...withShown(r, own), status: got.status ? 'confirmed' : 'failed', blockNumber: got.blockNumber, confirmedAt: r.confirmedAt ?? Date.now(), final: false }, versions });
        } else if (got === undefined) {
          clear = false;
        } else if (r.blockNumber !== null) {
          // A reorg took it out of its block: it waits again. Two looks that agree: one can meet a node that has not read the block yet.
          moved = true;
          if (!lane.missed.delete(r.id)) lane.missed.add(r.id);
          else await change(s, x, { r: { ...withShown(r, versions.at(-1)!), status: 'pending', blockNumber: null, confirmedAt: null, final: undefined }, versions });
        } else if (nonce === undefined) {
          // Another sent it, or it is from before the wallet kept the nonces: the chain shows no end of one that is lost.
          const isUnknown = async (): Promise<boolean> => live() && (await knownBy(n, r.hash!)) === 'unknown' && live();
          if (Date.now() < lane.often || !(await isUnknown())) continue;
          await sleep(pollMs);
          if (await isUnknown()) await change(s, x, { r: { ...r, status: 'failed', confirmedAt: Date.now() }, versions });
        } else if (used === undefined) {
          clear = false;
        } else if (used > nonce) {
          // Another transaction has its nonce. This is its end when no reorg can take that one away: the
          // block that had it is final, and is still the same one. Every RPC has that block, and few have its state.
          if (height === null || final === null) clear = false;
          const block = takenAt && (final === null || final < takenAt.height ? takenAt.hash : await blockHashAt(provider, takenAt.height));
          if (takenAt && block === undefined) clear = false;
          else if (block && block === takenAt?.hash) {
            if (final === null || final < takenAt.height) continue;
            const known = await Promise.all(hashesOf(x).map((h) => knownBy(n, h)));
            if (!known.every((k) => k === 'unknown')) clear = false;
            else if (live()) await change(s, x, { r: { ...r, status: 'failed', confirmedAt: Date.now() }, versions });
          } else if (height !== null) {
            // The hash first: a reorg between the two gives a hash that the final block does not have.
            const hash = await blockHashAt(provider, height);
            const then = await ask(provider.getTransactionCount(lane.account, height));
            if (!hash || then === undefined) clear = false;
            else if (then > nonce && live()) await change(s, x, { r, versions, takenAt: { height, hash } });
          }
        } else {
          // A reorg gave the nonce back.
          const now = takenAt === undefined ? x : await change(s, x, { r, versions });
          const { hash, signed } = versions.at(-1)!;
          // Only the newest: it replaced the others.
          if (!now || !hash || !signed || [...running].some((y) => y.hash === hash)) continue;
          if (Date.now() - (given.get(givenKey(n, hash)) ?? 0) < lagMs) continue;
          const known = await knownBy(n, hash);
          if (known === 'silent') clear = false;
          if (known !== 'unknown' || !live()) continue;
          given.set(givenKey(n, hash), Date.now());
          // What the RPC says to it changes nothing.
          await broadcast(n, signed, false).catch(() => {});
        }
      }
    } finally {
      provider.destroy();
      if (lane.era === era) {
        lane.silent = clear ? 0 : lane.silent + 1;
        lane.calm = moved ? 0 : lane.calm + 1;
      }
    }
  };

  /**
   * Records a signed transaction, then sends it: one step of its lane. Rejects with the RPC's own error,
   * and no record, when the RPC refused it. Gives false when the RPC gave no clear answer: it can still
   * arrive, and it shows as pending. One with the nonce of an open row joins that row.
   */
  const launch = (s: Session, n: NetworkInfo, signed: string, fresh: TxRecord, source: 'local' | 'site', until: number): Promise<boolean> => {
    const lane = laneOf(s, fresh.chainId, fresh.account);
    // Before any wait: a lock now cannot let another unlock take the same nonces.
    const run = { chainId: fresh.chainId, account: lane.account, nonces: fresh.nonces ?? [], hash: fresh.hash!, user: source === 'local' };
    running.add(run);
    return track(step(lane, () => launchNow(s, lane, n, signed, fresh, source, until))).finally(() => {
      running.delete(run);
      wake(s, lane);
    });
  };
  const launchNow = async (s: Session, lane: Lane, n: NetworkInfo, signed: string, fresh: TxRecord, source: 'local' | 'site', until: number): Promise<boolean> => {
    inTime(until);
    const hash = fresh.hash!;
    const version: Version = { ...shownOf(fresh), signed };
    const same = rowsIn(s, lane).find((x) => x.r.hash === hash || x.r.others?.includes(hash) || hashesOf(x).includes(hash));
    const before = same ?? (fresh.nonces && openIn(s, lane).find((x) => x.r.nonces?.[0] === fresh.nonces![0]));
    /** The row with this transaction as its newest. Null: the row keeps the end that a block gave it. */
    let after: Row | null = null;
    if (!before) after = await add(s, { r: fresh, versions: [version] }, source);
    else if (!same || same.r.blockNumber === null) {
      const r: TxRecord = { ...withShown(before.r, version), status: 'pending', blockNumber: null, confirmedAt: null, final: undefined };
      after = await change(s, before, { r, versions: [...before.versions.filter((v) => v.hash !== hash), version] }).catch((e: unknown) => {
        throw new SendError(`Nothing was sent: the wallet could not record the transaction. ${e instanceof Error ? e.message : String(e)}`);
      });
    }
    // The RPC as it is now: the user can change it while the transaction is on its way.
    const now = (session === s && networkOf(fresh.chainId)) || n;
    try {
      await broadcast(now, signed);
      given.set(givenKey(now, hash), Date.now());
      return true;
    } catch (error) {
      if (!refused(error)) return false;
      // The RPC can refuse one that it has: a request that ethers sent two times.
      if (after && (await knownBy(now, hash)) !== 'unknown') return false;
      const undone = after;
      const isUndone = await turn(async () => {
        if (!undone) return;
        if (!before) await forget(s, undone.r.id);
        else if (s.rows.get(undone.r.id) === undone) await save(s, undone, before);
      }).then(() => true, () => false);
      // The record stays, so its worker sends it again: it shows as pending, and the user must not read that nothing was sent.
      if (!isUndone) return false;
      throw error;
    }
  };

  /** The rows with a nonce of an address, and the launches that run. */
  const takenOf = (chainId: number, address: string) => {
    // Without the history, a new transaction could replace one that waits.
    if (!session || state.phase !== 'ready') throw new SendError('The history of the transactions is not open. Nothing was sent.', 'invalid');
    const lane = laneOf(session, chainId, address);
    return { s: session, lane, runs: [...running].filter((x) => x.chainId === chainId && x.account === lane.account) };
  };
  /**
   * The first nonce that is free. Null while the last transaction is not in a block, and while that is
   * not clear, or the RPC changed meanwhile. `count`: that many in a row.
   */
  const freeNonce = async (chainId: number, address: string, count: number, n: NetworkInfo, era: number): Promise<number | null> => {
    const { s, lane, runs } = takenOf(chainId, address);
    if (runs.length) return null;
    await look(s, lane, era);
    const provider = providerFor(n);
    try {
      const [latest, counted] = await Promise.all([provider.getTransactionCount(address, 'latest'), provider.getTransactionCount(address, 'pending')]);
      const rows = rowsIn(s, lane);
      // A row from before the wallet kept the nonces: nobody knows its nonce.
      if (rows.some(({ r }) => r.status === 'pending' && r.hash && !r.nonces)) return null;
      // The pending count has the transactions in blocks too. A lower one is late.
      let free = Math.max(latest, counted);
      // In a block, and the count does not have it: the count is late, or a local chain started again from nothing.
      for (const { r } of rows) {
        if (r.blockNumber === null || !r.nonces || r.nonces[0]! < latest) continue;
        const known = await knownBy(n, r.hash!);
        if (known === 'known') free = Math.max(free, r.nonces.at(-1)! + 1);
        else if (known === 'silent' || !isOver(r)) return null;
      }
      // A pending one waits for its block. Not one whose nonce another transaction has, and not one
      // behind a gap (a site can choose any nonce): that one waits for the ones before it.
      const waits = ({ r }: Row): boolean => r.status === 'pending' && !!r.nonces && r.nonces[0]! >= latest && r.nonces[0]! < free + count;
      // The answers of an RPC that the user replaced: the next round asks the new one.
      return rows.some(waits) || lane.era !== era || rpcNow(chainId) !== rpcOf(n) ? null : free;
    } finally {
      provider.destroy();
    }
  };
  const nonces: Nonces = {
    ...createTurns(),
    until: () => Date.now() + waitMs,
    next: async (chainId, address, count = 1, until = Date.now() + waitMs) => {
      const s = session;
      const mine = { chainId, account: address.toLowerCase() };
      /** The network as it is now: the user can remove it, or change its RPC, while the transaction waits. */
      const here = (): NetworkInfo => {
        if (session !== s) throw new SendError(WAS_LOCKED, 'invalid');
        const n = networkOf(chainId);
        if (!n) throw new SendError(NO_NETWORK, 'invalid');
        return n;
      };
      let waited = false;
      const expired = (): SendError =>
        new SendError(waited || state.transactions.some((t) => t.chainId === chainId && t.account === mine.account && t.status === 'pending') ? STILL_WAITS : TOO_LATE, 'network');
      let timer: ReturnType<typeof setTimeout> | undefined;
      // The limit is on the whole: an RPC that stalls can take longer than that for one answer.
      const late = new Promise<never>((_, no) => {
        timer = setTimeout(() => no(expired()), Math.max(0, until - Date.now()));
      });
      late.catch(() => {});
      try {
        for (;;) {
          const n = here();
          const { lane, runs } = takenOf(chainId, address);
          // Not in line behind one that is on its way out: that one waits for its RPC.
          const { era } = lane;
          const free = runs.length ? null : await Promise.race([step(lane, () => freeNonce(chainId, address, count, n, era)), late]);
          here();
          if (Date.now() > until) throw expired();
          if (free !== null) return free;
          waited = true;
          if (!state.waiting?.includes(mine)) set({ waiting: [...(state.waiting ?? []), mine] });
          await Promise.race([sleep(Math.min(pollMs, 1_000)), late]);
        }
      } finally {
        clearTimeout(timer);
        const left = state.waiting?.filter((x) => x !== mine);
        if (left && left.length !== state.waiting!.length) set({ waiting: left.length ? left : undefined });
      }
    },
    holdsBack: async (chainId, address, nonce) => {
      const { s, lane, runs } = takenOf(chainId, address);
      if (runs.some((x) => x.user && x.nonces.some((y) => y >= nonce))) return true;
      const users = rowsIn(s, lane).filter(({ r }) => r.kind !== 'site' && r.nonces?.some((x) => x >= nonce));
      // One that is over, and the count does not have it: the RPC is behind, or a local chain started again.
      const n = networkOf(chainId);
      return users.some(({ r }) => !isOver(r)) || (await Promise.all(users.map(async ({ r }) => !n || (await knownBy(n, r.hash!)) !== 'unknown'))).some(Boolean);
    },
  };

  /** A pending record of `entry`. */
  const recordOf = (entry: TrackEntry & Pick<TxRecord, 'tokenId' | 'nullifiers' | 'commitments'>, hash: string | null, account: string): TxRecord => ({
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
      const s: Session = { db, rows: new Map(), lanes: new Map(), off: () => {} };
      session = s;
      nonces.reset();
      set({ phase: 'opening', transactions: [], error: null, waiting: undefined });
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
        for (const r of rows) {
          // Recorded since the read.
          if (s.rows.has(r.id)) continue;
          s.rows.set(
            r.id,
            rowFrom(
              {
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
              },
              r.metadata,
            ),
          );
        }
        show(s);
        set({ phase: 'ready' });
        for (const { r } of s.rows.values()) if (!isOver(r)) laneOf(s, r.chainId, r.account);
        for (const lane of s.lanes.values()) wake(s, lane);
        // The list is read, a network is back, or it has another RPC: that one is asked at once, and gets what it does not know.
        s.off = networks.subscribe(() => {
          if (session !== s) return;
          for (const lane of s.lanes.values()) {
            if (rpcNow(lane.chainId) === lane.rpc) continue;
            lane.era += 1;
            // Not behind a look at the old RPC, which can hang for half a minute: that one ends with no change. A launch is waited for.
            if (![...running].some((x) => x.chainId === lane.chainId && x.account === lane.account)) lane.steps = Promise.resolve();
            wake(s, lane, 0);
          }
        });
      } catch (e) {
        if (session === s) set({ phase: 'error', error: `The transactions did not open: ${e instanceof Error ? e.message : String(e)}` });
      }
    },
    close: () => {
      const s = session;
      s?.off();
      for (const lane of s?.lanes.values() ?? []) clearTimeout(lane.timer);
      session = null;
      nonces.reset();
      logs.clear();
      given.clear();
      set({ phase: 'locked', transactions: [], error: null, waiting: undefined });
      // Not before the writes end: the record of a launch that runs has its signed transaction.
      return writes.then(() => s?.rows.clear());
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

    submit: (n, signed, entry, account, source, until = Date.now() + waitMs) => {
      const s = session;
      if (!s) return Promise.reject(new Error('Unlock the wallet first.'));
      const hash = Transaction.from(signed).hash!;
      return launch(s, n, signed, recordOf(entry, hash, account), source, until).then((answered) => ({ hash, answered }));
    },

    expect: async (entry, { nullifiers, commitments }, account, source) => {
      const s = session;
      if (!s) throw new SendError(WAS_LOCKED, 'invalid');
      if (state.phase !== 'ready') throw new SendError('The history of the transactions is not open. Nothing was sent.', 'invalid');
      const r = recordOf({ ...entry, nullifiers, commitments }, null, account);
      await add(s, { r, versions: [] }, source);
      return r.id;
    },

    settle: (id, end) => {
      const s = session;
      return turn(async () => {
        const x = session === s ? s?.rows.get(id) : undefined;
        if (!s || !x || x.r.status === 'confirmed') return;
        const { r } = x;
        if (typeof end === 'object') {
          // It has a hash that is looked for, or this hash has its end in a block.
          if (r.hash && (r.status === 'pending' || (r.hash === end.hash && r.blockNumber !== null))) return;
          // The row keeps its ID: its asset row refers to it. A failed transaction in a block goes too: the spend went through in another one.
          const found: TxRecord = { ...r, hash: end.hash, status: 'pending', blockNumber: null, confirmedAt: null, final: undefined };
          await save(s, x, { r: found, versions: [shownOf(found)] });
          return wake(s, laneOf(s, r.chainId, r.account));
        }
        if (r.hash) return;
        if (end === 'refused') return forget(s, id);
        if (r.status === 'pending') await save(s, x, { r: { ...r, status: 'failed', confirmedAt: Date.now() }, versions: [] });
      });
    },

    arrived: (id, arrival) => {
      const s = session;
      return turn(async () => {
        const x = session === s ? s?.rows.get(id) : undefined;
        if (s && x && !x.r.arrival) await save(s, x, { ...x, r: { ...x.r, arrival } });
      });
    },

    send: (p) => {
      const s = session;
      if (!s) return Promise.reject(new Error('Unlock the wallet first.'));
      if (p.from === 'sponsor' || p.from === 'broadcaster' || p.fromAddress === null) return Promise.reject(new SendError('Another sends this spend (the sponsor or a broadcaster), not the wallet.', 'invalid'));
      const { from, fromAddress } = p;
      // The network of the preview, as the list has it now: its RPC, and its chain ID for the signature.
      const now = (): NetworkInfo => {
        const n = networkOf(p.chainId);
        if (n?.key !== p.network) throw new SendError(NO_NETWORK, 'invalid');
        return n;
      };
      try {
        now();
      } catch (e) {
        return Promise.reject(e);
      }
      if (from === 'site' && !sites) return Promise.reject(new SendError('This wallet does not send from the address of a site.', 'invalid'));
      // The minute starts at the user's yes.
      const until = nonces.until();
      // An EIP-7702 call is type 4, with the EIP-1559 fees.
      const delegates = !!p.call?.authorizationList?.length || !!p.call?.delegateTo;
      if (delegates && p.gasPrice != null) return Promise.reject(new SendError('This network has no EIP-1559 fees for this transaction.', 'invalid'));
      // The address's own authorization takes the next nonce.
      const count = p.call?.delegateTo ? 2 : 1;
      const job = async (nonce: number): Promise<string> => {
        const n = now();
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
            // Signed, it goes out: this is the last moment to stop it.
            now();
            inTime(until);
            signed = await signer.signTransaction(tx);
          } catch (e) {
            throw mapError(e);
          }
          const hash = Transaction.from(signed).hash!;
          // Another unlock can have given the same nonce meanwhile.
          if (session !== s) throw new SendError(WAS_LOCKED, 'invalid');
          const answered = await launch(s, n, signed, recordOf({ ...p, nonces: Array.from({ length: count }, (_, i) => nonce + i) }, hash, fromAddress), 'local', until).catch((e: unknown) => {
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
      // The network stays in the list until the transaction is out, or is not sent.
      let release: () => void;
      try {
        release = networks.hold(p.chainId);
      } catch (e) {
        return Promise.reject(mapError(e));
      }
      return nonces
        .turn(p.chainId, fromAddress, async () => {
          live();
          const nonce = await nonces.next(p.chainId, fromAddress, count, until).catch((e: unknown) => {
            throw mapError(e);
          });
          live();
          return track(job(nonce));
        })
        .finally(release);
    },
  };
};
