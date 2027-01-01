/**
 * The notifications: what is wrong now (`issuesOf`). A button in the top bar, which is always there,
 * and its sheet. A red dot says that there is an issue that the user did not see yet.
 */
import { useEffect, type RefObject } from 'react';

import { useStore } from '@ender/react';

import { useNav } from '../nav';
import { Icon, LinkButton, Sheet, useFail } from '../ui';
import { NetworkIcon } from '../ui/NetworkIcon';
import { useWallet } from '../wallet';
import { issuesOf, stillSeen } from '../wallet/issues';

const useIssues = () => {
  const wallet = useWallet();
  const portfolio = useStore(wallet.portfolio);
  const { mode } = useStore(wallet.rpc);
  const { error } = useStore(wallet.nfts);
  const { networks } = useStore(wallet.networks);
  const networkOf = (key?: string) => networks.find((n) => n.key === key);
  return { issues: issuesOf(portfolio, mode, error, (key) => networkOf(key)?.shortName ?? key), scans: portfolio.scans, networkOf };
};

/** The IDs of the issues that the user saw in the sheet, until each is solved. It lasts as long as the wallet is open. */
export type Seen = RefObject<Set<string>>;

/** `open`: the sheet shows, and the user sees what is in it. */
export const NotificationsButton = ({ seen, open, onOpen }: { seen: Seen; open: boolean; onOpen: () => void }) => {
  const { issues, scans } = useIssues();
  useEffect(() => {
    seen.current = stillSeen(open ? new Set([...seen.current, ...issues.map((i) => i.id)]) : seen.current, issues, scans);
  });
  const fresh = !open && issues.some((i) => !seen.current.has(i.id));
  const label = fresh ? 'Notifications: something is wrong' : 'Notifications';
  return (
    <button type="button" className="icon-btn bell" data-notes={fresh ? 'new' : 'none'} aria-label={label} title={label} onClick={onOpen}>
      <Icon name="bell" />
      {fresh && <i className="bell-dot" />}
    </button>
  );
};

export const NotificationsSheet = ({ open, onClose }: { open: boolean; onClose: () => void }) => {
  const wallet = useWallet();
  const nav = useNav();
  const fail = useFail();
  const { issues, networkOf } = useIssues();
  return (
    <Sheet title="Notifications" open={open} onClose={onClose}>
      <ul className="notes" data-sheet="notifications">
        {issues.map((issue) => {
          const network = networkOf(issue.network);
          return (
            <li key={issue.id} className="note" data-note={issue.id} role="alert">
              {network ? <NetworkIcon network={network} size={20} /> : <Icon name="danger" size={20} />}
              <span className="note-main">
                <span className="note-title">{issue.title}</span>
                <span className="note-text">{issue.text}</span>
                {(issue.retry || issue.rpc) && (
                  <span className="note-acts">
                    {issue.retry && <LinkButton onClick={() => void wallet.portfolio.refresh().catch(fail)}>Try again</LinkButton>}
                    {issue.rpc && network && (
                      <LinkButton
                        onClick={() => {
                          onClose();
                          nav.go({ name: 'add-network', edit: network });
                        }}
                      >
                        Change the RPC
                      </LinkButton>
                    )}
                  </span>
                )}
              </span>
            </li>
          );
        })}
        {!issues.length && (
          <li className="note">
            <span className="note-text">No notifications</span>
          </li>
        )}
      </ul>
    </Sheet>
  );
};
