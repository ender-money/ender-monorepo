/** What the notifications list, and when the bell has its dot again. */
import { expect, test } from 'bun:test';

import { issuesOf, stillSeen } from '../src/wallet/issues';
import type { Scan } from '../src/wallet';

const names: Record<string, string> = { ethereum: 'Ethereum', arbitrum: 'Arbitrum' };
const scan = (network: string, more: Partial<Scan> = {}): Scan => ({ network, status: 'done', progress: 1, error: null, retry: true, history: null, ...more });
const of = (state: Partial<Parameters<typeof issuesOf>[0]>, nfts: string | null = null, mode: 'nox' | 'nym' | 'direct' = 'nox') => issuesOf({ unread: [], scans: [], ...state }, mode, nfts, (n) => names[n]!);

test('a read that runs is no issue', () => {
  expect(of({ scans: [scan('ethereum', { status: 'scanning', progress: 0.3 }), scan('arbitrum', { status: 'waiting' })] })).toEqual([]);
});

test('each thing that is wrong has one line, with what can solve it', () => {
  const dead = { network: 'arbitrum', error: 'No answer.', mixnet: false };
  expect(of({ unread: [dead] })).toEqual([
    { id: 'rpc arbitrum', network: 'arbitrum', title: "Arbitrum's RPC is not answering", text: 'Balances there can be old, and a transaction there stays "Pending". Wait, or use another RPC.', retry: true, rpc: true },
  ]);
  // The mixnet: one line for all the networks, and no other RPC solves it.
  const offline = ['ethereum', 'arbitrum'].map((network) => ({ network, error: 'Off.', mixnet: true }));
  expect(of({ unread: offline }, null, 'nym').map((i) => [i.title, !!i.rpc])).toEqual([['Nym is not connected', false]]);
  // The wallet's own failure is one line too, and has no retry.
  const own = ['ethereum', 'arbitrum'].map((n) => scan(n, { status: 'failed', error: 'The engine did not start.', retry: false }));
  expect(of({ scans: own }).map((i) => [i.title, i.retry])).toEqual([['Railgun did not load', false]]);
  expect(of({ scans: [scan('ethereum', { status: 'failed', error: 'Stopped.' }), scan('arbitrum', { history: 'No answer.' })] }, 'Broken.').map((i) => i.title)).toEqual([
    'Railgun on Ethereum did not load',
    'The private activity on Arbitrum did not load',
    'The NFTs did not load',
  ]);
});

test('an issue that the user saw is new again only after it was solved', () => {
  const failed = [scan('ethereum', { status: 'failed', error: 'Stopped.' })];
  const issues = of({ scans: failed, unread: [{ network: 'arbitrum', error: '', mixnet: false }] });
  const seen = stillSeen(new Set(issues.map((i) => i.id)), issues, failed);
  expect([...seen].sort()).toEqual(['railgun ethereum', 'rpc arbitrum']);
  // The read runs again: it is not solved. The RPC answers: it is.
  const again = [scan('ethereum', { status: 'scanning' })];
  expect([...stillSeen(seen, of({ scans: again }), again)]).toEqual(['railgun ethereum']);
  expect([...stillSeen(seen, [], [scan('ethereum')])]).toEqual([]);
});
