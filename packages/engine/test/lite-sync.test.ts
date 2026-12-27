// `bun test` in packages/engine. A leaf with a hash alone must never pass for a leaf that was tried: RAILGUN would not
// come back to it, and a note there would be missing from the balance with no error. `bench/lite-spend.ts` has the rest.
import { afterAll, expect, test } from 'bun:test';

import { giveRows } from '../src/quick-sync-r2';

const HOST = 'https://sync.ender.money/sepolia';
const chain = { type: 0, id: 11155111 };
const hash = (n: number) => n.toString(16).padStart(64, '0');
const realFetch = globalThis.fetch;
const before = process.env.LITE_SYNC_URL;
afterAll(() => {
  globalThis.fetch = realFetch;
  if (before === undefined) delete process.env.LITE_SYNC_URL;
  else process.env.LITE_SYNC_URL = before;
});

test('a wallet that the service did not search for stops at a hash; one that it did passes', async () => {
  process.env.LITE_SYNC_URL = 'http://127.0.0.1:1';
  // A copy of its own: the other test files have the module with no Lite Sync.
  const { liteEvents, withoutHashOnly } = (await import(`../src/lite-sync.ts?${'on'}`)) as typeof import('../src/lite-sync');
  // The service is one block behind the hashes, with one leaf less.
  let service = { cursor: 9, trees: [3] };
  const bodies: number[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url === `${HOST}/hashes/head.json`) return Response.json({ cursor: 10, trees: [4] });
    if (url === `${HOST}/hashes/0.bin`) return new Response(Buffer.from([1, 2, 3, 4].map(hash).join(''), 'hex'));
    if (url.startsWith('http://127.0.0.1:1/scan')) {
      bodies.push((init!.body as Uint8Array).length);
      return Response.json({ copy: service, rows: { commitments: [], nullifiers: [], unshields: [] } });
    }
    throw new Error(url);
  }) as typeof fetch;
  const wallet = () => ({
    getViewingKeyPair: () => ({ privateKey: new Uint8Array(32).fill(7) }),
    getWalletDetails: async () => ({ treeScannedHeights: [] }),
    TXOs: async () => [{ tree: 0, position: 1, spendtxid: false as const }, { tree: 0, position: 2, spendtxid: 'ab' }],
  });
  const [searched, other] = [wallet(), wallet()];
  const none = { commitmentEvents: [], unshieldEvents: [], nullifierEvents: [] };
  const engine = { wallets: { searched }, quickSyncEvents: async () => none };
  const tree = { getTreeLength: async () => 0, getFirstInvalidMerklerootTree: () => undefined, getData: async () => { throw new Error('no leaf'); }, updateData: async () => {} };
  const whole = { ...none, whole: true };
  const events = await liteEvents(engine, tree, 'V2_PoseidonMerkle', chain, async () => whole);

  // The key and the one unspent note; and only the leaves that the service has.
  expect(bodies).toEqual([32 + 9]);
  const leaves = events.commitmentEvents[0]!.commitments;
  expect(leaves.map((l) => l.hash)).toEqual([1, 2, 3].map(hash));
  expect(withoutHashOnly(searched, chain.id, 0, 0, leaves)).toEqual([null, null, null]);
  expect(() => withoutHashOnly(other, chain.id, 0, 0, leaves)).toThrow('did not search');
  // After the end of what the service has, in another tree, and on another chain.
  expect(() => withoutHashOnly(searched, chain.id, 0, 1, leaves)).toThrow('did not search');
  expect(() => withoutHashOnly(searched, chain.id, 1, 0, leaves)).toThrow('did not search');
  expect(() => withoutHashOnly(searched, 1, 0, 0, leaves)).toThrow('did not search');
  // A whole row is RAILGUN's to try, for each wallet.
  const row = { hash: hash(1), commitmentType: 'ShieldCommitment' };
  expect(withoutHashOnly(other, chain.id, 0, 0, [row])).toEqual([row]);

  // Two copies that do not agree, and no wallet: the whole history.
  service = { cursor: 9, trees: [5] };
  expect(await liteEvents(engine, tree, 'V2_PoseidonMerkle', chain, async () => whole)).toBe(whole);
  expect(await liteEvents({ ...engine, wallets: {} }, tree, 'V2_PoseidonMerkle', chain, async () => whole)).toBe(whole);
  giveRows(chain.id, undefined);
});
