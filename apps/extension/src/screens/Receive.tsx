/** The address of one account, as a code to scan and as text to copy. The account's name is the way to another one. The pictures say what a text would: private or public, and the networks. */
import { useState } from 'react';
import type { IconName } from '@ender/design';
import { useStore } from '@ender/react';

import { useNav } from '../nav';
import { Button, Disc, Icon, IconButton, Sheet, Veiled } from '../ui';
import { NetworkIcon } from '../ui/NetworkIcon';
import { PRIVATE, hasPrivate, useWallet } from '../wallet';
import { Moon } from './Moon';
import { AccountList, SourcePicture, useSources } from './form';
import { CopyRefused, Screen, useCopy, usePrivateAccount } from './parts';

const AND = new Intl.ListFormat('en', { type: 'conjunction' });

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

/** The most networks that the screen shows by their icons. */
const MOST = 6;

/** `address`: the public address that shows first. Without it: the Railgun account. */
export const Receive = ({ address: first }: { address?: string }) => {
  const nav = useNav();
  const { sources, addressOf, networks, privateLabel } = useSources();
  const railgun = usePrivateAccount();
  // `PRIVATE`, or one public address.
  const [chosen, setChosen] = useState(first ?? PRIVATE);
  const [choosing, setChoosing] = useState(false);
  const [whole, setWhole] = useState(false);
  const [wave, setWave] = useState<{ n: number; at: readonly [number, number] }>({ n: 0, at: [50, 50] });

  // The address stays the choice when the list has it no more: its last funds went while this screen was open.
  const entry = addressOf(chosen);
  const owner = entry?.address ?? PRIVATE;
  const address = entry?.address ?? railgun.address;
  const name = entry ? entry.label : privateLabel;
  const { state, copy } = useCopy(address);
  // The networks where a payment to this address arrives.
  const works = networks.filter((n) => !n.isTestnet && (entry || hasPrivate(networks, n.key)));
  const choose = (next: string): void => {
    setChosen(next);
    setWhole(false);
    setChoosing(false);
  };
  /** From the button the wave comes from below, and from a press on the code it comes from there. */
  const take = (at: readonly [number, number] = [50, 115]): void => {
    copy();
    setWave(({ n }) => ({ n: n + 1, at }));
  };
  // The user can close the browser's own sheet: there is nothing to say then.
  const share = (): void => void navigator.share({ text: address }).catch(() => {});

  return (
    <>
      {/* The night and the ground are dark in both themes. */}
      <div className="receive tinted" data-theme="dark" data-kind={entry ? 'day' : 'night'}>
        <div className="receive-in">
          <Moon address={address} night={!entry} palette={entry ? undefined : railgun.palette} label={`A code of the address of ${name}`} wave={state === 'copied' ? wave.n : 0} at={wave.at} onTouch={take} />
          <header className="bar">
            <IconButton icon="back" label="Back" onClick={nav.back} />
            <h1 className="sr">Receive</h1>
            <button type="button" className="receive-who" data-pick="address" aria-haspopup="dialog" onClick={() => setChoosing(true)}>
              <SourcePicture owner={owner} size={28} />
              <span className="row-title">{name}</span>
              <Icon name="chevronDown" size={16} />
            </button>
          </header>
          <main className="receive-foot" data-screen="receive">
            <span className="receive-nets" role="img" aria-label={`Works on ${AND.format(works.map((n) => n.shortName))}`}>
              {works.slice(0, MOST).map((n) => (
                <NetworkIcon key={n.key} network={n} size={24} />
              ))}
              {works.length > MOST && <i>+{works.length - MOST}</i>}
            </span>
            {address ? (
              // The first and the last characters stand out: they are the ones that people compare.
              <button type="button" className="receive-address" aria-expanded={whole} aria-label={whole ? 'Show less of the address' : 'Show the whole address'} onClick={() => setWhole(!whole)}>
                <code data-address={entry ? 'public' : 'private'}>
                  <b>{address.slice(0, 7)}</b>
                  <span>{address.slice(7, -5)}</span>
                  <b>{address.slice(-5)}</b>
                </code>
              </button>
            ) : (
              // The private address comes from RAILGUN's engine, which starts after the unlock.
              <span className="receive-address" data-address="coming" role="status">
                <span className="sr">The address comes when Railgun opens.</span>
              </span>
            )}
          </main>
          <div className="actions receive-acts">
            {state === 'refused' && <CopyRefused />}
            <Button size="lg" aria-label={state === 'copied' ? 'Copied' : 'Copy the address'} data-state={state} disabled={!address} onClick={() => take()}>
              <span className="swap-icon">
                <Icon name="copy" size={20} />
                <Icon name="check" size={20} />
              </span>
            </Button>
            {/* Not every browser can share. */}
            {'share' in navigator && (
              <Button variant="secondary" size="lg" aria-label="Share the address" disabled={!address} onClick={share}>
                <Icon name="share" size={20} />
              </Button>
            )}
          </div>
        </div>
      </div>
      <Sheet title="Receive into" open={choosing} onClose={() => setChoosing(false)}>
        <AccountList name="receive-into" accounts={sources.map((s) => ({ ...s, note: s.worth && <Veiled>{s.worth}</Veiled> }))} chosen={owner} onPick={choose} />
      </Sheet>
    </>
  );
};
