import { gunzipSync } from 'node:zlib';
import { AES } from '@railgun-engine/utils/encryption/aes';
import { encryptedDataToCiphertext } from '@railgun-engine/utils/encryption/ciphertext';
import { runTask } from '../src/cpu-tasks';
import type { SealedNote } from '../src/cpu-pool';
import { initCurve25519Promise } from '@railgun-engine/utils/scalar-multiply';

type Row = {
  treeNumber: number; treePosition: number; blockTimestamp: string; commitmentType: string;
  encryptedRandom: [string, string]; shieldKey: string; encryptedBundle: string[];
  ciphertext: Cipher; legacyCiphertext: Cipher;
};
type Cipher = {
  blindedSenderViewingKey: string; blindedReceiverViewingKey: string; ephemeralKeys: [string, string];
  ciphertext: { iv: string; tag: string; data: string[] }; memo: string | string[];
};
const hex = (s: string) => s.replace(/^0x/, '');
function sealed(row: Row): SealedNote | null {
  if (row.commitmentType === 'LegacyGeneratedCommitment') return null;
  if (row.commitmentType === 'ShieldCommitment') return { type: 'shield', point: hex(row.shieldKey), bundle: row.encryptedBundle };
  const legacy = row.commitmentType === 'LegacyEncryptedCommitment';
  if (!legacy && row.commitmentType !== 'TransactCommitment') throw Error(row.commitmentType);
  const c = legacy ? row.legacyCiphertext : row.ciphertext;
  const { iv, tag, data } = c.ciphertext;
  return {
    type: legacy ? 'legacy' : 'transact',
    points: legacy ? c.ephemeralKeys : [c.blindedSenderViewingKey, c.blindedReceiverViewingKey],
    iv: hex(iv), tag: hex(tag), data: data.map(hex), memo: c.memo,
  };
}

/** The copy can count on past a tree's end: Ethereum's 0/65536 is 1/0. */
const idOf = (chain: string, r: Row) => [chain, r.treeNumber + (r.treePosition >> 16), r.treePosition & 0xffff].join('/');
type Entry = { id: string; time: number; note: SealedNote };
/** The snapshot drops leading zeros in old rows. RAILGUN's QuickSync formatters put them back. */
const padded = ([ivTag, data]: [string, string]): [string, string] => [hex(ivTag).padStart(64, '0'), hex(data).padStart(32, '0')];
const generated: { chain: string; id: string; time: number; data: [string, string] }[] = [];
const pages: { chain: string; first: number; last: number; json: string }[] = [];
async function load(root: string | undefined, lane: number, fixtures: Row[]) {
  await initCurve25519Promise;
  let total = 0;
  const entries = fixtures.filter(r => !r.encryptedRandom && r.treePosition % 2 === lane).map(r => ({
    id: idOf('fixture', r), time: 1, note: sealed(r),
  }));
  pages.push({ chain: 'fixture', first: 1, last: 1, json: JSON.stringify(entries) });
  for (const r of fixtures) if (r.treePosition % 2 === lane && r.encryptedRandom) {
    generated.push({ chain: 'fixture', time: 1, id: idOf('fixture', r), data: padded(r.encryptedRandom) });
  }
  if (!root) return 0;
  for (const chain of ['eth', 'arb', 'bsc', 'polygon', 'base']) {
    const head = await Bun.file(root + '/' + chain + '.json').json();
    for (const part of [...head.chunks, head.tail]) {
      const file = Bun.file(root + '/' + chain + '/' + part.file);
      const rows: Row[] = part === head.tail
        ? (await file.text()).trim().split('\n').filter(Boolean).map(s => JSON.parse(s)).filter(([k]) => k === 'commitments').map(([, r]) => r)
        : JSON.parse(gunzipSync(await file.bytes()).toString()).commitments;
      let entries: Entry[] = [];
      function flush() {
        const times = entries.map(e => e.time);
        pages.push({ chain, first: Math.min(...times), last: Math.max(...times), json: JSON.stringify(entries) });
        entries = [];
      }
      for (const r of rows) {
        if (Number(r.treePosition) % 2 !== lane) continue;
        total++;
        const note = sealed(r);
        const id = idOf(chain, r);
        const time = Number(r.blockTimestamp);
        if (note) entries.push({ id, time, note });
        else generated.push({ chain, id, time, data: padded(r.encryptedRandom) });
        if (entries.length === 512) flush();
      }
      if (entries.length) flush();
    }
  }
  Bun.gc(true);
  return total;
}
async function scan(key: Uint8Array, chain: string, from: number, until: number) {
  const matches: string[] = [];
  let count = 0;
  try {
    // RAILGUN TransactNote.deserializeLegacy checks this separate record format.
    for (const row of generated) {
      if (chain ? row.chain !== chain : row.chain === 'fixture') continue;
      if (row.time < from || row.time >= until) continue;
      count++;
      const cipher = encryptedDataToCiphertext(row.data);
      try { AES.decryptGCM(cipher, key); } catch { continue; }
      matches.push(row.id);
    }
    for (const page of pages) {
      if ((!chain && page.chain === 'fixture') || (chain && page.chain !== chain) || page.last < from || page.first >= until) continue;
      const rows = (JSON.parse(page.json) as Entry[]).filter(e => e.time >= from && e.time < until);
      const flags = await runTask({ kind: 'opens', viewingKey: key, notes: rows.map(e => e.note) });
      flags.forEach((hit, i) => { if (hit) matches.push(rows[i]!.id); });
      count += rows.length;
    }
    return { count, matches };
  } finally { key.fill(0); }
}
self.onmessage = async ({ data }) => {
  try {
    const result = data.fixtures ? await load(data.root, data.lane, data.fixtures) : await scan(data.key, data.chain, data.from, data.until);
    postMessage({ result });
  } catch (err) { postMessage({ error: String(err) }); }
};
