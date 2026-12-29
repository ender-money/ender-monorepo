/** The address of one account, as a code to scan and as text to copy. The account's row is the way to another one. */
import { useState } from 'react';
import type { IconName, Side } from '@ender/design';
import { useStore } from '@ender/react';

import { useNav } from '../nav';
import { Card, Disc, Icon, LinkButton, Qr, Sheet, Veiled, useLandscape } from '../ui';
import { PRIVATE, hasPrivate, useWallet } from '../wallet';
import { AccountList, SourcePicture, useSources } from './form';
import { AccountLine, CopyButton, Screen, usePrivateAccount } from './parts';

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

/** The address in full. Its first and last characters stand out: they are the ones that people compare. */
const Address = ({ address, side }: { address: string; side: Side }) => (
  <code className="address" data-address={side}>
    <b>{address.slice(0, 7)}</b>
    {address.slice(7, -5)}
    <b>{address.slice(-5)}</b>
  </code>
);

/** `address`: the public address that shows first. Without it: the Railgun account. */
export const Receive = ({ address: first }: { address?: string }) => {
  const { sources, addressOf, networks, privateLabel } = useSources();
  const { accounts } = useStore(useWallet().accounts);
  const railgun = usePrivateAccount();
  // `PRIVATE`, or one public address.
  const [chosen, setChosen] = useState(first ?? PRIVATE);
  const [choosing, setChoosing] = useState(false);

  // The address stays the choice when the list has it no more: its last funds went while this screen was open.
  const entry = addressOf(chosen);
  const owner = entry?.address ?? PRIVATE;
  const side: Side = entry ? 'public' : 'private';
  const address = entry?.address ?? railgun.address;
  const landscape = useLandscape(address, 'banner', entry ? undefined : railgun.palette);
  // Where a deposit can become private: the networks to name to an exchange.
  const mains = networks.filter((n) => !n.isTestnet && hasPrivate(networks, n.key)).map((n) => n.shortName);
  const publicFirst = accounts.find((a) => !a.archived)?.address;
  const choose = (next: string): void => {
    setChosen(next);
    setChoosing(false);
  };

  return (
    <>
      <Screen
        name="receive"
        title="Receive"
        footer={
          // A new button for another address: "Copied" is about the address that was copied.
          <CopyButton key={address} text={address} size="lg" block disabled={!address}>
            Copy the address
          </CopyButton>
        }
      >
        <Card className="share">
          {/* Night for the private account, day for a public one, in both themes: the difference shows before a word is read. */}
          <div className="share-art" data-sky={entry ? 'day' : 'night'} style={address ? landscape : undefined} aria-hidden="true" />
          <button type="button" className="share-who" data-pick="address" aria-haspopup="dialog" onClick={() => setChoosing(true)}>
            <SourcePicture owner={owner} size={44} />
            <span className="row-main">
              <span className="row-title">{entry ? entry.label : privateLabel}</span>
              <span className="row-meta">
                <AccountLine owner={owner} />
              </span>
            </span>
            <span className="share-more">
              <Icon name="chevronDown" size={18} />
            </span>
          </button>
          {address ? (
            <>
              <Qr text={address} size={184} label={`A code of the address of ${entry ? entry.label : privateLabel}`} />
              <Address address={address} side={side} />
            </>
          ) : (
            // The private address comes from RAILGUN's engine, which starts after the unlock.
            <div className="ghost qr-wait" data-address="coming">
              <i />
              The address comes when Railgun opens.
            </div>
          )}
        </Card>
        <ul className="share-facts">
          <li>
            <Icon name="check" size={16} />
            {!entry ? 'Only a RAILGUN wallet can pay it' : entry.site ? `Only ${entry.label} uses this address` : 'Any wallet or exchange can pay it'}
          </li>
          {entry && !entry.site && mains.length > 1 && (
            <li>
              <Icon name="nodes" size={16} />
              The same address on {AND.format(mains)}
            </li>
          )}
          <li>
            <Icon name={entry ? 'show' : 'hide'} size={16} />
            {!entry ? 'The chain hides who pays, and how much' : entry.account?.autoShield ? 'Anyone can see it arrive. Then the wallet makes it private' : 'Anyone can see who pays, and how much'}
          </li>
        </ul>
        {!entry && publicFirst && (
          <p className="share-other">
            <LinkButton onClick={() => choose(publicFirst)}>
              Receive from an exchange
            </LinkButton>
          </p>
        )}
      </Screen>
      <Sheet title="Receive into" open={choosing} onClose={() => setChoosing(false)}>
        <AccountList name="receive-into" accounts={sources.map((s) => ({ ...s, note: s.worth && <Veiled>{s.worth}</Veiled> }))} chosen={owner} onPick={choose} />
      </Sheet>
    </>
  );
};
