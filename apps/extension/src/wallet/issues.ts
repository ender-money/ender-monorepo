/**
 * What is wrong now, for the notifications: the present state, with no history. One that is solved is
 * not in the list any more. A read that only runs is no issue.
 */
import type { PortfolioState, RpcState } from './index';

export type Issue = {
  /** The same one has the same ID each time. */
  id: string;
  /** The network that it is about, if it is one. */
  network?: string;
  title: string;
  text: string;
  /** The user can ask for the read again. */
  retry: boolean;
  /** Another RPC of the network can solve it. */
  rpc?: boolean;
};

const scanId = (network: string): string => `railgun ${network}`;

/** `nfts`: why the list of the NFTs did not open. `nameOf`: a network's short name. */
export const issuesOf = ({ unread, scans }: Pick<PortfolioState, 'unread' | 'scans'>, mode: RpcState['mode'], nfts: string | null, nameOf: (network: string) => string): Issue[] => {
  const failed = scans.filter((s) => s.status === 'failed');
  return [
    // The mixnet is one problem, not one for each network.
    ...(unread.some((u) => u.mixnet) ? [{ id: 'mixnet', title: `${mode === 'nym' ? 'Nym' : 'Nox'} is not connected`, text: 'Your public balances did not load.', retry: true }] : []),
    ...unread
      .filter((u) => !u.mixnet)
      .map((u) => ({
        id: `rpc ${u.network}`,
        network: u.network,
        title: `${nameOf(u.network)}'s RPC is not answering`,
        text: 'Balances there can be old, and a transaction there stays "Pending". Wait, or use another RPC.',
        retry: true,
        rpc: true,
      })),
    // A failure of the wallet itself is the same on each network: one line, and no retry repairs it.
    ...[...new Set(failed.filter((s) => !s.retry).map((s) => s.error))].map((error) => ({ id: `railgun: ${error}`, title: 'Railgun did not load', text: `${error ?? ''} Saved balances may be out of date.`.trim(), retry: false })),
    ...failed
      .filter((s) => s.retry)
      .map((s) => ({ id: scanId(s.network), network: s.network, title: `Railgun on ${nameOf(s.network)} did not load`, text: `${s.error ?? ''} The wallet tries again. Saved balances may be out of date.`.trim(), retry: true })),
    ...scans
      .filter((s) => s.history !== null)
      .map((s) => ({ id: `history ${s.network}`, network: s.network, title: `The private activity on ${nameOf(s.network)} did not load`, text: s.history!, retry: true })),
    ...(nfts ? [{ id: 'nfts', title: 'The NFTs did not load', text: nfts, retry: false }] : []),
  ];
};

/**
 * The issues that the user saw and that are not solved: one that comes back after that is new again.
 * A failed read of Railgun that runs again is not solved yet.
 */
export const stillSeen = (seen: ReadonlySet<string>, issues: readonly Issue[], scans: PortfolioState['scans']): Set<string> => {
  const open = new Set([...issues.map((i) => i.id), ...scans.filter((s) => s.status !== 'done').map((s) => scanId(s.network))]);
  return new Set([...seen].filter((id) => open.has(id)));
};
