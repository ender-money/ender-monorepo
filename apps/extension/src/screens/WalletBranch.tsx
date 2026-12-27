/** One wallet that has a token, in the token's sheet: its amount and the icons of its networks. A click opens it, and the icons go down to be its branches, one for each network. */
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { short, sumAmounts } from '@ender/design';
import { useStore } from '@ender/react';

import { Icon, Num, Veiled } from '../ui';
import { NetworkIcon } from '../ui/NetworkIcon';
import { standing } from '../registry';
import { PRIVATE, useWallet } from '../wallet';
import type { Holding, TokenInfo } from '../wallet';
import type { PublicAddress } from '../wallet/addresses';
import { tokenAt, worthText } from '../wallet/holdings';
import { SourcePicture } from './form';
import { AddressMark, OldMark } from './parts';

/** How many icons a closed wallet shows. The rest is a number. */
const ICONS = 4;

/** When the icon of the network at `i` lands, in ms: 160 for the first, then less and less more, and never over 260. */
const landing = (i: number): number => Math.round(260 - 100 * 0.78 ** i);

/** Keep an opening wallet in view: the sheet scrolls as the wallet grows, until its end is above the actions or its top is at the top. */
const follow = (el: HTMLElement): void => {
  const body = el.closest('.sheet-body');
  const tree = el.firstElementChild;
  if (!body || !tree) return;
  const acts = body.querySelector('.sheet-acts');
  const step = (): void => {
    const [box, view] = [el.getBoundingClientRect(), body.getBoundingClientRect()];
    const end = Math.min(view.bottom, acts?.getBoundingClientRect().top ?? view.bottom);
    const by = Math.min(box.bottom - end, box.top - view.top);
    if (by > 0) body.scrollTop += by;
    if (el.isConnected && el.hasAttribute('data-open') && tree.getAnimations().length > 0) requestAnimationFrame(step);
  };
  step();
};

/** An amount and its value in dollars, at the end of a line. As in each list: rounded down, with no mark, and the exact amount on hover. */
const Amounts = ({ holdings, token }: { holdings: Holding[]; token: TokenInfo }) => {
  const { tokens } = useStore(useWallet().portfolio);
  const value = worthText(holdings, tokens);
  const old = holdings.find((h) => h.old)?.old;
  return (
    <span className="row-end">
      <span className="q">
        <Veiled unit={token.symbol}>
          <Num value={sumAmounts(holdings.map((h) => h.amount))} round="down" mark={false} />
        </Veiled>
        {old && <OldMark reason={old} />}
      </span>
      {holdings.length > 0 && value !== null && (
        <span className="row-meta">
          <Veiled>{value}</Veiled>
        </span>
      )}
    </span>
  );
};

/**
 * `entry`: the public address of `owner`, when it is one of the wallet's. `holdings`: what `owner` has
 * of `token`, one for each network. `children`: lines that show also while the wallet is closed.
 */
export const WalletBranch = ({ owner, entry, holdings, token, startOpen, children }: { owner: string; entry?: PublicAddress; holdings: Holding[]; token: TokenInfo; startOpen: boolean; children?: ReactNode }) => {
  const wallet = useWallet();
  const { tokens } = useStore(wallet.portfolio);
  const { networks } = useStore(wallet.networks);
  const root = useRef<HTMLElement>(null);
  // `by`: who opened or closed it. The keyboard has no motion.
  const [{ open, by }, setOpen] = useState<{ open: boolean; by: 'start' | 'pointer' | 'keyboard' }>({ open: startOpen, by: 'start' });
  useEffect(() => {
    if (open && by !== 'start' && root.current) follow(root.current);
  }, [open, by]);

  const count = holdings.length;
  const shown = Math.min(count, ICONS);
  const more = count - shown;
  const inside = owner === PRIVATE;
  const lines = holdings.map((h, i) => ({
    key: `${h.network}:${h.token}`,
    holding: h,
    network: networks.find((n) => n.key === h.network) ?? { chainId: 0, name: h.network, shortName: h.network },
    listed: tokenAt(tokens, h.network, h.token).listed,
    style: { '--i': i, '--slot': Math.min(i, ICONS - 1), '--land': `${landing(i)}ms` } as CSSProperties,
  }));
  const head = (
    <>
      {entry ? <AddressMark entry={entry} size={40} /> : <SourcePicture owner={owner} size={40} />}
      <span className="row-main">
        <span className="row-title">{inside ? 'Private balance' : (entry?.label ?? 'Public address')}</span>
        <span className="wallet-sub">
          <span className={inside ? 'row-meta wallet-addr' : 'row-meta wallet-addr mono'}>{inside ? 'Railgun' : short(owner)}</span>
          {count > 0 && (
            <>
              <span className="wallet-shell" aria-hidden="true">
                {more > 0 && `+${more}`}
              </span>
              <span className="wallet-arrow">
                <span>
                  <Icon name="chevronDown" size={12} />
                </span>
              </span>
            </>
          )}
        </span>
      </span>
      <Amounts holdings={holdings} token={token} />
    </>
  );
  return (
    <section
      ref={root}
      className="wallet"
      data-wallet={inside ? 'private' : 'public'}
      data-open={open || undefined}
      data-instant={by === 'keyboard' || undefined}
      style={{ '--n': count, '--stack': `${shown * 12 + 4 + (more > 0 ? 18 : 0)}px`, '--open': `${landing(Math.max(count - 1, 0))}ms` } as CSSProperties}
    >
      <div className="wallet-tree">
        {count === 0 ? (
          <div className="row">{head}</div>
        ) : (
          // A click of the keyboard has no pointer, so its `detail` is 0.
          <button type="button" className="row row-btn" aria-expanded={open} onClick={(e) => setOpen({ open: !open, by: e.detail === 0 ? 'keyboard' : 'pointer' })}>
            {head}
          </button>
        )}
        <i className="wallet-trunk" />
        {lines.map(({ key, network, style }, i) => (
          <span key={key} aria-hidden="true">
            <i className="wallet-hook" style={style} />
            <span className="wallet-net" data-more={i >= ICONS || undefined} style={style}>
              <NetworkIcon network={network} size={24} />
            </span>
          </span>
        ))}
        <ul className="wallet-lines">
          {lines.map(({ key, holding, network, listed, style }) => (
            <li key={key} style={style}>
              <span className="row-main">
                <span className="row-title">{inside ? `${network.shortName} Railgun` : network.shortName}</span>
                {/* Who the token depends on there: USDC is Circle's on Ethereum, and Binance's on BNB Chain. */}
                {listed && <span className="row-meta">{standing(listed)}</span>}
              </span>
              <Amounts holdings={[holding]} token={token} />
            </li>
          ))}
        </ul>
      </div>
      {children}
    </section>
  );
};
