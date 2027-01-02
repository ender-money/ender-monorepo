/** The parts that the screens of the open wallet share: the frame, a copy button, and what a transaction says of itself. */
import { useEffect, useRef, useState } from 'react';
import type { ComponentProps, CSSProperties, FormEvent, ReactNode } from 'react';
import { short } from '@ender/design';
import type { ChainFacts, IconName } from '@ender/design';
import { useStore } from '@ender/react';
import { etaText } from '@ender/sdk';

import { useNav } from '../nav';
import { homePalette, useHomePalette } from '../theme';
import { Button, Disc, Disclosure, Field, Help, Icon, IconButton, LinkButton, Notice, Notices, Num, Ring, Row, SectionHeader, Sigil, TokenMark, Veiled, useFail } from '../ui';
import { PRIVATE, RAILGUN, useWallet } from '../wallet';
import type { Blocked, Holding, Pending, Place, Scan, Site, TokenInfo, Transfer, TransferState } from '../wallet';
import type { PublicAddress } from '../wallet/addresses';
import { amountOf, privatePart, tokenAt } from '../wallet/holdings';
import type { Where } from '../wallet/holdings';
import { nftImageSrc, sentTitle } from '../wallet/nfts';

/** Copies `text`, and says "copied" for a short time. The browser can refuse the clipboard, for example to a page that does not have the focus. */
export const useCopy = (text: string) => {
  // The answer is about the text that was copied. It can come late, when `text` is another one.
  const [done, setDone] = useState<{ of: string; state: 'copied' | 'refused' } | null>(null);
  const state = done?.of === text ? done.state : 'idle';
  /** Only the last request has an answer. */
  const last = useRef(0);
  useEffect(() => {
    if (done?.state !== 'copied') return;
    const timer = setTimeout(() => setDone(null), 1600);
    return () => clearTimeout(timer);
  }, [done]);
  const copy = (): void => {
    const request = ++last.current;
    const answer = (state: 'copied' | 'refused') => (): void => {
      if (request === last.current) setDone({ of: text, state });
    };
    void navigator.clipboard.writeText(text).then(answer('copied'), answer('refused'));
  };
  return { state, copy };
};

/** The browser did not give the clipboard. */
export const CopyRefused = () => <Notice tone="negative" title="Not copied">The browser did not allow it.</Notice>;

/** A button that copies `text`. It says "Copied" for a short time, or that the browser refused. */
export const CopyButton = ({ text, children, ...button }: { text: string; children: string } & Pick<ComponentProps<typeof Button>, 'variant' | 'size' | 'block' | 'disabled'>) => {
  const { state, copy } = useCopy(text);
  return (
    <>
      {state === 'refused' && <CopyRefused />}
      <Button {...button} icon={state === 'copied' ? 'check' : 'copy'} onClick={copy}>
        {state === 'copied' ? 'Copied' : children}
      </Button>
    </>
  );
};

/**
 * The way to copy the recovery phrase. It is closed until the user opens it, so the warning comes
 * before the button, and a user who writes the words on paper never sees either.
 */
export const CopyPhrase = ({ phrase }: { phrase: string }) => (
  <Disclosure title="Copy to the clipboard">
    <Notice title="Not recommended">Other programs on this computer can read the clipboard.</Notice>
    <CopyButton text={phrase} variant="secondary" block>
      Copy the recovery phrase
    </CopyButton>
  </Disclosure>
);

/** A screen above home: a bar with the way back and the title, the content, and the actions at the bottom. */
export const Screen = ({ name, title, onBack, footer, children }: { name: string; title: string; onBack?: () => void; footer?: ReactNode; children: ReactNode }) => {
  const nav = useNav();
  return (
    <>
      <header className="bar">
        <IconButton icon="back" label="Back" onClick={onBack ?? nav.back} />
        <h1>{title}</h1>
      </header>
      <main className="scroll" data-screen={name}>
        {children}
      </main>
      {footer && <div className="actions">{footer}</div>}
    </>
  );
};

/** One asset, or one group of the registry, in some holdings. */
type Of = { holdings: Holding[]; tokens: TokenInfo[]; where: Where & ({ asset: string } | { group: string }) };

/** An amount of a row of a sheet: what the user has, rounded down, with the mark. The headline has all the digits. */
export const Part = ({ count }: { count: string }) => <Num value={count} round="down" />;

/** In a list: where the wallet has it. For both, how much of it is private. */
export const HoldingKind = ({ holdings, tokens, where }: Of) => {
  const part = privatePart(holdings, tokens, where);
  return (
    <span className="holding-kind">
      {part === 0 || part === 100 || part === null ? <Icon name={part === 0 ? 'globe' : 'shield'} size={12} /> : <Ring part={part} size={13} />}
      {part === 0 ? 'Public' : part === 100 ? 'Private' : part === null ? 'Mixed' : `${part}% private`}
    </span>
  );
};

/**
 * Distinguish custom assets from known ones with the same symbol: built in, or in Ender's registry.
 * Native currencies have no contract address to show beside the mark.
 */
export const TokenNote = ({ token }: { token: TokenInfo }) =>
  token.builtIn || token.listed ? null : (
    <span className="unlisted">
      <span role="img" aria-label="Not a built-in token" title="Not a built-in token: you added it, or your Railgun account got it">
        <Icon name="scan" size={13} />
      </span>
      {token.address && <span className="mono">{short(token.address)}</span>}
    </span>
  );

/**
 * The picture of a site in a list: its icon, else the sigil of its address. The icon is a
 * `data:image/…` URL that the wallet made (`wallet.sites.icon`), in an `<img>`: the page loads
 * nothing from the site. It is the site's own choice, as its name: a fake site can copy a known
 * site's icon, so the question of a site does not show it.
 */
export const SiteMark = ({ site, size = 40 }: { site: Pick<Site, 'origin' | 'address' | 'connected'>; size?: number }) => {
  const wallet = useWallet();
  // The icon with its site: a row that gets another site never shows the icon of the first one.
  const [got, setGot] = useState<{ origin: string; src: string | null } | null>(null);
  useEffect(() => {
    let live = true;
    void wallet.sites.icon(site.origin).then((src) => live && setGot({ origin: site.origin, src }));
    return () => {
      live = false;
    };
    // Again at a connect: the site's page can name another icon then, and a screen of the dock stays in the page.
  }, [site.origin, site.connected]);
  const shown = got?.origin === site.origin ? nftImageSrc(got.src) : null;
  if (!shown) return <Sigil seed={site.address} size={size} />;
  return (
    <span className="disc site-icon" style={{ width: size, height: size }} data-site-icon>
      <img src={shown} alt="" draggable={false} />
    </span>
  );
};

/** The picture of one of the wallet's public addresses: the icon of its site when it is a site's, else its sigil. */
export const AddressMark = ({ entry, size }: { entry: Pick<PublicAddress, 'address' | 'site'>; size?: number }) => (entry.site ? <SiteMark site={entry.site} size={size} /> : <Sigil seed={entry.address} size={size} />);

/** The wallet's Railgun account: its address (empty until RAILGUN's engine has it), its name, and its colours, which are home's. */
export const usePrivateAccount = () => {
  const { privateAddress: address, privateLabel: label } = useStore(useWallet().accounts);
  return { address, label, palette: homePalette(address, useHomePalette()) };
};

/** The picture of the Railgun account: its own, as an address has one, with the shield that says that it is private. Only the shield until its address is there. */
export const PrivateMark = ({ size = 40 }: { size?: number }) => {
  const { address, palette } = usePrivateAccount();
  if (!address) return <Disc icon="shield" size={size} />;
  return (
    <span className="private-mark" style={{ '--mark': `${size}px` } as CSSProperties}>
      <Sigil seed={address} palette={palette} size={size} />
      <i role="img" aria-label="Private">
        <Icon name="shield" size={12} />
      </i>
    </span>
  );
};

/** The line below the name of an account: its address. A Railgun account with a name of the user's says first what it is. */
export const AccountLine = ({ owner }: { owner: string }) => {
  const { address, label } = usePrivateAccount();
  if (owner !== PRIVATE) return <span className="mono">{short(owner)}</span>;
  return (
    <>
      {label !== RAILGUN && `${RAILGUN} · `}
      {address ? <span className="mono">{short(address)}</span> : 'Private'}
    </>
  );
};

/** The name of an account: a field that saves. It is for the user only. `focus`: the sheet is for this field. */
export const Rename = ({ label, focus, onSave }: { label: string; focus?: boolean; onSave: (next: string) => Promise<void> }) => {
  const fail = useFail();
  const [text, setText] = useState(label);
  // The name can change in another window: a field that the user did not touch follows it.
  const [stored, setStored] = useState(label);
  if (stored !== label) {
    setStored(label);
    if (text === stored) setText(label);
  }
  const save = (e: FormEvent): void => {
    e.preventDefault();
    if (text.trim()) void onSave(text).catch(fail);
  };
  return (
    <form className="part" data-part="name" onSubmit={save}>
      <Field
        label="Name"
        value={text}
        onText={setText}
        maxLength={32}
        autoComplete="off"
        spellCheck={false}
        data-autofocus={focus || undefined}
        hint="For you only. Not on the chain."
        trailing={
          <Button type="submit" variant="secondary" disabled={!text.trim() || text.trim() === label}>
            Save
          </Button>
        }
      />
    </form>
  );
};

/** While a read of the private balance runs: the total can still change. */
export const RAILGUN_UPDATES = 'Railgun is still updating.';

/** The networks whose private activity did not load (`Scan.history`), each with a way to read it again: the rows of a list can be old or missing. */
export const UnreadHistory = ({ scans }: { scans: Scan[] }) => {
  const wallet = useWallet();
  const { networks } = useStore(wallet.networks);
  const fail = useFail();
  return (
    <div className="scans" data-history="failed">
      <Notices
        items={scans.map((s) => ({
          id: `history-${s.network}`,
          tone: 'negative',
          title: `The private activity on ${networks.find((n) => n.key === s.network)?.shortName ?? s.network} did not load`,
          text: (
            <>
              {s.history}{' '}
              <LinkButton onClick={() => void wallet.portfolio.refresh().catch(fail)}>
                Try again
              </LinkButton>
            </>
          ),
        }))}
      />
    </div>
  );
};

/** What blocked private funds are, behind a "?" (or `label`): the same words on home and in a token's sheet. */
export const BlockedHelp = ({ label }: { label?: string }) => (
  <Help label={label} name="What blocked funds are">
    Proof of innocence refused these funds. Railgun cannot spend them. They can only go back to the public address that made them private. Ender cannot do that yet.
  </Help>
);

/**
 * The private funds that cannot be spent, in the list of Home and in the sheet of the Railgun account:
 * what waits (for the hold, or for proof of innocence), and what is blocked. No total counts them.
 * `networkName`: each row says its network too.
 */
export const Unspendable = ({ pending, blocked, tokens, now, networkName, className }: { pending: Pending[]; blocked: Blocked[]; tokens: TokenInfo[]; now: number; networkName?: (key: string) => string; className?: string }) => {
  const row = (held: Blocked, why: string) => {
    const token = tokenAt(tokens, held.network, held.token);
    return (
      <Row
        key={`${held.network} ${held.token}`}
        leading={<TokenMark token={token} size={networkName ? 32 : undefined} />}
        title={token.name}
        meta={networkName ? <>{networkName(held.network)}<br />{why}</> : why}
        trailing={
          <Veiled unit={token.symbol}>
            <Num value={held.amount} round="down" mark={false} />
          </Veiled>
        }
      />
    );
  };
  return (
    <>
      {pending.length > 0 && (
        <section className={className} aria-label="Not spendable yet" data-pending>
          <SectionHeader title="Not spendable yet" />
          {pending.map((p) => row(p, etaText(p.readyAt, now) ?? 'Waits for proof of innocence'))}
        </section>
      )}
      {blocked.length > 0 && (
        <section className={className} aria-label="Blocked" data-blocked>
          <SectionHeader title={<>Blocked <BlockedHelp /></>} />
          {blocked.map((b) => row(b, 'Proof of innocence refused it'))}
        </section>
      )}
    </>
  );
};

/**
 * The mark of a public amount whose last read failed: the amount is the last one read. `reason` says
 * why, in words for the user; the sheet of the address shows it as text too.
 */
export const OldMark = ({ reason }: { reason: string }) => (
  <span className="old" role="img" aria-label={`An old amount. ${reason}`} title={reason}>
    <Icon name="sync" size={13} />
  </span>
);

/** What the chain shows of an approve before a make private. */
export const APPROVE_SHOWS: ChainFacts = { shows: ['Your address', 'Token', 'How much RAILGUN may move'], hides: [] };
/** What the chain shows of an NFT's send. */
export const NFT_SHOWS: ChainFacts = { shows: ['Your address', 'Receiver', 'NFT', 'Contract'], hides: [] };
/** What the chain shows of an approve before a public swap. */
export const APPROVE_SWAP_SHOWS: ChainFacts = { shows: ['Your address', 'Token', 'How much the swap service may move'], hides: [] };

/**
 * What a transaction says of itself, on its own screen and on home while it runs. `labelOf` gives
 * the name of an address that is the wallet's own, or the address cut short. `approve`: the
 * transaction is the approve before a make private (`TransferState.approve`).
 */
export const transferParts = (
  t: Transfer & Required<Place>,
  labelOf: (address: string) => string,
  tokens: TokenInfo[],
  approve: string | null = null,
): { name: string; done: string; icon: IconName; token: TokenInfo; where: string; proof: boolean } => {
  const token = (address: string | null): TokenInfo => tokenAt(tokens, t.network, address);
  if (approve !== null && t.kind === 'move') return { name: 'Approve', done: 'Approved', icon: 'shield', token: token(t.token), where: `for a make private from ${labelOf(t.address)}`, proof: false };
  if (approve !== null && t.kind === 'swap') return { name: 'Approve', done: 'Approved', icon: 'swap', token: token(t.from), where: `for a swap in ${labelOf(t.address)}`, proof: false };
  switch (t.kind) {
    case 'send':
      // A name stands for a public address.
      return { name: 'Send', done: 'Sent', icon: 'send', token: token(t.token), where: `to ${labelOf(t.to)}`, proof: t.from === 'private' };
    case 'move':
      return t.to === 'private'
        ? { name: 'Make private', done: 'Now private', icon: 'shield', token: token(t.token), where: `from ${labelOf(t.address)}`, proof: false }
        : { name: 'Make public', done: 'Now public', icon: 'show', token: token(t.token), where: `to ${labelOf(t.address)}`, proof: true };
    case 'swap':
      return { name: 'Swap', done: 'Swapped', icon: 'swap', token: token(t.from), where: `to ${token(t.to).symbol}`, proof: t.side === 'private' };
    // An NFT has no token: its unit is "NFT", with no mark of a token that is not built in.
    case 'nft':
      return {
        name: 'Send',
        done: 'Sent',
        icon: 'send',
        token: { network: t.network, address: t.contract, symbol: t.amount === '1' ? 'NFT' : 'NFTs', name: t.name, decimals: 0, builtIn: true, price: null },
        where: `${sentTitle(t)} to ${labelOf(t.to)}`,
        proof: false,
      };
  }
};

/** The steps of a transaction that runs, for `Stages`. Only a private one has a proof. `pending`: the network has it, and the step is its block. */
export const stagesOf = ({ phase, progress }: Pick<TransferState, 'phase' | 'progress'>, proof: boolean): { steps: readonly string[]; at: number; note?: string } => ({
  steps: proof ? ['Proof', 'Network', 'Confirmed'] : ['Network', 'Confirmed'],
  at: (proof ? 1 : 0) - (phase === 'proving' ? 1 : 0) + (phase === 'pending' ? 1 : 0),
  note: phase === 'proving' ? `${Math.round((progress ?? 0) * 100)}%` : undefined,
});

/** The name of an address for a line of text: the label of one of the wallet's own, or the address cut short. */
export const labelIn =
  (own: { address: string; label: string }[]) =>
  (address: string): string =>
    own.find((a) => a.address.toLowerCase() === address.toLowerCase())?.label ?? short(address);
