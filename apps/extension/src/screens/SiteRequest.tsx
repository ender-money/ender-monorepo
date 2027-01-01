/** What a site asks for, and the user's answer: in a sheet over the side panel, or in the request's own window. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { short } from '@ender/design';
import { useStore } from '@ender/react';

import { Button, Card, Caution, Checkbox, Disclosure, Help, Icon, IconButton, KeyValue, LinkButton, Notice, Num, Sigil, Usd, lessMotion } from '../ui';
import { NetworkIcon } from '../ui/NetworkIcon';
import { dappName } from '../registry';
import { useWallet } from '../wallet';
import type { SiteRequest, TxPreview } from '../wallet';
import { tokenAt } from '../wallet/holdings';
import { feeText } from './form';

/** The site as the browser gave it: its host, with the scheme when it is not https (a page on this computer). */
export const siteName = (origin: string): string => {
  const url = new URL(origin);
  return url.protocol === 'https:' ? url.host : `${url.protocol}//${url.host}`;
};

/** What a site asks for, after its name. */
const wants = (request: SiteRequest): string =>
  request.kind === 'connect'
    ? 'wants to connect'
    : request.kind === 'sign'
      ? 'wants you to sign a message'
      : request.kind === 'transaction'
        ? 'wants to send a transaction'
        : `wants to send ${request.calls.length === 1 ? 'a call' : `${request.calls.length} calls`} in one transaction`;
export const requestTitle = (request: SiteRequest): string => `${siteName(request.origin)} ${wants(request)}`;

type Transaction = Extract<SiteRequest, { kind: 'transaction' | 'calls' }>;
const sends = (r: SiteRequest): r is Transaction => r.kind === 'transaction' || r.kind === 'calls';

/**
 * The question that a surface shows, and the user's answer. The question leaves the list at the
 * answer. A transaction that the user approved here stays on the screen until the network's answer
 * (`sending`), or until the user closes it. One that was not sent shows with the reason (`error`)
 * before the next question, in each surface, also one that opens later: the core keeps it.
 */
export const useQuestion = () => {
  const wallet = useWallet();
  const { requests, failed, waiting } = useStore(wallet.sites);
  const [sent, setSent] = useState<Transaction | null>(null);
  const refusal = sent ? undefined : failed[0];
  const request = sent ?? refusal?.request ?? requests[0];
  const answer = (approve: boolean): void => {
    if (!request || sent || refusal) return;
    // A question that is not there any more (answered in another page) has nothing to answer.
    if (!approve || !sends(request)) return void wallet.sites.answer(request.id, approve).catch(() => {});
    setSent(request);
    // The core's list has a refusal before this ends.
    const done = (): void => setSent((s) => (s === request ? null : s));
    wallet.sites.answer(request.id, true).then(done, done);
  };
  return {
    request,
    sending: !!sent,
    /** The last transaction from its address is not in a block yet: this one goes out after it. */
    waiting: !!sent && waiting.some((w) => w.network === sent.network && w.address === sent.address.toLowerCase()),
    error: refusal?.error ?? null,
    answer,
    /** Closes the network's refusal. */
    dismiss: () => void (refusal && wallet.sites.dismiss(refusal.request.id).catch(() => {})),
    /** Closes a transaction that is on its way: the core goes on with it. */
    leave: () => setSent(null),
  };
};
export type Question = ReturnType<typeof useQuestion>;

/** A refusal in the wallet's own words, and not the network's: nothing went out (`STILL_WAITS` in the SDK). */
const OWN_WORDS = /^Your last transaction /;
const AGREE_PENDING = 'Send it before the check ends';
const AGREE_DANGER = 'I read the warnings, and I want to send it';

/**
 * The head of a question. The origin is the title, and it always shows whole: the browser gave it, and
 * the end of a long host says whose it is. It breaks after a dot. The registry's name of the dapp on
 * that host stands below it, and never in its place. A question shows no icon of the site: a copy of a
 * known site's logo is a tool of a fake site, and here the user decides whether to trust it. The lists
 * of the sites that the user connected show the icon (`SiteMark`). `onClose`: none in the request's own window.
 */
export const SiteRequestHead = ({ request, onClose }: { request: SiteRequest; onClose?: () => void }) => {
  const site = siteName(request.origin);
  const known = dappName(request.origin);
  return (
    <header className="sheet-top request-host" data-long={site.length > 100 ? 'very' : site.length > 48 || undefined}>
      {onClose && <IconButton icon="close" label="Close" onClick={onClose} />}
      <h2 data-origin>
        {site.split(/(?<=\.)/).map((part, i) => (
          <span key={i}>{part}</span>
        ))}
      </h2>
      <p>{wants(request)}</p>
      {known && (
        <p className="request-dapp" data-dapp>
          <Icon name="check" size={14} />
          {known}, in Ender's registry
        </p>
      )}
    </header>
  );
};

/** How much of a warning must be in view to count as seen, in pixels: more than a line of it. */
const SEEN = 24;
/**
 * The first warning with danger, while none of them is in view: the check ends after some seconds,
 * and the user can be down in the details by then. Nothing scrolls by itself. `box`: where the
 * warnings are. `texts`: theirs, and a new list starts a new look.
 */
const useUnseen = (box: RefObject<HTMLElement | null>, texts: string): boolean => {
  const [unseen, setUnseen] = useState(false);
  useEffect(() => {
    setUnseen(false);
    const notices = [...(box.current?.querySelectorAll('[data-warning=danger]') ?? [])].map((w) => w.closest('.notice') ?? w);
    if (!notices.length) return;
    const seen = new Map<Element, boolean>();
    const look = new IntersectionObserver(
      (entries) => {
        for (const e of entries) seen.set(e.target, e.intersectionRect.height >= Math.min(SEEN, e.boundingClientRect.height));
        setUnseen(![...seen.values()].includes(true));
      },
      { threshold: Array.from({ length: 21 }, (_, i) => i / 20) },
    );
    for (const n of notices) look.observe(n);
    return () => look.disconnect();
  }, [box, texts]);
  return unseen;
};

/** What the site asks for, and the two answers. "It calls itself" has the site's own words, where the registry does not know its host. */
export const SiteRequestBody = ({ question }: { question: Question & { request: SiteRequest } }) => {
  const { request, sending, waiting, error, answer, dismiss, leave } = question;
  // A transaction whose check runs, or that has a warning with danger, takes a second step: the box.
  const dangers = sends(request) && request.preview.status === 'done' ? request.preview.warnings.filter((w) => w.danger) : [];
  const care = sends(request) ? (request.preview.status === 'pending' ? AGREE_PENDING : dangers.length ? AGREE_DANGER : null) : null;
  const [agreed, setAgreed] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const unseen = useUnseen(root, JSON.stringify([request.id, ...dangers.map((w) => w.text)]));
  const show = (): void => {
    const first = root.current?.querySelector('[data-warning=danger]')?.closest<HTMLElement>('.notice');
    if (!first) return;
    first.scrollIntoView({ block: 'center', behavior: lessMotion() ? 'auto' : 'smooth' });
    // The button goes away: a reader goes on at the warning.
    first.tabIndex = -1;
    first.focus({ preventScroll: true });
  };
  return (
    <div ref={root} className="request" data-request={request.kind}>
      <RequestDetails request={request} error={error} />
      <div className="request-actions">
        {error !== null ? (
          <Button variant="secondary" size="lg" onClick={dismiss}>
            Close
          </Button>
        ) : (
          <>
            {sending && (
              <p className="caption center" role="status">
                {waiting && 'Waiting for your last transaction… '}You can close this: it goes on.
              </p>
            )}
            {unseen && !sending && (
              <div className="request-danger" data-part="danger-line">
                <span>
                  {dangers[0]?.text}
                  {dangers.length > 1 && ` (and ${dangers.length - 1} more)`}
                </span>
                <LinkButton onClick={show}>Show</LinkButton>
              </div>
            )}
            {care && !sending && (
              <Checkbox checked={agreed === care} onChange={(on) => setAgreed(on ? care : null)}>
                {care}
              </Checkbox>
            )}
            <div className="trio">
              <Button variant="secondary" size="lg" onClick={() => (sending ? leave() : answer(false))}>
                {sending ? 'Close' : 'Reject'}
              </Button>
              <Button size="lg" busy={sending} disabled={!!care && agreed !== care} onClick={() => answer(true)}>
                {request.kind === 'connect' ? 'Connect' : request.kind === 'sign' ? 'Sign' : waiting ? 'Waiting…' : sending ? 'Sending…' : 'Send'}
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};

/** One of the wallet's addresses, with its picture. */
const Address = ({ label, address }: { label: string; address: string }) => (
  <KeyValue label={label}>
    <span className="with-mark">
      <Sigil seed={address} size={22} />
      <span className="mono" data-part="from">
        {short(address)}
      </span>
    </span>
  </KeyValue>
);

const RequestDetails = ({ request, error }: { request: SiteRequest; error: string | null }) => {
  const box = useRef<HTMLDivElement>(null);
  // The network's refusal is on top. A user who scrolled down before the send must see it.
  useLayoutEffect(() => {
    if (error !== null) box.current?.scrollTo(0, 0);
  }, [error]);
  return (
    <div ref={box} className="request-details">
      {error !== null && (
        <>
          <Notice tone="negative">
            <span data-part="refused">Ender could not send it. {OWN_WORDS.test(error) ? error : `The network said: ${error}`}</span>
          </Notice>
          {/insufficient funds|not enough/i.test(error) && <p className="caption">{fundsHint(request)}</p>}
        </>
      )}
      {request.risk && <Notice tone="negative">{request.risk}</Notice>}
      {request.kind === 'connect' ? (
        <Card>
          {request.name && !dappName(request.origin) && <KeyValue label="It calls itself">{request.name}</KeyValue>}
          {/* The address is only for this site: new, or the one that it got before. */}
          <Address label={request.known ? 'Its address, as before' : 'A new address for it'} address={request.address} />
          <KeyValue label="It sees">This address and its funds</KeyValue>
          <KeyValue label="Hidden">Everything else in your wallet</KeyValue>
        </Card>
      ) : request.kind === 'sign' ? (
        <>
          {request.typed && (
            <>
              {/* Above the two parts: they can fill the screen, and this line says what they can do. */}
              <Caution help="With a permit, the site can move tokens from this address, with no other question. Sign only if you know what this message does.">It can be a permit: the site could then move your tokens.</Caution>
              <p className="caption">
                Domain
                <Help name="Domain">The contract and the network that the signature is for.</Help>
              </p>
              <pre className="message" tabIndex={0} aria-label="The domain of the typed data" data-part="domain">
                {request.typed.domain}
              </pre>
              <p className="caption">Message</p>
            </>
          )}
          <pre className="message" tabIndex={0} aria-label="The message to sign" data-part="message">
            {request.message}
          </pre>
          {!request.typed && <Caution help="A signature can give a site rights over this address.">Sign only a message that you understand.</Caution>}
          <Card>
            <Address label="Signs as" address={request.address} />
            {request.typed && <KeyValue label="Type">{request.typed.primaryType}</KeyValue>}
          </Card>
        </>
      ) : (
        <TransactionPart request={request} />
      )}
    </div>
  );
};

/** What a user must do today to pay from a site's address: no form pays from it yet. */
const fundsHint = (request: SiteRequest): string =>
  `This site's address pays for what the site sends. To add funds to it, open Send, pay from one of your accounts, and paste this address as the receiver: ${request.address}`;

/**
 * A site's transaction or batch. A danger is on top, then what the site's address would lose and get,
 * then what each call does, who pays, and the most fee. The receiver, each call's parts and the data
 * are one click away, in "Details".
 */
const TransactionPart = ({ request }: { request: Transaction }) => {
  const wallet = useWallet();
  const { tokens } = useStore(wallet.portfolio);
  const { networks } = useStore(wallet.networks);
  const network = networks.find((n) => n.key === request.network);
  const native = tokenAt(tokens, request.network, null);
  const symbol = network?.nativeCurrency.symbol ?? native.symbol;
  // What the site's address pays: rounded up.
  const money = (text: string) => (
    <>
      <Num value={text} round="up" /> {symbol}
      {native.price !== null && Number(text) > 0 && (
        <span className="caption">
          {' · '}
          <Usd value={Number(text) * native.price} round="up" />
        </span>
      )}
    </>
  );
  const { preview } = request;
  return (
    <>
      {preview.status === 'done' &&
        preview.warnings
          .filter((w) => w.danger)
          .map((w, i) => (
            <Notice key={i} tone="negative">
              <span data-warning="danger">{w.text}</span>
            </Notice>
          ))}
      {request.kind === 'calls' && request.delegates && (
        <Caution
          help={
            <span data-part="delegates">
              This transaction changes the site's address for good: it gets the code of a smart account (Simple7702Account), which lets it send several calls in one transaction. The address keeps this
              code after this transaction. Your other addresses do not change.
            </span>
          }
        >
          Makes this address a smart account, for good.
        </Caution>
      )}
      {preview.status === 'done' && !preview.simulated && <Caution>Not simulated: these lines come from its data only.</Caution>}
      {preview.status === 'done' &&
        preview.warnings
          .filter((w) => !w.danger)
          .map((w, i) => (
            <Caution key={i}>
              <span data-warning="note">{w.text}</span>
            </Caution>
          ))}
      <Changes preview={preview} />
      <Card>
        {preview.status === 'done' && <CallLines lines={preview.calls} />}
        <Address label="From its own address" address={request.address} />
        <KeyValue label="Network">
          <span className="with-mark" data-part="network">
            {network && <NetworkIcon network={network} size={18} />}
            {network?.shortName ?? request.network}
          </span>
        </KeyValue>
        <KeyValue label="Network fee">
          <span data-part="fee">{feeText(request.fee, { ...native, symbol })}</span>
        </KeyValue>
      </Card>
      <Disclosure title="Details">
        <Card>
          <KeyValue stack label="Who pays">The address of this site pays the amount and the network fee. Your other accounts do not pay.</KeyValue>
          {request.kind === 'transaction' && (
            <>
              <KeyValue label="To">{request.to ? <span className="mono" data-part="to">{short(request.to)}</span> : <span data-part="to">A new contract</span>}</KeyValue>
              <KeyValue label="Amount">
                <span data-part="value">{money(request.value)}</span>
              </KeyValue>
            </>
          )}
          {network && <KeyValue label="Chain ID">{network.chainId}</KeyValue>}
        </Card>
        {request.kind === 'calls' && request.calls.map((c, i) => <CallPart key={i} index={i} call={c} money={money} />)}
        {request.kind === 'transaction' && <DataPart data={request.data} />}
        <p className="caption">The preview comes from a simulation. The contracts that it calls decide what happens. Send it only to a site that you trust.</p>
      </Disclosure>
    </>
  );
};

/**
 * What each call does, from its data. These lines are never behind a click. A call can give a right and
 * change no balance (an allowance that is not unlimited, a right inside Permit2): the preview has a
 * warning for an unlimited allowance only, so the call's line is then the one sign of it.
 */
const CallLines = ({ lines }: { lines: string[] }) => (
  <KeyValue stack label="What it does">
    <span data-preview="done">
      {lines.map((line, i) => (
        <span key={i} className="preview-line">
          {/* A short address stays on one line. */}
          {line.split(/(0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4})/).map((part, k) => (k % 2 ? <span key={k} className="nowrap">{part}</span> : part))}
        </span>
      ))}
    </span>
  </KeyValue>
);

/** One call of a batch: its receiver or contract, its amount, and its data. */
const CallPart = ({ index, call, money }: { index: number; call: { to: string; value: string; data: string }; money: (text: string) => ReactNode }) => (
  <div data-call={index}>
    <p className="caption">Call {index + 1}</p>
    <Card>
      <KeyValue label="To">
        <span className="mono">{short(call.to)}</span>
      </KeyValue>
      <KeyValue label="Amount">{money(call.value)}</KeyValue>
    </Card>
    <DataPart data={call.data} />
  </div>
);

/** The data, whole, behind one click: it can be long, and the rest of the question stays in view. */
const DataPart = ({ data }: { data: string }) =>
  data === '0x' ? null : (
    <Disclosure title={`Data (${(data.length - 2) / 2} bytes)`}>
      <pre className="message" tabIndex={0} aria-label="The data of the transaction" data-part="data">
        {data}
      </pre>
    </Disclosure>
  );

/** What the site's address would lose and get, from a simulation. Advice, never a promise: the card says "Estimate". */
const Changes = ({ preview }: { preview: TxPreview }) => {
  if (preview.status === 'done' && !preview.simulated) return null;
  const changes = preview.status === 'done' ? [...preview.changes].sort((a, b) => Number(a.in) - Number(b.in)) : [];
  return (
    <Card>
      <div className="changes">
        <p>
          <b>If you send it</b>
          <span>Estimate</span>
        </p>
        {preview.status === 'pending' ? (
          <p data-preview="pending">Checking on the network…</p>
        ) : changes.length ? (
          changes.map((c, i) => (
            <p key={i} className="change" data-change={c.in ? 'in' : 'out'}>
              <span>{c.in ? 'You get' : 'You lose'}</span>
              <b>{c.text.replace(/^[+−]/, '')}</b>
            </p>
          ))
        ) : (
          <p>No change of the balances that Ender checked.</p>
        )}
      </div>
    </Card>
  );
};
