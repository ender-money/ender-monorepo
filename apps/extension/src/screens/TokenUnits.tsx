import { useState } from 'react';
import { BUILT_IN_TOKENS } from '@ender/sdk';
import { short } from '@ender/design';
import { useStore } from '@ender/react';
import { Button, Disclosure, Field, Row, Sheet } from '../ui';
import { useWallet, type TokenInfo } from '../wallet';
import { ConfirmChange, DecimalDefault, DecimalChange, decimalMessage } from './ConfirmChange';

export function TokenUnits({ choices }: { choices: TokenInfo[] }) {
  const wallet = useWallet();
  const { networks } = useStore(wallet.networks);
  const [editing, setEditing] = useState<TokenInfo | null>(null);
  const [value, setValue] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const name = (token: TokenInfo) => networks.find((n) => n.key === token.network)?.shortName ?? token.network;
  const next = /^\d{1,2}$/.test(value) ? Number(value) : NaN;
  const chainId = networks.find((n) => n.key === editing?.network)?.chainId;
  const reference = editing && chainId ? BUILT_IN_TOKENS[chainId]?.find((t) => t.address === editing.address)?.decimals : undefined;
  const save = async () => {
    if (!editing?.address || busy) return;
    setBusy(true);
    try {
      await wallet.portfolio.setDecimals(editing.network, editing.address, next);
      setEditing(null);
      setBusy(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save decimals.');
      setBusy(false);
    }
  };
  return (
    <div className="page-more">
      <Disclosure title="Edit token decimals">
        {choices.map((t) => (
          <Row key={`${t.network}:${t.address}`} className="unit-option" title={`${t.symbol} · ${name(t)}`} meta={<span className="mono">{short(t.address!)}</span>}
            end={<span className="row-value">{t.decimals} decimals</span>} opens onClick={() => {
              setEditing(t);
              setValue(String(t.decimals));
              setConfirming(false);
              setError('');
            }} />
        ))}
      </Disclosure>
      {editing && !confirming && (
        <Sheet title="Edit decimals" open onClose={() => setEditing(null)}>
          <div className="sheet-pad">
            <p>{editing.symbol} · {name(editing)}</p>
            <p className="caption mono wrap">{editing.address}</p>
            <Field label="Decimals" inputMode="numeric" value={value} onText={setValue} error={next <= 36 ? null : 'Use a whole number from 0 to 36.'} />
            <DecimalDefault decimals={reference} value={next} onReset={setValue} />
            <Button block disabled={!(next <= 36) || next === editing.decimals} onClick={() => setConfirming(true)}>Review change</Button>
          </div>
        </Sheet>
      )}
      {editing && confirming && (
        <ConfirmChange title={next === reference ? "Restore default decimals?" : "Change token decimals?"} action="Save change" busy={busy} onConfirm={save} onCancel={() => setConfirming(false)}
          messages={[decimalMessage({ previous: editing.decimals, reference, next, symbol: editing.symbol }), !!error && { id: 'error', tone: 'negative', title: 'Could not save it', text: error, open: true }]}>
          <p>{editing.symbol} · {name(editing)}</p>
          <DecimalChange previous={editing.decimals} reference={reference} next={next} symbol={editing.symbol} />
        </ConfirmChange>
      )}
    </div>
  );
}
