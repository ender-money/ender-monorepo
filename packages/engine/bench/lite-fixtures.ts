// Synthetic encrypted records in the QuickSync wire format. No wallet or seed needed.
import { getNoteBlindingKeys, getPublicViewingKey, getSharedSymmetricKey } from '@railgun-engine/utils/keys-utils';
import { getNoteBlindingKeysLegacy, getSharedSymmetricKeyLegacy } from '@railgun-engine/utils/keys-utils-legacy';
import { ciphertextToEncryptedRandomData } from '@railgun-engine/utils/encryption/ciphertext';
import { AES } from '@railgun-engine/utils/encryption/aes';
import { ShieldNoteERC20 } from '@railgun-engine/note/erc20/shield-note-erc20';
import { initPoseidonPromise } from '@railgun-engine/utils/poseidon';
import { initCurve25519Promise } from '@railgun-engine/utils/scalar-multiply';
import { poseidonHex } from '@railgun-engine/utils/poseidon';
import { ByteLength, ByteUtils } from '@railgun-engine/utils/bytes';
import { TransactNote } from '@railgun-engine/note/transact-note';

const bytes = (n = 32) => crypto.getRandomValues(new Uint8Array(n));
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const prefixed = (s: string) => '0x' + s;
const unhex = (s: string) => new Uint8Array(Buffer.from(s, 'hex'));
/** Encodings where curve libraries can disagree: small-order points, y values of p or more, and "negative zero". */
const ODD_POINTS = [
  '00'.repeat(32), '01' + '00'.repeat(31), '01' + '00'.repeat(30) + '80', '02' + '00'.repeat(31), '00'.repeat(31) + '80',
  'ec' + 'ff'.repeat(30) + '7f', 'ed' + 'ff'.repeat(30) + '7f', 'ee' + 'ff'.repeat(30) + '7f', 'ee' + 'ff'.repeat(31), 'ff'.repeat(32),
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05', 'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
];
/** Random data that `bob` can open at a point that this code did not make: points of the chain, and the odd ones. */
async function atPoints(points: string[], bob: Uint8Array) {
  const rows: object[] = [];
  for (const [i, point] of points.entries()) {
    const legacy = i % 5 === 1, shield = i % 5 === 2;
    const words = Array.from({ length: shield ? 1 : 3 }, () => hex(bytes(shield ? 16 : 32)));
    if (!shield && i % 3) words.push(hex(bytes(i % 3 === 1 ? 10 : 75)));
    // Bytes that are no point give no key. The random one makes a note that nobody can open.
    const shared = await (legacy ? getSharedSymmetricKeyLegacy : getSharedSymmetricKey)(bob, unhex(point)) ?? bytes();
    const sealed = AES.encryptGCM(words, shared);
    const other = points[(i * 7 + 3) % points.length]!;
    const pair = (i % 2 ? [point, other] : [other, point]).map(prefixed);
    const ciphertext = { iv: prefixed(sealed.iv), tag: prefixed(sealed.tag), data: sealed.data.slice(0, 3).map(prefixed) };
    const memo = prefixed(sealed.data[3] ?? '');
    if (shield) {
      rows.push({
        commitmentType: 'ShieldCommitment', shieldKey: prefixed(point),
        encryptedBundle: [prefixed(sealed.iv + sealed.tag), prefixed(sealed.data[0]! + hex(bytes(16))), prefixed(hex(bytes()))],
      });
    } else if (legacy) rows.push({ commitmentType: 'LegacyEncryptedCommitment', legacyCiphertext: { ciphertext, ephemeralKeys: pair, memo: ['0x', '0x', memo] } });
    else rows.push({ commitmentType: 'TransactCommitment', ciphertext: { ciphertext, blindedSenderViewingKey: pair[0], blindedReceiverViewingKey: pair[1], memo } });
  }
  return rows;
}
/** As RAILGUN's `AbstractWallet`: the nullifier of the note at this position, for this viewing key. */
export const nullifierOf = (viewingKey: Uint8Array, position: number) => {
  const nullifyingKey = ByteUtils.hexToBigInt(poseidonHex([ByteUtils.fastBytesToHex(viewingKey)]));
  return prefixed(ByteUtils.nToHex(TransactNote.getNullifier(nullifyingKey, position), ByteLength.UINT_256));
};
const nullifierRow = (nullifier: string, treeNumber: number, transactionHash: string) => ({
  id: prefixed(hex(bytes(32)) + hex(bytes(32))), blockNumber: '1', nullifier, transactionHash, blockTimestamp: '1', treeNumber,
});
const unshieldRow = (transactionHash: string) => ({
  id: prefixed(hex(bytes(36))), blockNumber: '1', to: prefixed(hex(bytes(20))), transactionHash, fee: '25', blockTimestamp: '1',
  amount: '9975', eventLogIndex: '7', token: { id: prefixed(hex(bytes(32))), tokenType: 'ERC20', tokenSubID: '0x00', tokenAddress: prefixed(hex(bytes(20))) },
});

/**
 * Spends in tree 0 and their unshields, with RAILGUN's nullifiers: Bob's notes 0 and 1 in `spentTx`; Bob's note
 * 2 but in tree 1, and Alice's note 1, which she sent: neither is a spend of a note that the key received.
 * And `keys`: each spent a note at (tree 3, 1000 + i). Half of them are above the field's modulus.
 */
function spends(alice: Uint8Array, bob: Uint8Array) {
  const [spentTx, otherTx] = [prefixed(hex(bytes())), prefixed(hex(bytes()))];
  const nullifiers = [
    nullifierRow(nullifierOf(bob, 0), 0, spentTx), nullifierRow(nullifierOf(bob, 1), 0, spentTx),
    nullifierRow(nullifierOf(bob, 2), 1, otherTx), nullifierRow(nullifierOf(alice, 1), 0, otherTx),
  ];
  const unshields = [unshieldRow(spentTx), unshieldRow(otherTx)];
  const keys = Array.from({ length: 16 }, (_, i) => {
    const key = bytes();
    key[0] = i % 2 ? 0xff : 0x00;
    const position = 1000 + i, tx = prefixed(hex(bytes()));
    nullifiers.push(nullifierRow(nullifierOf(key, position), 3, tx));
    return { key, position, tx };
  });
  return { spentTx, nullifiers, unshields, keys };
}

/**
 * RAILGUN transactions, in the order of the TXID tree. The third one makes a commitment past its tree's end, the fourth
 * only unshields (RAILGUN gives it tree 99999), and the last has no leaf hash yet: the tree ends before it.
 */
const transactions = () => {
  const word = (n: number) => n.toString(16).padStart(64, '0');
  const row = (n: number, block: number, index: number, out: [number, number], commitments: number, hasUnshield: boolean, treeIn = 0) => ({
    id: `0x${word(block)}${word(index)}${word(0)}`, blockNumber: String(block), nullifiers: [prefixed(hex(bytes()).replace(/^../, '00')), prefixed(hex(bytes()))], commitments: Array.from({ length: commitments }, () => prefixed(hex(bytes()))),
    utxoTreeIn: String(treeIn), utxoTreeOut: String(out[0]), utxoBatchStartPositionOut: String(out[1]), hasUnshield, ...(n < 4 && { leafHash: hex(bytes()) }),
  });
  return [row(0, 9, 2, [0, 10], 2, false), row(1, 10, 1, [0, 12], 3, true), row(2, 10, 12, [0, 65535], 2, false), row(3, 300, 0, [99999, 99999], 1, true, 1), row(4, 301, 0, [1, 1], 1, false)];
};

export async function fixtures(chainPoints: string[] = []) {
  await Promise.all([initPoseidonPromise, initCurve25519Promise]);
  const alice = bytes(), bob = bytes();
  const from = await getPublicViewingKey(alice), to = await getPublicViewingKey(bob);
  const shield = new ShieldNoteERC20(123n, hex(bytes(16)), 5n, '0x5fbdb2315678afecb367f032d93f642f64180aa3');
  const rows: object[] = [{ commitmentType: 'ShieldCommitment', ...(await shield.serialize(bytes(), to)).ciphertext }];
  for (const legacy of [false, true]) {
    const keys = getNoteBlindingKeys(from, to, hex(bytes(16)), hex(bytes(15)));
    const [sender, receiver] = legacy
      ? getNoteBlindingKeysLegacy(from, to, hex(bytes(16)), hex(bytes(15)))
      : [keys.blindedSenderViewingKey, keys.blindedReceiverViewingKey];
    const shared = await (legacy ? getSharedSymmetricKeyLegacy : getSharedSymmetricKey)(alice, receiver!);
    const data = Array.from({ length: 4 }, () => hex(bytes()));
    const sealed = AES.encryptGCM(data, shared!);
    const ciphertext = { iv: prefixed(sealed.iv), tag: prefixed(sealed.tag), data: sealed.data.slice(0, 3).map(prefixed) };
    rows.push(legacy ? {
      commitmentType: 'LegacyEncryptedCommitment',
      legacyCiphertext: { ciphertext, ephemeralKeys: [sender!, receiver!].map(b => prefixed(hex(b))), memo: ['0x', '0x', prefixed(sealed.data[3]!)] },
    } : {
      commitmentType: 'TransactCommitment',
      ciphertext: {
        ciphertext, blindedSenderViewingKey: prefixed(hex(sender!)), blindedReceiverViewingKey: prefixed(hex(receiver!)),
        memo: prefixed(sealed.data[3]!),
      },
    });
  }
  rows.push({
    commitmentType: 'LegacyGeneratedCommitment',
    encryptedRandom: ciphertextToEncryptedRandomData(AES.encryptGCM([hex(bytes(16))], bob)),
  });
  // One whose sealed byte starts with zeros, which the snapshot drops.
  let zero: [string, string];
  do zero = ciphertextToEncryptedRandomData(AES.encryptGCM([hex(bytes(16))], bob)) as [string, string]; while (!zero[1].startsWith('0x00'));
  rows.push({ commitmentType: 'LegacyGeneratedCommitment', encryptedRandom: [zero[0], '0x' + zero[1].slice(4)] });
  rows.push(...await atPoints([...ODD_POINTS, ...chainPoints], bob));
  const spent = spends(alice, bob);
  // A note that the copy counts past the end of tree 1: it is the first of tree 2, and its spend is there.
  const past = { key: bytes(), tx: prefixed(hex(bytes())) };
  spent.nullifiers.push(nullifierRow(nullifierOf(past.key, 0), 2, past.tx));
  const last = { commitmentType: 'LegacyGeneratedCommitment', encryptedRandom: ciphertextToEncryptedRandomData(AES.encryptGCM([hex(bytes(16))], past.key)), treePosition: 65536, treeNumber: 1, blockTimestamp: '1' };
  return { alice, bob, past, ...spent, transactions: transactions(), rows: [...rows.map((row, treePosition) => ({ ...row, treePosition, treeNumber: 0, blockTimestamp: '1' })), last] };
}
