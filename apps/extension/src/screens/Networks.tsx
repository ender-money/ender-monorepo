import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { useStore } from '@ender/react';
import { BUILT_IN_NETWORKS } from '@ender/sdk';

import { useNav } from '../nav';
import { bundledDirectory, networkLabel, rpcPrivacy, searchDirectory, type DirectoryNetwork } from '../network-directory';
import { Button, Card, Disc, Disclosure, Field, IconButton, KeyValue, LinkButton, Notice, Notices, Row, SectionHeader, Segmented, Sheet, SheetTop, Switch, Veiled, useFail } from '../ui';
import type { Message } from '../ui';
import { NetworkIcon } from '../ui/NetworkIcon';
import { useWallet, type Network, type NetworkForm } from '../wallet';
import { worthText } from '../wallet/holdings';
import { Screen } from './parts';
import { ConfirmChange, DecimalDefault, DecimalChange, decimalMessage } from './ConfirmChange';

const samples = [{ name: 'Base', chainId: 8453 }, { name: 'Optimism', chainId: 10 }, { name: 'Avalanche', chainId: 43114 }];

export const Networks = () => {
  const wallet = useWallet();
  const nav = useNav();
  const fail = useFail();
  const { networks, showTestnets, busy, removedDefaults, hiddenTestnetIds = [], hiddenSavedTestnets = 0 } = useStore(wallet.networks);
  const removed = BUILT_IN_NETWORKS.filter((n) => removedDefaults?.includes(n.key) && (showTestnets || !n.isTestnet));
  const { tokens, holdings, loading } = useStore(wallet.portfolio);
  const [open, setOpen] = useState<string | null>(null);
  const [browse, setBrowse] = useState(false);
  const sending = showTestnets ? networks.find((n) => n.isTestnet && busy?.includes(n.chainId)) : undefined;
  const chosen = networks.find((n) => n.key === open);
  const close = () => setOpen(null);

  return (
    <>
      <Screen name="networks" title="Networks">
        <div className="net-page">
          <SectionHeader
            title="My networks"
            action={<span className="sec-switch">Testnets <Switch label="Show testnets" checked={showTestnets} disabled={!!sending} onChange={(on) => void wallet.networks.setShowTestnets(on).catch(fail)} /></span>}
          />
          {sending && <p className="caption" role="status">{whileSending(sending)}</p>}
          {!!hiddenSavedTestnets && (
            <p className="caption" role="status">
              {hiddenSavedTestnets} {hiddenSavedTestnets === 1 ? 'testnet' : 'testnets'} hidden.{' '}
              <LinkButton onClick={() => void wallet.networks.setShowTestnets(true).catch(fail)}>Show testnets</LinkButton>
            </p>
          )}
          {!networks.length && <p className="caption">Add or restore a network to see balances here.</p>}
          {!!networks.length && <Card list className="net-configured">
            {networks.map((n) => {
              const worth = n.isTestnet || n.builtIn ? worthText(holdings, tokens, { network: n.key }) : null;
              const waiting = loading && !holdings.some((h) => h.network === n.key);
              return (
                <Row key={n.key} leading={<NetworkIcon network={n} />} title={n.shortName}
                  meta={`Chain ${n.chainId} · ${n.isTestnet ? 'Testnet' : n.rpcHost ?? networkLabel(n)}`}
                  trailing={<Veiled>{waiting ? '…' : worth ?? '—'}</Veiled>} opens
                  onClick={() => setOpen(n.key)} />
              );
            })}
          </Card>}
          <SectionHeader title="More networks" />
          <Card list className="net-more">
            <Row leading={<Disc icon="search" />} title="Browse Chainlist" meta="Search by name or chain ID" opens
              end={<span className="net-samples">{samples.map((n) => <NetworkIcon key={n.chainId} network={n} size={24} />)}</span>}
              onClick={() => setBrowse(true)} />
            <Row leading={<Disc icon="plus" />} title="Add a network" meta="Enter details manually" opens onClick={() => nav.go({ name: 'add-network' })} />
          </Card>
          <p className="caption">Railgun works on supported chains only.</p>
          {!!removed.length && <>
            <SectionHeader title="Restore networks" />
            <Card list className="net-restore">
              {removed.map((n) => <Row key={n.key} leading={<NetworkIcon network={n} />} title={n.shortName}
                meta={`Chain ${n.chainId}`} end={<span className="link">Restore</span>}
                onClick={() => void wallet.networks.restore(n.key).catch(fail)} />)}
            </Card>
          </>}
        </div>
      </Screen>
      <Sheet title="Browse Chainlist" open={browse} onClose={() => setBrowse(false)}>
        <Directory configured={[...networks.map((n) => n.chainId), ...hiddenTestnetIds]} showTestnets={showTestnets} onPick={(preset) => {
          setBrowse(false);
          nav.go({ name: 'add-network', preset });
        }} />
      </Sheet>
      <Sheet title={chosen?.shortName ?? ''} open={!!chosen} onClose={close}
        head={chosen && <SheetTop leading={<NetworkIcon network={chosen} />} title={chosen.shortName} meta={networkLabel(chosen)} value={null} onClose={close} />}>
        {chosen && <NetworkDetails network={chosen} onClose={close} />}
      </Sheet>
    </>
  );
};

/** Why a network cannot change now. */
const whileSending = (n: Network): string => `A payment on ${n.shortName} is being sent. You can change this network after that.`;

const PAGE = 30;

// Review can open before the directory resolves. The SDK shares its pending
// request with the sheet, so a quick pick still gets the full provider list.
function useDirectory(load: boolean) {
  const { networks: service } = useWallet();
  const [list, setList] = useState<DirectoryNetwork[] | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>(load ? 'loading' : 'ready');
  useEffect(() => {
    if (!load && !attempt) return;
    let active = true;
    setStatus('loading');
    service.directory(attempt > 0).then((items) => {
      if (!active) return;
      setList(items);
      setStatus('ready');
    }, () => {
      if (active) setStatus('failed');
    });
    return () => { active = false; };
  }, [load, attempt, service]);
  return { list, status, refresh: () => setAttempt((n) => n + 1) };
}

const Directory = ({ configured, showTestnets, onPick }: {
  configured: number[];
  showTestnets: boolean;
  onPick: (chain: DirectoryNetwork) => void;
}) => {
  const { list, status, refresh } = useDirectory(true);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(PAGE);

  const results = searchDirectory(list ?? bundledDirectory, query, new Set(configured), showTestnets);
  return (
    <div data-sheet="directory" className="net-directory">
      <div className="net-search">
        <Field label="Search Chainlist" placeholder="Name, symbol or chain ID" hideLabel icon="search" type="search" data-autofocus
          autoComplete="off" spellCheck={false} value={query} onText={(text) => { setQuery(text); setLimit(PAGE); }} />
        <IconButton label="Refresh Chainlist" icon="sync" disabled={status === 'loading'} onClick={refresh} />
      </div>
      <div className="net-results" data-status={status}>
        <p className="caption" role="status">
          {status === 'loading' ? (list ? 'Refreshing Chainlist…' : 'Built-in networks · Loading Chainlist…') : status === 'failed' ?
            (list ? 'Refresh failed. Showing the previous list.' : 'Showing built-in networks. The live directory is unavailable.') :
            results.length ? `${results.length.toLocaleString()} available · ${showTestnets ? 'Including testnets' : 'Mainnets only'}` :
            'No matches. Networks already in your wallet are excluded.'}
        </p>
        {status === 'failed' && !results.length && <p className="caption">No matches. You can also enter network details manually.</p>}
        {status === 'failed' && <Button variant="secondary" onClick={refresh}>Retry</Button>}
        {results.slice(0, limit).map((n) => (
          <Row key={n.chainId} title={n.name} leading={<NetworkIcon network={n} />}
            meta={`Chain ${n.chainId} · ${n.symbol}${n.isTestnet ? ' · Testnet' : ''}`}
            opens onClick={() => onPick(n)} />
        ))}
        {results.length > limit && <Button variant="secondary" block onClick={() => setLimit(limit + PAGE)}>Show more</Button>}
      </div>
    </div>
  );
};

const TypeChange = ({ testnet }: { testnet: boolean }) => <KeyValue label="Network type">{testnet ? 'Mainnet → Testnet' : 'Testnet → Mainnet'}</KeyValue>;
const typeMessage = (testnet: boolean): Message => ({
  id: 'type',
  tone: 'negative',
  ...(testnet
    ? { title: 'Its assets will count as $0', text: 'Ender will hide this network when testnets are off.' }
    : { title: 'Test funds can look like real ones', text: 'Ender may combine these balances with mainnet assets of the same symbol.' }),
});

const NetworkDetails = ({ network: n, onClose }: { network: Network; onClose: () => void }) => {
  const wallet = useWallet();
  const nav = useNav();
  const fail = useFail();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<'remove' | 'restore' | null>(null);
  const { mode } = useStore(wallet.rpc);
  const defaults = BUILT_IN_NETWORKS.find((d) => d.chainId === n.chainId);
  /** The type that a reset brings back, when it is another one. */
  const restoredType = defaults && defaults.isTestnet !== n.isTestnet ? defaults.isTestnet : null;
  const sending = !!useStore(wallet.networks).busy?.includes(n.chainId);
  const pending = useStore(wallet.activity).some((a) => a.network === n.key && a.status === 'pending');
  const change = (action: 'restore' | 'remove'): void => {
    setBusy(true);
    wallet.networks[action](n.key)
      .then(onClose, (e) => { setConfirm(null); fail(e); })
      .finally(() => setBusy(false));
  };
  return (
    <div className="sheet-pad" data-sheet="network">
      <div>
        <KeyValue label="Chain ID">{n.chainId}</KeyValue>
        <KeyValue label="Currency">{n.nativeCurrency.symbol}</KeyValue>
        <KeyValue label="Decimals">{n.nativeCurrency.decimals}</KeyValue>
        <KeyValue label="Reads from">{n.rpcHost}</KeyValue>
        <KeyValue label="Explorer">{n.blockExplorer ? hostOf(n.blockExplorer) : 'None'}</KeyValue>
        <p className="caption net-privacy">{rpcPrivacy(mode, n.rpcHost ? `https://${n.rpcHost}` : '')}</p>
      </div>
      {sending && <p className="caption" role="status">{whileSending(n)}</p>}
      <Button size="lg" block disabled={busy || sending} onClick={() => { onClose(); nav.go({ name: 'add-network', edit: n }); }}>Edit network</Button>
      {n.builtIn && <Button variant="secondary" block disabled={busy || sending} onClick={() => setConfirm('restore')}>Reset to defaults</Button>}
      <Button variant="danger" block disabled={busy || sending} onClick={() => setConfirm('remove')}>
        Remove the network
      </Button>
      {confirm && (
        <ConfirmChange title={confirm === 'remove' ? 'Remove network?' : 'Reset network?'} busy={busy}
          action={confirm === 'remove' ? 'Remove' : 'Reset'} danger={confirm === 'remove'}
          onConfirm={() => change(confirm)} onCancel={() => setConfirm(null)}
          messages={[
            confirm === 'remove' && { id: 'stays', tone: 'info', title: 'Your funds stay on the chain', text: 'Balances, tokens and activity will be hidden until you add this network again.' },
            confirm === 'remove' && pending && { id: 'pending', tone: 'negative', title: 'You have pending transactions', text: 'Ender will not follow them until you add the network again.' },
            confirm === 'restore' && restoredType !== null && typeMessage(restoredType),
          ]}>
          <KeyValue label="Network">{n.shortName} · {n.chainId}</KeyValue>
          {confirm === 'restore' && <p className="caption">Ender will restore the original name, currency, decimals, explorer, network type and RPC providers.</p>}
          {confirm === 'restore' && restoredType !== null && <TypeChange testnet={restoredType} />}
          <p className="caption">This deletes any custom RPC URL and API key saved for this network.</p>
        </ConfirmChange>
      )}
    </div>
  );
};

/** The host of a URL that the wallet keeps, for show. */
const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return 'this provider';
  }
};

export const AddNetwork = ({ preset, edit }: { preset?: DirectoryNetwork; edit?: Network }) => {
  const wallet = useWallet();
  const nav = useNav();
  const { showTestnets, hiddenTestnetIds } = useStore(wallet.networks);
  const { mode: transport } = useStore(wallet.rpc);
  const [review, setReview] = useState<{ draft: NetworkForm & { decimals: number; isTestnet: boolean }; scanFailed: boolean; previous: number } | null>(null);
  const [mode, setMode] = useState<'keep' | 'public' | 'custom'>(edit ? 'keep' : preset ? 'public' : 'custom');
  const [provider, setProvider] = useState('');
  const [form, setForm] = useState({
    name: edit?.name ?? preset?.name ?? '', chainId: String(edit?.chainId ?? preset?.chainId ?? ''), rpcUrl: '',
    symbol: edit?.nativeCurrency.symbol ?? preset?.symbol ?? '', explorer: edit?.blockExplorer ?? preset?.explorer ?? '',
    shortName: edit?.shortName ?? '', currencyName: edit?.nativeCurrency.name ?? '',
    decimals: String(edit?.nativeCurrency.decimals ?? preset?.decimals ?? 18),
  });
  const [isTestnet, setTestnet] = useState(edit?.isTestnet ?? preset?.isTestnet ?? false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (key: keyof typeof form) => (value: string) => {
    setForm((f) => ({
      ...f,
      [key]: value,
      // The wallet shows the short name. One that the user did not write goes with the name: empty, it is the name.
      ...(key === 'name' && edit && ['', edit.shortName].includes(f.shortName) && { shortName: value === edit.name ? edit.shortName : '' }),
    }));
    setError(null);
    if (key === 'chainId') setProvider('');
  };
  const chainId = /^\d{1,16}$/.test(form.chainId.trim()) ? Number(form.chainId.trim()) : null;
  const { list, status, refresh } = useDirectory(!!preset?.bundled || (!!edit && mode === 'public'));
  const source = list?.find((item) => item.chainId === chainId) ?? preset ?? bundledDirectory.find((n) => n.chainId === chainId);
  const changedChain = !!edit && chainId !== edit.chainId;
  const decimals = /^\d{1,2}$/.test(form.decimals) ? Number(form.decimals) : NaN;
  const rpcUrl = mode === 'custom' ? form.rpcUrl.trim() : mode === 'public' ? provider : '';
  const ready = !!form.name.trim() && chainId !== null && !!form.symbol.trim() && decimals <= 36 &&
    (mode === 'keep' ? !changedChain : !!rpcUrl);
  const save = (draft: NetworkForm) => {
    setBusy(true);
    const saving = edit ? wallet.networks.update(edit.key, draft) : wallet.networks.add(draft);
    saving.then(
      () => nav.back(),
      (err: unknown) => { setReview(null); setError(err instanceof Error ? err.message : String(err)); },
    ).finally(() => setBusy(false));
  };
  const known = BUILT_IN_NETWORKS.find((n) => n.chainId === chainId);
  const previous = (!changedChain && edit ? edit.nativeCurrency.decimals : known?.nativeCurrency.decimals) ?? 18;
  const hidden = isTestnet && !showTestnets;
  // A new manual chain has no previous classification to change.
  const previousType = edit?.isTestnet ?? preset?.isTestnet ?? known?.isTestnet;
  const typeChanged = (testnet: boolean) => previousType !== undefined && testnet !== previousType;
  const defaultDecimals = known?.nativeCurrency.decimals;
  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready || busy || chainId === null) return;
    if (hiddenTestnetIds?.includes(chainId)) {
      setError('This network is already saved. Turn on Show testnets in Networks to edit it.');
      return;
    }
    setBusy(true);
    setError(null);
    const draft = { ...form, rpcUrl, chainId, decimals, isTestnet, currencyName: form.currencyName.trim() || undefined };
    const scanFailed = !!known && !!rpcUrl && !(await wallet.networks.supportsScan(rpcUrl).catch(() => false));
    if (scanFailed || decimals !== previous || changedChain || hidden || typeChanged(isTestnet)) {
      setBusy(false);
      setReview({ draft, scanFailed, previous });
    } else save(draft);
  };
  return (
    <Screen name="add-network" title={edit ? 'Edit network' : preset ? 'Review network' : 'Add a network'}>
      <form onSubmit={add}>
        <fieldset className="sheet-pad" style={{ paddingTop: 12, margin: 0, border: 0, minWidth: 0 }} disabled={busy || !!review}>
        {preset && source ? (
          <>
            <div className="net-summary">
              <NetworkIcon network={preset} size={44} />
              <div><h2>{preset.name}</h2><p className="caption">{source.bundled ? 'Built-in list' : 'Network directory'} · {preset.isTestnet ? 'Testnet' : 'Mainnet'}</p></div>
            </div>
            <Card>
              <KeyValue label="Chain ID">{preset.chainId}</KeyValue>
              <KeyValue label="Currency">{preset.symbol}</KeyValue>
              <KeyValue label="Explorer">{preset.explorer ? hostOf(preset.explorer) : 'None'}</KeyValue>
            </Card>
            <Field label="Decimals" name="decimals" inputMode="numeric" value={form.decimals} onText={set('decimals')} error={decimals <= 36 ? null : 'Use 0 to 36.'} />
            <DecimalDefault decimals={defaultDecimals} value={decimals} onReset={set('decimals')} />
          </>
        ) : (
          <>
            <Field label="Name" name="name" placeholder="My network" value={form.name} onText={set('name')} maxLength={64} autoFocus={!edit} />
            <Field label="Chain ID" name="chainId" inputMode="numeric" placeholder="10" value={form.chainId} onText={set('chainId')} error={form.chainId.trim() && chainId === null ? 'A whole number.' : null} />
            {changedChain && <Notice tone="negative" title="This replaces the network">Choose an RPC for the new chain ID. Balances and activity stay on the original chain.</Notice>}
            {!edit && <Field label="RPC URL" name="rpcUrl" type="url" placeholder="https://" autoComplete="off" spellCheck={false} value={form.rpcUrl} onText={set('rpcUrl')} hint="HTTPS, or HTTP on this computer." />}
            <div className="net-currency">
              <Field label="Currency symbol" name="symbol" placeholder="ETH" value={form.symbol} onText={set('symbol')} maxLength={12} />
              <Field label="Decimals" name="decimals" inputMode="numeric" value={form.decimals} onText={set('decimals')} error={decimals <= 36 ? null : 'Use 0 to 36.'} />
            </div>
            <DecimalDefault decimals={defaultDecimals} value={decimals} onReset={set('decimals')} />
            <Field label="Explorer URL (optional)" name="explorer" type="url" placeholder="https://" autoComplete="off" spellCheck={false} value={form.explorer} onText={set('explorer')} />
            <Disclosure title="More settings">
              <Field label="Short name" name="shortName" placeholder={form.name} maxLength={64} value={form.shortName} onText={set('shortName')} />
              <Field label="Currency name" name="currencyName" maxLength={64} value={form.currencyName} onText={set('currencyName')} />
              <KeyValue label="Test network"><Switch label="Test network" checked={isTestnet} onChange={setTestnet} /></KeyValue>
            </Disclosure>
          </>
        )}
        {(edit || preset) && (
          <>
            <Segmented label="RPC source" value={mode}
              options={[...(edit ? [{ value: 'keep' as const, label: 'Current' }] : []), { value: 'public', label: 'Public RPC' }, { value: 'custom', label: 'Custom RPC' }]}
              onChange={(next) => { if (!busy) { setMode(next); setError(null); } }} />
            {mode === 'keep' ? (
              <p className="caption wrap">Keep the existing RPC settings ({edit?.rpcHost}).</p>
            ) : mode === 'public' ? (
              <div className="net-provider">
                <div className="net-provider-head">
                  <label htmlFor="public-rpc">RPC provider</label>
                  <span className="caption" role="status">
                    {status === 'loading' ? 'Loading providers…' : status === 'failed' ? 'Refresh failed' :
                      !source ? 'No providers' : source.bundled ? `${source.rpcs.length} built in` : `${source.rpcs.length} available`}
                  </span>
                  <IconButton label="Refresh RPC providers" icon="sync" disabled={busy || status === 'loading'} onClick={refresh} />
                </div>
                <select id="public-rpc" value={provider} onChange={(e) => { setProvider(e.currentTarget.value); setError(null); }} required disabled={busy || !source}>
                  <option value="">{source ? 'Choose an RPC you trust' : status === 'loading' ? 'Loading…' : 'Use a custom RPC'}</option>
                  {provider && !source?.rpcs.some((rpc) => rpc.url === provider) && (
                    <option value={provider}>{hostOf(provider)} · Previous selection</option>
                  )}
                  {source?.rpcs.map(({ url, tracking }) => (
                    <option key={url} value={url}>{url.slice('https://'.length)} · Tracking {tracking}</option>
                  ))}
                </select>
                {provider && <p className="caption wrap">{provider}</p>}
              </div>
            ) : (
              <Field label="Custom RPC URL" name="rpcUrl" type="url" inputMode="url" placeholder="https://"
                autoComplete="off" autoCapitalize="none" spellCheck={false} required disabled={busy}
                value={form.rpcUrl} onText={set('rpcUrl')} hint="Paste the full URL from your RPC provider, including any API key." />
            )}
          </>
        )}
        {known && mode !== 'keep' && <p className="caption">Private scans will use this provider. Ender checks its log access before saving.</p>}
        <Notices items={[
          !!error && { id: 'error', tone: 'negative', title: edit ? 'Could not save the network' : 'Could not add the network', text: <span data-problem>{error}</span>, open: true },
          mode !== 'keep' && { id: 'rpc', tone: 'warning', title: 'Use an RPC you trust', text: `${rpcPrivacy(transport, rpcUrl)} It can also return wrong balances.` },
        ]} />
        <Button type="submit" size="lg" block busy={busy} disabled={!ready}>
          {busy ? mode === 'keep' ? 'Saving…' : 'Asking the RPC…' : edit ? 'Save changes' : 'Add the network'}
        </Button>
        </fieldset>
      </form>
      {review && (
        <ConfirmChange title="Review network changes" action="Save changes" busy={busy}
          onConfirm={() => save(review.draft)} onCancel={() => setReview(null)}
          messages={[
            review.previous !== review.draft.decimals && decimalMessage({ previous: review.previous, reference: defaultDecimals, next: review.draft.decimals, symbol: review.draft.symbol }),
            typeChanged(review.draft.isTestnet) && typeMessage(review.draft.isTestnet),
            changedChain && { id: 'replaces', tone: 'negative', title: `This replaces ${edit?.shortName}`, text: 'Its RPC settings go too. Funds and activity stay on the original chain.' },
            review.scanFailed && { id: 'scan', tone: 'negative', title: 'Your Railgun account may stop updating', text: `Ender couldn't verify private scanning on ${hostOf(review.draft.rpcUrl)}. Choose another RPC or save anyway.` },
            review.draft.isTestnet && !showTestnets && { id: 'hidden', tone: 'info', title: 'This network will be hidden', text: 'To see it, turn on "Show testnets" in Networks.' },
          ]}>
          <KeyValue label="Network">{review.draft.name} · {review.draft.chainId}</KeyValue>
          {review.previous !== review.draft.decimals && <DecimalChange previous={review.previous} reference={defaultDecimals} next={review.draft.decimals} symbol={review.draft.symbol} />}
          {typeChanged(review.draft.isTestnet) && <TypeChange testnet={review.draft.isTestnet} />}
        </ConfirmChange>
      )}
    </Screen>
  );
};
