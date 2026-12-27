// The hash of each commitment of a QuickSync snapshot, and nothing else of it: what a wallet needs to make
// RAILGUN's Merkle trees when Lite Sync finds its notes (`packages/engine/src/lite-sync.ts`). Local tests only so
// far: nothing uploads the files.
//   node scripts/hashes-export.mjs <snapshot> <network> [network...]
// It reads `<snapshot>/<network>.json` (the head) and `<snapshot>/<network>/`, and writes there
//   hashes/<tree>.bin   32 bytes for each leaf, in order. A tree only grows, so a wallet asks for the bytes after its own.
//   hashes/txid-<tree>.bin   the same of RAILGUN's TXID tree (one leaf for each RAILGUN transaction), for the proofs of
//                       innocence. Up to the first row with no `leafHash`: the Worker adds those some time later.
//   hashes/head.json    { cursor, trees, txids }: the last block, and the number of leaves of each tree.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

export const exportHashes = (snapshot, network) => {
  const folder = join(snapshot, network);
  const head = JSON.parse(readFileSync(`${folder}.json`, 'utf8'));
  /** @type {Buffer[][]} */
  const trees = [];
  // The copy can count on past a tree's end (Ethereum has a leaf at 0/65536, which is 1/0), as RAILGUN's engine expects.
  const add = ({ treeNumber, treePosition, hash }) => {
    ((trees[treeNumber + (treePosition >> 16)] ??= [])[treePosition & 0xffff] = Buffer.from(BigInt(hash).toString(16).padStart(64, '0'), 'hex'));
  };
  /** @type {{ id: string, leafHash?: string }[]} */
  const transactions = [];
  for (const { file } of head.chunks) {
    const rows = JSON.parse(gunzipSync(readFileSync(join(folder, file))).toString());
    rows.commitments.forEach(add);
    for (const { id, leafHash } of rows.transactions ?? []) transactions.push({ id, leafHash });
  }
  for (const line of readFileSync(join(folder, head.tail.file), 'utf8').split('\n')) {
    if (!line) continue;
    const [kind, row] = JSON.parse(line);
    if (kind === 'commitments') add(row);
    if (kind === 'transactions') transactions.push({ id: row.id, leafHash: row.leafHash });
  }
  mkdirSync(join(folder, 'hashes'), { recursive: true });
  const lengths = Array.from(trees, (leaves, tree) => {
    if (!leaves || Array.from(leaves).some((l) => l?.length !== 32)) throw new Error(`${network}: tree ${tree} has a gap or a wrong hash`);
    writeFileSync(join(folder, 'hashes', `${tree}.bin`), Buffer.concat(leaves));
    return leaves.length;
  });
  // RAILGUN's order.
  transactions.sort((a, b) => (a.id < b.id ? -1 : 1));
  const end = transactions.findIndex((t) => !t.leafHash);
  const leaves = transactions.slice(0, end < 0 ? undefined : end).map((t) => Buffer.from(t.leafHash, 'hex'));
  if (leaves.some((l) => l.length !== 32)) throw new Error(`${network}: a wrong leaf hash of the TXID tree`);
  const txids = Array.from({ length: Math.ceil(leaves.length / 65536) }, (_, tree) => {
    const part = leaves.slice(tree * 65536, (tree + 1) * 65536);
    writeFileSync(join(folder, 'hashes', `txid-${tree}.bin`), Buffer.concat(part));
    return part.length;
  });
  const all = { cursor: head.cursor, trees: lengths, txids };
  writeFileSync(join(folder, 'hashes', 'head.json'), JSON.stringify(all));
  return all;
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [snapshot, ...networks] = process.argv.slice(2);
  if (!snapshot || !networks.length) throw new Error('usage: node scripts/hashes-export.mjs <snapshot> <network> [network...]');
  for (const network of networks) console.log(network, JSON.stringify(exportHashes(snapshot, network)));
}
