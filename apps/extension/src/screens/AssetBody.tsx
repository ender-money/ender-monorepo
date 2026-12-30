/** What the sheet of a token and the sheet of a group have the same: the headline, the words about it, then its balances or its activity. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useStore } from '@ender/react';

import { useNav } from '../nav';
import { motion } from '@ender/design';
import { IconButton, Segmented, Signed, Usd, Veiled, lessMotion } from '../ui';
import { useWallet } from '../wallet';
import type { TokenInfo } from '../wallet';
import { UnreadHistory } from './parts';
import { ActivityRow, tokensIn } from './rows';

const TABS = [
  { value: 'balances', label: 'Balances' },
  { value: 'activity', label: 'Activity' },
] as const;

/**
 * The headline: the mark and the name, then the value on its own line, and the amount below it. The
 * amount is exact, as the large one of a review, and it never breaks inside the number while it fits
 * a line. `value`: none for a token with no price. `price`: of one. `note`: more on the last line.
 */
export const AssetHead = ({ mark, name, value, amount, symbol, price, note, onClose }: { mark: ReactNode; name: string; value: ReactNode; amount: string; symbol: string; price?: number | null; note?: ReactNode; onClose: () => void }) => (
  <div className="sheet-top asset-top">
    <div className="asset-name">
      {mark}
      <h2 className="row-title">{name}</h2>
      <IconButton icon="close" label="Close" onClick={onClose} />
    </div>
    {value != null && (
      <p className="asset-value">
        <Veiled>{value}</Veiled>
      </p>
    )}
    <p className="asset-amount" data-alone={value == null || undefined}>
      <span>
        <Veiled unit={symbol}>
          <Signed value={amount} />
        </Veiled>
      </span>
      {price != null && (
        <>
          {' '}
          <span>
            at <Usd value={price} /> each
          </span>
        </>
      )}
      {note}
    </p>
  </div>
);

/**
 * `of`: true for a token that the sheet is about. `note`: what the total in the header does not
 * count, on both tabs as the header is. `children`: the balances. The sheet is as high as its
 * balances. The activity can make it higher and never lower, so the tabs move at most one way.
 */
export const AssetBody = ({ about, note, of, onClose, children }: { about?: string; note?: string | null; of: (token: TokenInfo) => boolean; onClose: () => void; children: ReactNode }) => {
  const wallet = useWallet();
  const nav = useNav();
  const activity = useStore(wallet.activity);
  const { tokens, scans } = useStore(wallet.portfolio);
  const [tab, setTab] = useState<(typeof TABS)[number]['value']>('balances');
  const box = useRef<HTMLDivElement>(null);
  /** The height of the sheet before the change of the tab. */
  const before = useRef(0);
  const sheet = (): HTMLElement | null | undefined => box.current?.closest('dialog');
  const show = (next: typeof tab): void => {
    const el = sheet();
    if (el) {
      before.current = el.offsetHeight;
      if (next === 'activity') el.style.setProperty('--tall', `${el.offsetHeight}px`);
      else el.style.removeProperty('--tall');
    }
    setTab(next);
  };
  useLayoutEffect(() => {
    const el = sheet();
    const from = before.current;
    before.current = 0;
    if (!el || !from || from === el.offsetHeight || lessMotion()) return;
    el.animate([{ height: `${from}px` }, { height: `${el.offsetHeight}px` }], { duration: motion.time.move, easing: `cubic-bezier(${motion.ease.join(',')})` });
  }, [tab]);
  // The dialog stays in the page after its content.
  useEffect(() => {
    const el = sheet();
    return () => void el?.style.removeProperty('--tall');
  }, []);
  const entries = activity.filter((entry) => {
    if (entry.kind === 'nft') return false;
    const { token, to } = tokensIn(entry, tokens);
    return of(token) || (!!to && of(to));
  });
  // A network of these tokens whose private activity did not load: a list with no row says nothing then.
  const unread = scans.filter((s) => s.history !== null && tokens.some((t) => t.network === s.network && of(t)));
  return (
    <div ref={box} className="asset">
      {about && <p className="asset-about">{about}</p>}
      {note && <p className="caption asset-note">{note}</p>}
      <div className="tabrow">
        <Segmented label="Show" options={TABS} value={tab} onChange={show} />
      </div>
      {/* The balances stay on the page: a wallet that the user opened is still open after a look at the activity. */}
      <div data-list="asset-balances" hidden={tab !== 'balances'}>
        {children}
      </div>
      {tab === 'activity' && (
        <div data-list="asset-activity">
          {unread.length > 0 && <UnreadHistory scans={unread} />}
          {entries.length === 0 && unread.length === 0 && <p className="list-note">No activity yet.</p>}
          {entries.map((entry) => (
            <ActivityRow
              key={entry.id}
              activity={entry}
              onClick={() => {
                onClose();
                nav.open({ activity: entry.id });
              }}
            />
          ))}
        </div>
      )}
    </div>
  );
};
