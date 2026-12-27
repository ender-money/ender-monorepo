/** The engine host in a page, for `./lite-spend.ts`: the same host and stores as the extension's engine frame. */
import { decode, encode, type EngineCommand } from '@ender/sdk/protocol';
import { createWebSqlite } from '@ender/web-sqlite';
import { walletForID } from '@railgun-community/wallet';
import { NETWORK_CONFIG, TXIDVersion, type NetworkName } from '@railgun-community/shared-models';

import { createEngineHost, describeError } from '../src/host';

const file = (name: string) => new URL(name, location.href).href;
const host = createEngineHost(
  (event) => {
    if (event.event === 'balances') console.debug('Balances');
    if (event.event === 'log') console[event.level === 'error' ? 'warn' : 'debug'](`${event.level === 'error' ? 'engine: ' : ''}${event.message.slice(0, 600)}`);
  },
  { ...createWebSqlite(new Worker(file('sql-worker.js'), { type: 'module' }), file('mc-wa-sqlite.wasm'), 'lite'), cpuWorker: () => new Worker(file('cpu-worker.js')) },
);

Object.assign(window, {
  engine: async (command: string) => encode((await host.handle(decode<EngineCommand>(command)).catch((e: unknown) => { throw new Error(describeError(e)); })) ?? null),
  /** What RAILGUN has of the wallet's notes. */
  notes: async (network: NetworkName, walletId: string) => {
    const txos = await walletForID(walletId).TXOs(TXIDVersion.V2_PoseidonMerkle, NETWORK_CONFIG[network].chain);
    return txos
      .map((t) => ({ at: `${t.tree}/${t.position}`, txid: t.txid, spent: t.spendtxid, value: String(t.note.value), token: t.note.tokenHash, nullifier: t.nullifier, blinded: t.blindedCommitment, block: t.blockNumber, time: t.timestamp, type: t.commitmentType }))
      .sort((a, b) => (a.at < b.at ? -1 : 1));
  },
  /** What a proof of innocence takes from the TXID tree, for each transaction that made or spent one of the wallet's notes. */
  proofs: async (network: NetworkName, walletId: string) => {
    const { chain } = NETWORK_CONFIG[network];
    const wallet = walletForID(walletId);
    const tree = wallet.getRailgunTXIDMerkletreeForChain(TXIDVersion.V2_PoseidonMerkle, chain);
    const [notes, sent] = [await wallet.TXOs(TXIDVersion.V2_PoseidonMerkle, chain), await wallet.getSentCommitments(TXIDVersion.V2_PoseidonMerkle, chain, undefined)];
    const ids = [...notes.map((n) => n.transactCreationRailgunTxid), ...sent.map((n) => n.railgunTxid)].filter((id) => typeof id === 'string'); // A shield has null or none.
    return Promise.all([...new Set(ids)].sort().map(async (id) => ({ id, data: await tree.getRailgunTxidCurrentMerkletreeData(id).catch((e: unknown) => describeError(e)) })));
  },
  storage: async () => (await navigator.storage.estimate()).usage ?? 0,
});
