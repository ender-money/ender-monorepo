// The hash of each commitment of a QuickSync snapshot, and nothing else of it: what a wallet needs to make
// RAILGUN's Merkle trees when Lite Sync finds its notes (`packages/engine/src/lite-sync.ts`). Local tests only so
// far: nothing uploads the files.
//   node scripts/hashes-export.mjs <snapshot> <network> [network...]
// It reads `<snapshot>/<network>.json` (the head) and `<snapshot>/<network>/`, and writes there
//   hashes/<tree>.bin   32 bytes for each leaf, in order. A tree only grows, so a wallet asks for the bytes after its own.
//   hashes/head.json    { cursor, trees }: the last block, and the number of leaves of each tree.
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
  for (const { file } of head.chunks) JSON.parse(gunzipSync(readFileSync(join(folder, file))).toString()).commitments.forEach(add);
  for (const line of readFileSync(join(folder, head.tail.file), 'utf8').split('\n')) {
    if (!line) continue;
    const [kind, row] = JSON.parse(line);
    if (kind === 'commitments') add(row);
  }
  mkdirSync(join(folder, 'hashes'), { recursive: true });
  const lengths = Array.from(trees, (leaves, tree) => {
    if (!leaves || Array.from(leaves).some((l) => l?.length !== 32)) throw new Error(`${network}: tree ${tree} has a gap or a wrong hash`);
    writeFileSync(join(folder, 'hashes', `${tree}.bin`), Buffer.concat(leaves));
    return leaves.length;
  });
  writeFileSync(join(folder, 'hashes', 'head.json'), JSON.stringify({ cursor: head.cursor, trees: lengths }));
  return { cursor: head.cursor, trees: lengths };
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [snapshot, ...networks] = process.argv.slice(2);
  if (!snapshot || !networks.length) throw new Error('usage: node scripts/hashes-export.mjs <snapshot> <network> [network...]');
  for (const network of networks) console.log(network, JSON.stringify(exportHashes(snapshot, network)));
}
