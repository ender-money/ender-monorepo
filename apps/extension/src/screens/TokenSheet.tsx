/** One token, in a sheet over home: what each wallet has of it on each network, its activity, and what to do with it. */
import { useEffect, useState } from 'react';
import { sumAmounts } from '@ender/design';
import { useStore } from '@ender/react';
import { etaText } from '@ender/sdk';

import { useNav } from '../nav';
import type { Route } from '../nav';
import { Button, Icon, Sheet, SheetTop, Signed, TokenMark, Usd, Veiled, useFail } from '../ui';
import { groupOf } from '../registry';
import { PRIVATE, hasPrivate, useWallet } from '../wallet';
import { publicAddresses } from '../wallet/addresses';
import { amountOf, assetKey, byOwner, holdingsOf, tokenAt, worthOf } from '../wallet/holdings';
import type { Where } from '../wallet/holdings';
import { AssetBody } from './AssetBody';
import { BlockedHelp, Part, TokenNote } from './parts';
import { WalletBranch } from './WalletBranch';

/**
 * `asset`: the `assetKey` of the token to show, on every network. Null closes the sheet. A token with
 * no price shows its amounts only.
 */
export const TokenSheet = ({ asset, onClose }: { asset: string | null; onClose: () => void }) => {
  const wallet = useWallet();
  const nav = useNav();
  const { tokens, holdings, pending, blocked } = useStore(wallet.portfolio);
  const { networks } = useStore(wallet.networks);
  const { accounts } = useStore(wallet.accounts);
  const { sites } = useStore(wallet.sites);
  const fail = useFail();
  // The removal asks first: the question replaces the actions.
  const [removing, setRemoving] = useState<'ask' | 'busy' | null>(null);
  useEffect(() => setRemoving(null), [asset]);
  const token = tokens.find((t) => assetKey(t) === asset);
  if (!token || !asset) return <Sheet title="" open={false} onClose={onClose} children={null} />;

  const count = (where: Where = {}): string => amountOf(holdings, tokens, { ...where, asset });
  const worth = (where: Where = {}): number => worthOf(holdings, tokens, { ...where, asset });
  const priced = token.price !== null;
  // The balance can go while the sheet is open. A form would then start with another token.
  const empty = count() === '0';
  const privately = count({ side: 'private' });
  // Private funds that RAILGUN still holds: apart from what the user can spend, with when they can clear.
  const held = pending.filter((p) => assetKey(tokenAt(tokens, p.network, p.token)) === asset);
  const heldEta = held.reduce<number | null>((t, p) => (p.readyAt === null ? t : Math.max(t ?? 0, p.readyAt)), null);
  // Private funds that proof of innocence refused: apart too, and they never clear.
  const refused = blocked.filter((b) => assetKey(tokenAt(tokens, b.network, b.token)) === asset);
  const addresses = publicAddresses(accounts, sites);
  const wallets = byOwner(holdingsOf(holdings, tokens, { asset }), networks, addresses.map((a) => a.address));
  // The funds that wait and the refused ones are private too, also when nothing there can be spent.
  if ((held.length > 0 || refused.length > 0) && wallets[0]?.owner !== PRIVATE) wallets.unshift({ owner: PRIVATE, holdings: [] });
  // The group's first words are of the asset itself: WETH is not "the currency of Ethereum".
  const group = groupOf(token);
  const itself = token.listed?.kind === 'native' || token.listed?.kind === 'issued';
  const about = token.listed?.description ?? (itself ? group?.description : group?.about);
  /** The sheet goes away before the screen comes. */
  const go = (route: Route): void => {
    onClose();
    nav.go(route);
  };
  // A user's network has no private balance and no swap: only the token's parts on a built-in network can go there.
  const onPrivateNetwork = (where: Where): boolean => networks.some((n) => hasPrivate(networks, n.key) && count({ ...where, network: n.key }) !== '0');
  const swappable = token.builtIn || hasPrivate(networks, token.network);
  // Only a token that is not built in can leave the list. A private balance that holds it brings it back at the next unlock: the sheet does not offer that.
  const removable = !token.builtIn && token.address !== null;
  const heldPrivately = privately !== '0' || held.length > 0 || refused.length > 0;
  const remove = (): void => {
    if (!token.address) return;
    setRemoving('busy');
    wallet.portfolio.removeToken(token.network, token.address).then(
      () => {
        setRemoving(null);
        onClose();
      },
      (e: unknown) => {
        setRemoving('ask');
        fail(e);
      },
    );
  };

  return (
    <Sheet
      title={token.name}
      open
      onClose={onClose}
      head={
        <SheetTop
          leading={<TokenMark token={token} size={44} />}
          title={token.name}
          meta={
            <>
              {/* The headline: exact, as the large amount of a review. A list rounds it; this sheet does not. */}
              <Veiled unit={token.symbol}>
                <Signed value={count()} />
              </Veiled>
              {token.price !== null && (
                <>
                  {' · '}
                  <span className="each">
                    <Usd value={token.price} /> each
                  </span>
                </>
              )}
              {!token.builtIn && !token.listed && (
                <>
                  {' · '}
                  <TokenNote token={token} />
                </>
              )}
            </>
          }
          value={
            priced ? (
              <Veiled>
                <Usd value={worth()} round="down" />
              </Veiled>
            ) : undefined
          }
          onClose={onClose}
        />
      }
    >
      <div data-sheet="token">
        <AssetBody key={asset} about={about} of={(t) => assetKey(t) === asset} onClose={onClose}>
          {wallets.length === 0 && <p className="list-note">No balance yet.</p>}
          {wallets.map(({ owner, holdings: has }) => (
            <WalletBranch key={owner} owner={owner} entry={addresses.find((a) => a.address === owner)} holdings={has} token={token} startOpen={wallets.length === 1}>
              {owner === PRIVATE && held.length > 0 && (
                <div className="kvrow" data-pending>
                  <span className="k">
                    <Icon name="shield" size={15} />
                    Not spendable yet
                  </span>
                  <span className="q">
                    <Veiled unit={token.symbol}>
                      <Part count={sumAmounts(held.map((p) => p.amount))} />
                    </Veiled>
                  </span>
                  <span className="usd">{etaText(heldEta, Date.now()) ?? 'Waits for proof of innocence'}</span>
                </div>
              )}
              {owner === PRIVATE && refused.length > 0 && (
                <div className="kvrow" data-blocked>
                  <span className="k">
                    <Icon name="shield" size={15} />
                    Blocked
                  </span>
                  <span className="q">
                    <Veiled unit={token.symbol}>
                      <Part count={sumAmounts(refused.map((b) => b.amount))} />
                    </Veiled>
                  </span>
                  <span className="usd">
                    <BlockedHelp label="Why?" />
                  </span>
                </div>
              )}
            </WalletBranch>
          ))}
        </AssetBody>
      </div>
      {removing ? (
        <div className="part stack" data-part="remove">
          <p className="caption">The funds stay on the chain. To see them again, add the token by its contract.</p>
          <div className="sheet-acts">
            <Button variant="secondary" disabled={removing === 'busy'} onClick={() => setRemoving(null)}>
              Keep it
            </Button>
            <Button variant="danger" busy={removing === 'busy'} onClick={remove}>
              Remove it
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="sheet-acts">
            <Button variant="secondary" icon="send" disabled={empty} onClick={() => go({ name: 'send', token: asset })}>
              Send
            </Button>
            {swappable && (
              <Button variant="secondary" icon="swap" disabled={empty} onClick={() => go({ name: 'swap', from: asset })}>
                Swap
              </Button>
            )}
            {onPrivateNetwork({ side: 'public' }) && (
              <Button icon="shield" onClick={() => go({ name: 'move', to: 'private', token: asset })}>
                Make private
              </Button>
            )}
          </div>
          {removable && (
            <div className="part" data-part="remove">
              {heldPrivately ? (
                <p className="caption">Your private balance holds this token, so it stays in the list.</p>
              ) : (
                <button type="button" className="link" onClick={() => setRemoving('ask')}>
                  Remove it from the list
                </button>
              )}
            </div>
          )}
        </>
      )}
    </Sheet>
  );
};
