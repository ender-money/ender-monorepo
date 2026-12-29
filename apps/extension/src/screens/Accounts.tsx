/**
 * The accounts of the wallet, with what each one has: the Railgun account, the public ones, and the
 * address of each site. One account opens in a sheet. The archive and a new account are sheets too.
 */
import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { addressPalette, short } from '@ender/design';
import { useStore } from '@ender/react';

import { useNav } from '../nav';
import type { Route } from '../nav';
import { Button, Card, Field, Help, IconButton, KeyValue, LinkButton, Num, Row, SectionHeader, Sheet, SheetTop, Sigil, Switch, TokenMark, Usd, Veiled, useFail, useLandscape } from '../ui';
import { NetworkIcon } from '../ui/NetworkIcon';
import { PRIVATE, RAILGUN, hasPrivate, useWallet } from '../wallet';
import type { TokenInfo } from '../wallet';
import { listedAddresses, publicAddresses } from '../wallet/addresses';
import type { PublicAddress } from '../wallet/addresses';
import { holdingsOf, tokenAt, worthOf, worthText } from '../wallet/holdings';
import { AccountLine, AddressMark, CopyButton, OldMark, PrivateMark, Rename, TokenNote, Unspendable, usePrivateAccount } from './parts';

/** What is open over the view: one account (`owner`: `PRIVATE`, or its public address), the form for a new one, or the archive. */
export type AccountSheet = { kind: 'account'; owner: string } | { kind: 'new' } | { kind: 'archive' } | null;

const TITLES = { account: 'Account', new: 'New account', archive: 'Archived accounts' };

/** The frame keeps what is open: the search opens an account too. */
export const Accounts = ({ open, onOpen: setOpen }: { open: AccountSheet; onOpen: (sheet: AccountSheet) => void }) => {
  const wallet = useWallet();
  const { accounts } = useStore(wallet.accounts);
  const { sites } = useStore(wallet.sites);
  const railgun = usePrivateAccount();
  const { tokens, holdings } = useStore(wallet.portfolio);
  const { networks } = useStore(wallet.networks);
  const fail = useFail();
  const close = (): void => setOpen(null);

  const all = publicAddresses(accounts, sites);
  // An account with only tokens that have no price has no dollar value.
  const worth = (owner: string): string | null => worthText(holdings, tokens, { owner });
  const rowsOf = (owner: string): HoldingRow[] =>
    holdingsOf(holdings, tokens, { owner }).map((h) => ({
      token: tokenAt(tokens, h.network, h.token),
      amount: h.amount,
      old: h.old,
      network: networks.find((n) => n.key === h.network)?.shortName ?? h.network,
      worth: worthOf([h], tokens),
    }));
  const shown = listedAddresses(accounts, sites, holdings);
  const archived = accounts.filter((a) => a.archived);
  const owner = open?.kind === 'account' ? open.owner : null;
  const secret = owner === PRIVATE;
  const entry = secret ? undefined : all.find((a) => a.address === owner);
  const top = (leading: ReactNode, title: string, of: string) => <SheetTop leading={leading} title={title} meta={<AccountLine owner={of} />} value={worth(of) !== null && <Veiled>{worth(of)}</Veiled>} onClose={close} />;

  return (
    <>
      <div className="view-head">
        <h1>Accounts</h1>
        <IconButton icon="archive" label="Archived accounts" className="ring" onClick={() => setOpen({ kind: 'archive' })} />
        <Button icon="plus" onClick={() => setOpen({ kind: 'new' })}>
          New
        </Button>
      </div>
      <Card list>
        <Row
          leading={<PrivateMark />}
          title={railgun.label}
          meta={<AccountLine owner={PRIVATE} />}
          trailing={worth(PRIVATE) !== null && <Veiled>{worth(PRIVATE)}</Veiled>}
          opens
          onClick={() => setOpen({ kind: 'account', owner: PRIVATE })}
        />
        {shown.map((a) => (
          <Row
            key={a.address}
            leading={<AddressMark entry={a} />}
            title={a.label}
            meta={<><span className="mono">{short(a.address)}</span><States entry={a} old={holdings.find((h) => h.owner === a.address && h.old)?.old} /></>}
            trailing={worth(a.address) !== null && <Veiled>{worth(a.address)}</Veiled>}
            opens
            onClick={() => setOpen({ kind: 'account', owner: a.address })}
          />
        ))}
      </Card>
      <div className="tail" />

      <Sheet
        palette={secret ? railgun.palette : entry && addressPalette(entry.address)}
        title={secret ? railgun.label : (entry?.label ?? (open ? TITLES[open.kind] : ''))}
        open={!!open && (open.kind !== 'account' || secret || !!entry)}
        onClose={close}
        head={secret ? top(<PrivateMark size={44} />, railgun.label, PRIVATE) : entry && top(<AddressMark entry={entry} size={44} />, entry.label, entry.address)}
      >
        {secret && <Railgun rows={rowsOf(PRIVATE)} onClose={close} />}
        {entry && (
          <Address
            entry={entry}
            // The wallet keeps one address that is not archived.
            last={accounts.length - archived.length === 1}
            rows={rowsOf(entry.address)}
            onClose={close}
          />
        )}
        {open?.kind === 'new' && <NewAddress next={`Account ${accounts.length + 1}`} onClose={close} />}
        {open?.kind === 'archive' && (
          <div data-sheet="archive">
            {archived.map((a) => (
              <Row
                key={a.address}
                leading={<Sigil seed={a.address} />}
                title={a.label}
                meta={<span className="mono">{short(a.address)}</span>}
                end={
                  <LinkButton onClick={() => void wallet.accounts.setArchived(a.index, false).catch(fail)}>
                    Restore
                  </LinkButton>
                }
              />
            ))}
            {archived.length === 0 && (
              <p className="sheet-note">
                Nothing is in the archive.
                <Help name="The archive">An address that you archive goes out of the list, and stays yours.</Help>
              </p>
            )}
          </div>
        )}
      </Sheet>
    </>
  );
};

/** What is special about an address in the list, in words after it: its site is connected, what comes in becomes private, it is in the archive, or its amount is old. */
const States = ({ entry, old }: { entry: PublicAddress; old?: string }) => (
  <>
    {entry.site?.connected && (
      <span data-state="connected" title={`Connected: ${entry.label}`}>
        {' · '}Connected
      </span>
    )}
    {entry.account?.autoShield && (
      <span data-state="private" title="What comes in goes to Railgun">
        {' · '}Goes private
      </span>
    )}
    {entry.account?.archived && (
      <span data-state="archived" title="In the archive. It is in the list while it has funds.">
        {' · '}Archived
      </span>
    )}
    {old && <OldMark reason={old} />}
  </>
);

type HoldingRow = { token: TokenInfo; network: string; amount: string; old?: string; worth: number };

/** What an account has: each token on each network. */
const Has = ({ rows }: { rows: HoldingRow[] }) => (
  <div className="part">
    <SectionHeader title="What it has" />
    {rows.map((h) => (
      <Row
        key={`${h.token.network} ${h.token.address}`}
        leading={<TokenMark token={h.token} size={32} />}
        title={h.token.name}
        meta={
          <>
            {h.network}
            {h.old && (
              <>
                <br />
                <span className="old-note">{h.old}</span>
              </>
            )}
            {!h.token.builtIn && (
              <>
                <br />
                <TokenNote token={h.token} />
              </>
            )}
          </>
        }
        // A token with no price has no dollar value.
        trailing={
          h.token.price !== null && (
            <Veiled>
              <Usd value={h.worth} round="down" />
            </Veiled>
          )
        }
        // A sheet: what the address has, rounded down, with the mark.
        trailingMeta={
          <>
            <Veiled unit={h.token.symbol}>
              <Num value={h.amount} round="down" />
            </Veiled>
            {h.old && <OldMark reason={h.old} />}
          </>
        }
      />
    ))}
    {rows.length === 0 && <p className="zero">Nothing.</p>}
  </div>
);

/** The Railgun account: its landscape at night, its name, what it is, and what it has. */
const Railgun = ({ rows, onClose }: { rows: HoldingRow[]; onClose: () => void }) => {
  const wallet = useWallet();
  const nav = useNav();
  const { networks } = useStore(wallet.networks);
  const { tokens, pending, blocked } = useStore(wallet.portfolio);
  const held = pending.length + blocked.length > 0;
  const { address, label, palette } = usePrivateAccount();
  const landscape = useLandscape(address, 'banner', palette);
  /** The sheet goes away before the screen comes. */
  const leaveTo = (route: Route): void => {
    onClose();
    nav.go(route);
  };
  return (
    <div data-sheet="railgun">
      {address && <div className="address-cover" data-sky="night" style={landscape} aria-hidden="true" />}
      <Rename label={label} onSave={(next) => wallet.accounts.renamePrivate(next)} />
      <div className="part">
        <KeyValue label="Type">{RAILGUN}, private</KeyValue>
        <KeyValue label="Works on">
          <span className="works-on">
            {networks
              .filter((n) => hasPrivate(networks, n.key))
              .map((n) => (
                <span key={n.key} role="img" aria-label={n.shortName} title={n.shortName}>
                  <NetworkIcon network={n} size={20} />
                </span>
              ))}
          </span>
        </KeyValue>
      </div>
      {/* With nothing to spend, the funds that wait say it: "Nothing." would not be true. */}
      {(rows.length > 0 || !held) && <Has rows={rows} />}
      <Unspendable className="part" pending={pending} blocked={blocked} tokens={tokens} now={Date.now()} networkName={(key) => networks.find((n) => n.key === key)?.shortName ?? key} />
      <div className="sheet-acts">
        <Button variant="secondary" icon="receive" onClick={() => leaveTo({ name: 'receive' })}>
          Receive
        </Button>
        <Button icon="send" disabled={rows.length === 0} onClick={() => leaveTo({ name: 'send', from: PRIVATE })}>
          Send
        </Button>
      </div>
    </div>
  );
};

/** One address: the address itself, what it has, and for an account its two settings. */
const Address = ({ entry, last, rows, onClose }: { entry: PublicAddress; last: boolean; rows: HoldingRow[]; onClose: () => void }) => {
  const wallet = useWallet();
  const nav = useNav();
  const fail = useFail();
  const { privateLabel } = useStore(wallet.accounts);
  const { account, site } = entry;
  const landscape = useLandscape(entry.address, 'banner');
  // Only an empty address goes to the archive: what it has must not go out of view with it. Funds
  // that arrive after that bring the address back into the list, until they leave.
  const keeps = account?.archived
    ? 'This address is in the archive. It is in the list while it has funds.'
    : rows.length > 0
      ? 'An address with funds cannot go to the archive.'
      : last
        ? 'The wallet keeps one address that is not in the archive.'
        : null;
  /** The sheet goes away before the screen comes. */
  const leaveTo = (route: Route): void => {
    onClose();
    nav.go(route);
  };
  return (
    <div data-sheet="address">
      <div className="address-cover landscape" style={landscape} aria-hidden="true" />
      <div className="part stack">
        <code className="address">{entry.address}</code>
        <CopyButton text={entry.address} variant="secondary" block>
          Copy the address
        </CopyButton>
      </div>
      {account && <Rename label={account.label} onSave={(next) => wallet.accounts.rename(account.index, next)} />}
      {site && (
        <div className="part">
          <KeyValue icon="link" label={new URL(site.origin).host}>
            {site.connected ? 'Connected' : <span className="zero">Not connected</span>}
          </KeyValue>
        </div>
      )}
      {account && (
        <div className="part">
          <Row
            title={
              <>
                Make incoming private
                <Help name="Make incoming private">What arrives here goes into Railgun.</Help>
              </>
            }
            end={<Switch label="Make incoming private" checked={account.autoShield} onChange={(on) => void wallet.accounts.setAutoShield(account.index, on).catch(fail)} />}
          />
        </div>
      )}
      <Has rows={rows} />
      {/* What the user can do with the address. */}
      <div className="part stack">
        {rows.length > 0 && (
          <Button variant="secondary" icon="send" block onClick={() => leaveTo({ name: 'send', from: entry.address })}>
            Send from this address
          </Button>
        )}
        <Button variant="secondary" icon="shield" block onClick={() => leaveTo({ name: 'move', to: 'public', address: entry.address })}>
          <span className="fit">Top up from {privateLabel}</span>
        </Button>
        {account?.archived && (
          <Button variant="secondary" icon="archive" block onClick={() => void wallet.accounts.setArchived(account.index, false).catch(fail)}>
            Restore from the archive
          </Button>
        )}
        {account && !account.archived && (
          <Button variant="secondary" icon="archive" block disabled={!!keeps} onClick={() => void wallet.accounts.setArchived(account.index, true).then(onClose, fail)}>
            Archive this account
          </Button>
        )}
        {account && keeps && <p className="caption center">{keeps}</p>}
      </div>
    </div>
  );
};

/** The next address of the address book, with a name and the choice to make what comes in private. */
const NewAddress = ({ next, onClose }: { next: string; onClose: () => void }) => {
  const wallet = useWallet();
  const fail = useFail();
  const [label, setLabel] = useState('');
  const [autoShield, setAutoShield] = useState(false);
  const [busy, setBusy] = useState(false);
  const make = (e: FormEvent): void => {
    e.preventDefault();
    setBusy(true);
    void wallet.accounts
      .create({ label, autoShield })
      .then(onClose, fail)
      .finally(() => setBusy(false));
  };
  return (
    <form className="sheet-pad" data-sheet="new" onSubmit={make}>
      <Field label="Name" placeholder={next} value={label} onText={setLabel} maxLength={32} data-autofocus hint="A name for you only." />
      <Row
        title={
          <>
            Make incoming private
            <Help name="Make incoming private">What arrives here goes into Railgun.</Help>
          </>
        }
        end={<Switch label="Make incoming private" checked={autoShield} onChange={setAutoShield} />}
      />
      <Button type="submit" size="lg" block busy={busy}>
        Make the account
      </Button>
    </form>
  );
};
