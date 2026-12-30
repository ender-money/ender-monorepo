/**
 * A group of the registry, in a sheet over home: how much of the asset the wallet has in all its
 * versions, each version, and the activity of them all. A payment always names one token: an action
 * starts with the version that the wallet has the most of, and its form can change it.
 */
import { useStore } from '@ender/react';

import { useNav } from '../nav';
import type { Route } from '../nav';
import { Button, Num, Row, Sheet, TokenMark, Veiled } from '../ui';
import { aboutOf, groupAt, groupOf } from '../registry';
import { PRIVATE, hasPrivate, useWallet } from '../wallet';
import { amountOf, assetsIn, holdingsOf, mostOf, notCounted, tokenAt, unpriced, worthText } from '../wallet/holdings';
import { AssetBody, AssetHead } from './AssetBody';
import { HoldingKind } from './parts';

/** `id`: the group to show. Null closes the sheet. */
export const GroupSheet = ({ id, onClose }: { id: string | null; onClose: () => void }) => {
  const wallet = useWallet();
  const nav = useNav();
  const { tokens, holdings } = useStore(wallet.portfolio);
  const { networks } = useStore(wallet.networks);
  const group = id === null ? undefined : groupAt(id);
  if (!group) return <Sheet title="" open={false} onClose={onClose} children={null} />;

  const where = { group: group.id };
  const worth = worthText(holdings, tokens, where);
  const missing = notCounted(unpriced(holdings, tokens, where));
  const held = holdingsOf(holdings, tokens, where);
  const versions = assetsIn(holdings, tokens, where);
  const most = mostOf(held, tokens);
  // As in the sheet of a token: no swap and no private balance on a network that the user added.
  const swaps = mostOf(held.filter((h) => tokenAt(tokens, h.network, h.token).builtIn || hasPrivate(networks, h.network)), tokens);
  const shields = mostOf(held.filter((h) => h.owner !== PRIVATE && hasPrivate(networks, h.network)), tokens);
  /** The sheet goes away before the screen comes. */
  const go = (route: Route): void => {
    onClose();
    nav.go(route);
  };
  return (
    <Sheet
      title={group.name}
      open
      onClose={onClose}
      head={
        <AssetHead
          mark={<TokenMark token={{ symbol: group.symbol, listed: group }} size={44} />}
          name={group.name}
          value={worth}
          amount={amountOf(holdings, tokens, where)}
          symbol={group.symbol}
          onClose={onClose}
        />
      }
    >
      <div data-sheet="group">
        <AssetBody key={group.id} about={group.description} note={worth !== null ? missing : null} of={(t) => groupOf(t)?.id === group.id} onClose={onClose}>
          <section className="versions" aria-label="Its versions">
            {versions.map(({ key, token }) => {
              const on = new Set(holdingsOf(holdings, tokens, { asset: key }).map((h) => h.network));
              const value = worthText(holdings, tokens, { asset: key });
              return (
                <Row
                  key={key}
                  leading={<TokenMark token={token} />}
                  title={token.name}
                  meta={
                    <>
                      <Veiled unit={token.symbol}>
                        <Num value={amountOf(holdings, tokens, { asset: key })} round="down" mark={false} />
                      </Veiled>
                      <br />
                      {networks.filter((n) => on.has(n.key)).map((n) => n.shortName).join(', ')}
                    </>
                  }
                  trailing={value !== null && <Veiled>{value}</Veiled>}
                  trailingMeta={<HoldingKind holdings={holdings} tokens={tokens} where={{ asset: key }} />}
                  onClick={() => nav.open({ token: key })}
                />
              );
            })}
          </section>
          {/* The first sentence, where the sheet of a version here has them all (WETH). In Bitcoin no version has them: they are all here. */}
          <p className="caption asset-note">{versions.some(({ token }) => aboutOf(token) === group.about) ? group.about.split(/(?<=\.) (?=[A-Z])/)[0] : group.about}</p>
        </AssetBody>
      </div>
      <div className="sheet-acts">
        <Button variant="secondary" icon="send" disabled={!most} onClick={() => go({ name: 'send', token: most })}>
          Send
        </Button>
        {swaps && (
          <Button variant="secondary" icon="swap" onClick={() => go({ name: 'swap', from: swaps })}>
            Swap
          </Button>
        )}
        {shields && (
          <Button icon="shield" onClick={() => go({ name: 'move', to: 'private', token: shields })}>
            Make private
          </Button>
        )}
      </div>
    </Sheet>
  );
};
