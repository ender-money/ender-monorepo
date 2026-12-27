/** What the sheet of a token and the sheet of a group have the same: the words about it, then its balances or its activity. */
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useStore } from '@ender/react';

import { useNav } from '../nav';
import { Segmented } from '../ui';
import { useWallet } from '../wallet';
import type { TokenInfo } from '../wallet';
import { ActivityRow, tokensIn } from './rows';

const TABS = [
  { value: 'balances', label: 'Balances' },
  { value: 'activity', label: 'Activity' },
] as const;

/**
 * `of`: true for a token that the sheet is about. `children`: the balances. The sheet has one height
 * for both tabs (`.asset` in the CSS), so the tabs stay in their place.
 */
export const AssetBody = ({ about, of, onClose, children }: { about?: string; of: (token: TokenInfo) => boolean; onClose: () => void; children: ReactNode }) => {
  const wallet = useWallet();
  const nav = useNav();
  const activity = useStore(wallet.activity);
  const { tokens } = useStore(wallet.portfolio);
  const [tab, setTab] = useState<(typeof TABS)[number]['value']>('balances');
  const entries = activity.filter((entry) => {
    if (entry.kind === 'nft') return false;
    const { token, to } = tokensIn(entry, tokens);
    return of(token) || (!!to && of(to));
  });
  return (
    <div className="asset">
      {about && <p className="asset-about">{about}</p>}
      <div className="tabrow">
        <Segmented label="Show" options={TABS} value={tab} onChange={setTab} />
      </div>
      {/* The balances stay on the page: a wallet that the user opened is still open after a look at the activity. */}
      <div data-list="asset-balances" hidden={tab !== 'balances'}>
        {children}
      </div>
      {tab === 'activity' && (
        <div data-list="asset-activity">
          {entries.length === 0 && <p className="list-note">No activity yet.</p>}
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
