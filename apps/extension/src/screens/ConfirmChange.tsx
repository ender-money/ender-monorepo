import type { ReactNode } from 'react';
import { fromUnits } from '@ender/design';
import { Button, KeyValue, LinkButton, Notices, Sheet } from '../ui';
import type { Message } from '../ui';

export function ConfirmChange({ title, action, danger, busy, onConfirm, onCancel, messages = [], children }: {
  title: string;
  action: string;
  danger?: boolean;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  /** What the change does, above its buttons. */
  messages?: (Message | false | null | undefined)[];
  children: ReactNode;
}) {
  return (
    <Sheet title={title} open onClose={() => { if (!busy) onCancel(); }}>
      <div className="sheet-pad" data-sheet="confirm-change">
        {children}
        <Notices items={messages} />
        <div className="trio">
          <Button type="button" size="lg" variant="secondary" disabled={busy} onClick={onCancel}>Cancel</Button>
          <Button type="button" size="lg" variant={danger ? 'danger' : 'primary'} busy={busy} onClick={onConfirm}>{action}</Button>
        </div>
      </div>
    </Sheet>
  );
}

export function DecimalDefault({ decimals, value, onReset }: { decimals?: number; value: number; onReset: (text: string) => void }) {
  if (decimals === undefined) return null;
  return (
    <div className="decimal-default caption">
      <span>Ender default · {decimals} decimals</span>
      {value !== decimals && <LinkButton onClick={() => onReset(String(decimals))}>Use default</LinkButton>}
    </div>
  );
}

/** What a change of the decimals does, in the list of its review. Null: back to Ender's own number. */
export const decimalMessage = ({ previous, next, reference, symbol }: { previous: number; next: number; reference?: number; symbol: string }): Message | null => {
  if (next === reference) return null;
  const amount = fromUnits(10n ** BigInt(next), reference ?? previous);
  return {
    id: 'decimals',
    tone: 'negative',
    title: 'This changes the amounts that you send',
    text: reference === undefined
      ? `Compared with your current setting of ${previous} decimals, entering 1 ${symbol} will send ${amount} ${symbol}.`
      : `Using Ender’s default of ${reference} decimals as the reference, entering 1 ${symbol} will send ${amount} ${symbol}.`,
  };
};

export const DecimalChange = ({ previous, next, reference, symbol }: { previous: number; next: number; reference?: number; symbol: string }) => (
  <>
    <KeyValue label="Decimals">{previous} → {next}</KeyValue>
    {next === reference && <p>Balances and transfers will use Ender’s default of {next} decimals for {symbol} again.</p>}
  </>
);
