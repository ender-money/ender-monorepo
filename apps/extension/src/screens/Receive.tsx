/** The address of one account, as a code to scan and as text to copy. The account's name is the way to another one. The pictures say what a text would: private or public, and the networks. */
import { useState } from 'react';
import type { CSSProperties } from 'react';
import type { IconName } from '@ender/design';
import { useStore } from '@ender/react';

import { useNav } from '../nav';
import { Button, Disc, Field, Icon, IconButton, Row, Sheet, Veiled, useWide } from '../ui';
import { NetworkIcon } from '../ui/NetworkIcon';
import { PRIVATE, hasPrivate, useWallet } from '../wallet';
import type { Network } from '../wallet';
import { Moon } from './Moon';
import type { Art } from './Moon';
import { AccountList, SourcePicture, useSources } from './form';
import { CopyRefused, Screen, useCopy, usePrivateAccount } from './parts';

/** The first deposit: most senders, an exchange too, cannot pay a private address, so the wallet asks before it shows one. */
export const AddFunds = () => {
  const nav = useNav();
  const { accounts } = useStore(useWallet().accounts);
  const first = accounts.find((a) => !a.archived) ?? accounts[0];
  return (
    <Screen name="add-funds" title="Add funds">
      <div className="body">
        <h2 className="ask">Where are your funds now?</h2>
        <div className="ways">
          <Way icon="globe" title="An exchange or another wallet" meta="They arrive in public. You can then make them private." disabled={!first} onClick={() => nav.go({ name: 'receive', address: first?.address })} />
          <Way icon="shield" title="A private wallet" meta="They arrive in private. The sender needs RAILGUN." onClick={() => nav.go({ name: 'receive' })} />
        </div>
      </div>
    </Screen>
  );
};

/** One of a few ways to go on, each with what it means. */
export const Way = ({ icon, title, tag, meta, busy, disabled, onClick }: { icon: IconName; title: string; tag?: string; meta: string; busy?: boolean; disabled?: boolean; onClick: () => void }) => (
  <button type="button" className="way" data-main={tag ? '' : undefined} disabled={disabled} aria-busy={busy || undefined} onClick={onClick}>
    <Disc icon={icon} />
    <span className="row-main">
      <span className="row-title">
        {title}
        {tag && <span className="way-tag">{tag}</span>}
      </span>
      <span className="way-meta">{meta}</span>
    </span>
    <Icon name="chevronRight" size={16} />
  </button>
);

/** The most networks that the row shows by their icons, and the most that the list shows without a search. */
const MOST = 4;
const SEEN = 8;

/** Every network where a payment to the address arrives. A wallet can have hundreds. `onAdd`: the address also works on networks that the wallet does not have yet. */
const NetworkList = ({ chains, onAdd }: { chains: Network[]; onAdd?: () => void }) => {
  const [text, setText] = useState('');
  // The list can get short while it is open, and its search goes then.
  const searches = chains.length > SEEN;
  const typed = searches ? text.trim().toLowerCase() : '';
  const found = chains.filter((n) => `${n.shortName} ${n.name} ${n.chainId}`.toLowerCase().includes(typed));
  return (
    <div data-sheet="receive-networks">
      {searches && (
        <div className="account-search">
          <Field label="Search the networks" hideLabel icon="search" placeholder="Name or chain ID" autoComplete="off" spellCheck={false} data-autofocus={matchMedia('(pointer: fine)').matches || undefined} value={text} onText={setText}
            trailing={text ? <IconButton icon="close" label="Clear the search" onClick={() => setText('')} /> : undefined} />
        </div>
      )}
      <div className="account-list chain-list" style={{ '--rows': Math.min(chains.length, 6) } as CSSProperties}>
        {found.map((n) => <Row key={n.key} leading={<NetworkIcon network={n} />} title={n.shortName} meta={`Chain ${n.chainId}${n.isTestnet ? ' · Testnet' : ''}`} />)}
        {found.length === 0 && <p className="list-note" role="status">{typed ? 'No network matches.' : 'No networks.'}</p>}
        {onAdd && <Row leading={<Disc icon="plus" />} title="Add a network" opens onClick={onAdd} />}
      </div>
    </div>
  );
};

/** `address`: the public address that shows first. Without it: the Railgun account. `art`, `onArt`: home's picture becomes this screen (`Moon`). */
export const Receive = ({ address: first, art, onArt }: { address?: string; art?: Art; onArt: () => void }) => {
  const nav = useNav();
  const wide = useWide();
  const { sources, addressOf, networks, privateLabel } = useSources();
  const railgun = usePrivateAccount();
  const { holdings } = useStore(useWallet().portfolio);
  // `PRIVATE`, or one public address.
  const [chosen, setChosen] = useState(first ?? PRIVATE);
  const [choosing, setChoosing] = useState(false);
  const [listing, setListing] = useState(false);
  const [whole, setWhole] = useState(false);
  const [wave, setWave] = useState<{ n: number; at: readonly [number, number] }>({ n: 0, at: [50, 50] });

  // The address stays the choice when the list has it no more: its last funds went while this screen was open.
  const entry = addressOf(chosen);
  const owner = entry?.address ?? PRIVATE;
  const address = entry?.address ?? railgun.address;
  const name = entry ? entry.label : privateLabel;
  const { state, copy } = useCopy(address);
  // The networks where a payment to this address arrives: a testnet too, while the wallet shows them. The ones
  // where the account has funds come first, and the testnets last.
  const funded = new Set(holdings.filter((h) => h.owner === owner).map((h) => h.network));
  const works = networks
    .filter((n) => entry || hasPrivate(networks, n.key))
    .sort((a, b) => Number(a.isTestnet) - Number(b.isTestnet) || Number(funded.has(b.key)) - Number(funded.has(a.key)));
  const shown = works.slice(0, works.length > MOST ? MOST - 1 : MOST);
  const choose = (next: string): void => {
    setChosen(next);
    setWhole(false);
    setChoosing(false);
  };
  /** From the button the wave comes from below, and from a press on the code it comes from there. */
  const take = (at: readonly [number, number] = [50, 115]): void => {
    // The last code still takes a press while it goes down, and the next address can be still to come.
    if (!address) return;
    copy();
    setWave(({ n }) => ({ n: n + 1, at }));
  };
  const addNetwork = (): void => {
    setListing(false);
    nav.go({ name: 'networks' });
  };
  // The user can close the browser's own sheet: there is nothing to say then.
  const share = (): void => void navigator.share({ text: address }).catch(() => {});

  // The first and the last characters stand out: they are the ones that people compare. A wide page
  // has the space for all of a public address, and for more of a private one.
  const fits = wide && !!entry;
  const [head, tail] = wide && !entry ? [15, 12] : [7, 5];
  const text = (
    <code data-address={entry ? 'public' : 'private'}>
      <b>{address.slice(0, head)}</b>
      <span>{address.slice(head, -tail)}</span>
      <b>{address.slice(-tail)}</b>
    </code>
  );

  return (
    <>
      {/* On a phone the picture is the page, and it is dark in both themes. On a wide page it is a card, and the page keeps its theme. */}
      <div className="receive tinted" data-theme={wide ? undefined : 'dark'} data-kind={entry ? 'day' : 'night'} data-art={art && art.goes !== 'still' ? art.goes : undefined}>
        <div className="receive-in">
          <Moon address={address} night={!entry} palette={entry ? undefined : railgun.palette} label={`A code of the address of ${name}`} wave={state === 'copied' ? wave.n : 0} at={wave.at} onTouch={take} art={art} onArt={onArt} />
          <header className="bar">
            <IconButton icon="back" label="Back" onClick={nav.back} />
            <h1 className="sr">Receive</h1>
            <button type="button" className="receive-who" data-pick="address" aria-haspopup="dialog" onClick={() => setChoosing(true)}>
              <SourcePicture owner={owner} size={wide ? 34 : 30} />
              <span className="row-title">{name}</span>
              <Icon name="chevronDown" size={16} />
            </button>
          </header>
          <main className="receive-foot" data-screen="receive">
            <div className="receive-line">
              {!address ? (
                // The private address comes from RAILGUN's engine, which starts after the unlock.
                <span className="receive-address" data-address="coming" role="status"><span className="sr">The address comes when Railgun opens.</span></span>
              ) : fits ? (
                <span className="receive-address">{text}</span>
              ) : (
                <button type="button" className="receive-address" aria-expanded={whole} aria-label={whole ? 'Show less of the address' : 'Show the whole address'} onClick={() => setWhole(!whole)}>
                  {text}
                  <Icon name="chevronDown" size={18} />
                </button>
              )}
              <button type="button" className="receive-nets" aria-haspopup="dialog" aria-label={works.length ? `Works on ${works.length} ${works.length === 1 ? 'network' : 'networks'}. Show them` : undefined} onClick={() => setListing(true)}>
                {shown.map((n) => (
                  <NetworkIcon key={n.key} network={n} size={wide ? 28 : 24} />
                ))}
                {works.length > shown.length && <i>+{works.length - shown.length}</i>}
                {works.length === 0 && <i>No networks</i>}
              </button>
            </div>
          </main>
          <div className="actions receive-acts">
            {state === 'refused' && <CopyRefused />}
            {/* Not every browser can share. */}
            {'share' in navigator && (
              <Button variant="secondary" size="lg" aria-label="Share the address" disabled={!address} onClick={share}>
                <Icon name="share" size={20} />
                Share
              </Button>
            )}
            <Button size="lg" aria-label={state === 'copied' ? 'Copied' : 'Copy the address'} data-state={state} disabled={!address} onClick={() => take()}>
              <span className="swap-icon">
                <Icon name="copy" size={20} />
                <Icon name="check" size={20} />
              </span>
              {state === 'copied' ? 'Copied' : 'Copy'}
            </Button>
          </div>
        </div>
      </div>
      <Sheet title="Networks" open={listing} onClose={() => setListing(false)}>
        <NetworkList chains={works} onAdd={entry ? addNetwork : undefined} />
      </Sheet>
      <Sheet title="Receive into" open={choosing} onClose={() => setChoosing(false)}>
        <AccountList name="receive-into" accounts={sources.map((s) => ({ ...s, note: s.worth && <Veiled>{s.worth}</Veiled> }))} chosen={owner} onPick={choose} />
      </Sheet>
    </>
  );
};
