import { useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { IconName, WalletPalette } from '@ender/design';
import { useStore } from '@ender/react';

import { useBrowserBack } from './back';
import { useForgetKeepPublic } from './keep-public';
import { NavContext } from './nav';
import type { Nav, Route, Target, View } from './nav';
import { Accounts } from './screens/Accounts';
import type { AccountSheet } from './screens/Accounts';
import { ActivitySheet } from './screens/ActivitySheet';
import { LockButton, LockSheet } from './screens/LockSheet';
import { Home } from './screens/Home';
import type { HomeTab } from './screens/Home';
import { Move } from './screens/Move';
import { Onboarding } from './screens/Onboarding';
import { Security } from './screens/Security';
import { NO_NAME, Settings, Sites } from './screens/Settings';
import { AddNetwork, Networks } from './screens/Networks';
import { AddToken, Tokens } from './screens/Tokens';
import { AddNft, NftSheet, SendNft } from './screens/Nfts';
import { NotificationsButton, NotificationsSheet } from './screens/Notifications';
import { SiteRequestBody, SiteRequestHead, requestTitle, useQuestion } from './screens/SiteRequest';
import { artOnHome } from './screens/Moon';
import type { Art } from './screens/Moon';
import { AddFunds, Receive } from './screens/Receive';
import { Search } from './screens/Search';
import { Send } from './screens/Send';
import { Sidebar } from './screens/Sidebar';
import { Swap } from './screens/Swap';
import { GroupSheet } from './screens/GroupSheet';
import { TokenSheet } from './screens/TokenSheet';
import { Transfer } from './screens/Transfer';
import { Unlock } from './screens/Unlock';
import { usePagePalette } from './theme';
import { Amount, Button, HiddenProvider, Icon, Notice, Sheet, Sigil, ToastProvider, useSlide, wide } from './ui';
import { useWallet } from './wallet';
import { worthText } from './wallet/holdings';

/** `onArt`: the picture of the screen came to its place, or back to home. */
const screenOf = ({ route, art }: Layer, onArt: () => void) => {
  switch (route.name) {
    case 'receive':
      return <Receive address={route.address} art={art} onArt={onArt} />;
    case 'add-funds':
      return <AddFunds />;
    case 'send':
      return <Send token={route.token} to={route.to} from={route.from} again={route.again} />;
    case 'transfer':
      return <Transfer />;
    case 'move':
      return <Move to={route.to} only={route.only} token={route.token} address={route.address} again={route.again} />;
    case 'swap':
      return <Swap from={route.from} again={route.again} />;
    case 'networks':
      return <Networks />;
    case 'add-network':
      return <AddNetwork preset={route.preset} edit={route.edit} />;
    case 'tokens':
      return <Tokens />;
    case 'add-token':
      return <AddToken network={route.network} />;
    case 'add-nft':
      return <AddNft network={route.network} />;
    case 'send-nft':
      return <SendNft nft={route.nft} again={route.again} />;
    case 'sites':
      return <Sites />;
    case 'security':
      return <Security phrase={route.phrase} />;
  }
};

/** The views that the dock goes between, in the dock's order. */
const VIEWS = [
  { name: 'home', label: 'Home', icon: 'home' },
  { name: 'accounts', label: 'Accounts', icon: 'accounts' },
  { name: 'settings', label: 'Settings', icon: 'settings' },
] as const satisfies readonly { name: View; label: string; icon: IconName }[];
const place = (view: View): number => VIEWS.findIndex((v) => v.name === view);

/** One screen on the stack. The number is its React key: a screen that is opened again is a new one. `art`: home's picture became this screen. */
type Layer = { id: number; route: Route; art?: Art };
let layers = 0;
const layer = (route: Route): Layer => ({ id: layers++, route });

/** Where the choice to hide the balances stays: it is the same when the panel opens again. */
const HIDDEN_KEY = 'ender.hidden';

/** How far home scrolls until its total is behind the bar. */
const PAST = 64;

/** Home's total, in the bar in place of the wallet's name. A reader has it on the page already. */
const BarTotal = () => {
  const { holdings, tokens } = useStore(useWallet().portfolio);
  return (
    <span className="bar-total" aria-hidden="true">
      <Amount>{worthText(holdings, tokens) ?? '—'}</Amount>
    </span>
  );
};

/**
 * The open wallet: the three views of the dock, and a stack of screens above them. A lock unmounts
 * it, so each unlock starts at home.
 *
 * The views and the screens below the top one stay alive, and hidden. "Back" shows the one below as
 * the user left it: its filter, its typed text, its scroll position. A screen that a button opens
 * is new.
 */
const Wallet = ({ privateAddress, palette, first }: { privateAddress: string; palette?: WalletPalette; first?: Route }) => {
  const wallet = useWallet();
  const [stack, setStack] = useState<Layer[]>(() => (first ? [layer(first)] : []));
  const [view, setView] = useState<View>('home');
  // Each transition belongs to the destination. The old screen becomes inert immediately.
  const [motion, setMotion] = useState<'unlock' | 'push' | 'back' | 'left' | 'right' | 'art'>('unlock');
  const [hidden, setHidden] = useState(() => localStorage.getItem(HIDDEN_KEY) === '1');
  const [search, setSearch] = useState(false);
  // The content is below the bar: the bar gets a ground.
  const [scrolled, setScrolled] = useState(false);
  // Home's total is behind the bar: the bar shows it.
  const [past, setPast] = useState(false);
  const scroller = useRef<HTMLElement>(null);
  // What the views show, and the search can change: home's list and its network (none: all of them),
  // the token whose sheet is open and the group below it, and the sheet of the accounts.
  const [tab, setTab] = useState<HomeTab>('tokens');
  const [network, setNetwork] = useState('');
  const [token, setToken] = useState<string | null>(null);
  const [group, setGroup] = useState<string | null>(null);
  const [sheet, setSheet] = useState<AccountSheet>(null);
  // The activity whose details are open, and the NFT whose sheet is open.
  const [activity, setActivity] = useState<string | null>(null);
  const [nft, setNft] = useState<string | null>(null);
  // The sheet of the notifications.
  const [notes, setNotes] = useState(false);
  const seen = useRef(new Set<string>());
  // The question before a lock that interrupts a transaction.
  const [locking, setLocking] = useState(false);
  // `nav` does not change, and `open` reads the present view: the newest `open` is here.
  const opener = useRef<(to: Target) => void>(() => {});

  const show = (to: View): void => {
    if (to === view) return;
    setMotion(place(to) > place(view) ? 'right' : 'left');
    setView(to);
    scroller.current?.scrollTo(0, 0);
  };
  // The pointer can carry the lens of the dock to a view.
  const dock = useSlide<HTMLDivElement>(VIEWS.length, place(view), (to) => show(VIEWS[to]!.name));
  const top = stack.at(-1);
  // `nav` does not change, and it reads the present screen and address here.
  const now = useRef({ top, privateAddress });
  now.current = { top, privateAddress };
  /** Receive opens out of home's picture, when that is in view. There is no picture for an address that is still to come. */
  const above = (route: Route): Layer => {
    const from = route.name === 'receive' && (route.address || now.current.privateAddress) ? artOnHome() : null;
    setMotion(from ? 'art' : 'push');
    return { ...layer(route), ...(from && { art: { from, goes: 'in' } }) };
  };
  /** The picture arrived: the screen stays, or it is home's again. */
  const arrived = (id: number): void => setStack((s) => s.flatMap((l) => (l.id !== id || !l.art ? l : l.art.goes === 'out' ? [] : { ...l, art: { ...l.art, goes: 'still' } })));
  const nav = useMemo<Nav>(
    () => ({
      go: (route) => {
        const next = above(route);
        // The sheet of a token closes itself. The group that it came from can still be open below it.
        setGroup(null);
        setStack((s) => [...s, next]);
      },
      back: () => {
        const { top } = now.current;
        if (top?.art && top.art.goes !== 'out') {
          // The picture goes back to its place on home first, and then the screen closes.
          setMotion('art');
          setStack((s) => s.map((l) => (l.id === top.id && l.art ? { ...l, art: { ...l.art, goes: 'out' } } : l)));
          return;
        }
        setMotion('back');
        setStack((s) => s.slice(0, -1));
      },
      home: (then) => {
        const next = then && above(then);
        if (!next) setMotion('back');
        setGroup(null);
        setView('home');
        setStack(next ? [next] : []);
      },
      open: (to) => opener.current(to),
    }),
    [],
  );
  const hide = (): void => {
    localStorage.setItem(HIDDEN_KEY, hidden ? '0' : '1');
    setHidden(!hidden);
  };

  const lock = (): void => (wallet.locker.getState().running ? setLocking(true) : wallet.vault.lock());

  /** Opens a target: a screen, a view, or a sheet over what shows now. */
  opener.current = (to) => {
    if ('screen' in to) nav.go(to.screen);
    else if ('view' in to) show(to.view);
    else if ('token' in to) setToken(to.token);
    else if ('group' in to) setGroup(to.group);
    else if ('activity' in to) setActivity(to.activity);
    else if ('nft' in to) setNft(to.nft);
    else if ('account' in to) {
      show('accounts');
      setSheet({ kind: 'account', owner: to.account });
    } else if ('network' in to) {
      show('home');
      setTab('tokens');
      setNetwork(to.network);
    } else if ('url' in to) {
      // The site does not learn where the user came from, and gets no handle on this page.
      window.open(to.url, '_blank', 'noopener,noreferrer');
    } else lock();
  };
  // While its picture goes back, a screen is closed for the user, and home is there again.
  const closes = top?.art?.goes === 'out';
  const depth = closes ? stack.length - 1 : stack.length;
  const based = depth === 0;
  // Home shows below a screen while the picture is on its way.
  const under = !!top?.art && top.art.goes !== 'still';
  /** The web build's sidebar: a view with no screen above it, and home's list. */
  const toView = (to: View, list?: HomeTab): void => {
    setSearch(false);
    if (!based) setMotion('back');
    setStack([]);
    show(to);
    if (list) setTab(list);
  };

  const name = useStore(wallet.walletName).name;
  // A site's request comes over the screen, whatever it is, and the screen keeps its state below.
  // On a wide screen the search opens from a screen too: home comes under it.
  const openSearch = (open: boolean): void => {
    if (open && wide()) setStack([]);
    setSearch(open);
  };
  // The search is over the view, a screen is over both, and home is the first view.
  useBrowserBack(depth + (search ? 1 : 0) + (view === 'home' ? 0 : 1), () => (search ? setSearch(false) : depth ? nav.back() : show('home')));
  const question = useQuestion();
  const { request } = question;
  /** To close the sheet is to say no. A transaction that the user approved goes on, and a refusal of the network was read. */
  const leaveRequest = (): void => (question.error !== null ? question.dismiss() : question.sending ? question.leave() : question.answer(false));
  return (
    <NavContext.Provider value={nav}>
      <HiddenProvider value={hidden}>
        {__WEB__ && (
          <Sidebar
            palette={palette}
            view={view}
            tab={tab}
            screen={stack[depth - 1]?.route}
            onView={toView}
            onSearch={() => openSearch(true)}
            hidden={hidden}
            onHide={hide}
            inert={search}
          />
        )}
        {/* The top screen is first in the document, so a search of the page finds it before a hidden one. */}
        {stack
          .map((l, at) => (
            <div key={l.id} className={`layer${l === top && under ? ' over' : ''}`} hidden={at < stack.length - 1} inert={l === top && closes} data-motion={motion}>
              {screenOf(l, () => arrived(l.id))}
            </div>
          ))
          .reverse()}
        <div className={`layer base${scrolled ? ' scrolled' : ''}${past ? ' past' : ''}${search ? ' search-open' : ''}${hidden ? ' is-hidden' : ''}${under ? ' under' : ''}`} hidden={!based && !under} inert={under} data-closes={closes || undefined} data-motion={motion} data-view={view}>
          <main ref={scroller} className="scroll" onScroll={(e) => {
            setScrolled(e.currentTarget.scrollTop > 6);
            setPast(e.currentTarget.scrollTop > PAST);
          }} inert={search}>
            <header className="bar bar-top">
              <span className="wname">
                <Sigil seed={privateAddress} palette={palette} size={30} />
                <span>{name ?? NO_NAME}</span>
              </span>
              {view === 'home' && <BarTotal />}
              <span className="grow" />
              <NotificationsButton seen={seen} open={notes} onOpen={() => setNotes(true)} />
              <LockButton onLock={lock} />
            </header>
            {VIEWS.map((v) => (
              <section key={v.name} className="view" data-screen={v.name} aria-label={v.label} hidden={v.name !== view}>
                {v.name === 'home' ? (
                  <Home palette={palette} hidden={hidden} onHide={hide} tab={tab} onTab={setTab} network={network} onNetwork={setNetwork} />
                ) : v.name === 'accounts' ? (
                  <Accounts open={sheet} onOpen={setSheet} />
                ) : (
                  <Settings />
                )}
              </section>
            ))}
          </main>
          <div className="scrim" />
          <nav className="dock" aria-label="Wallet">
            <div ref={dock} className="capsule" style={{ '--i': place(view) } as CSSProperties} inert={search}>
              <i className="lens" />
              {VIEWS.map((v) => (
                <button key={v.name} type="button" aria-label={v.label} title={v.label} aria-current={v.name === view ? 'page' : undefined} onClick={() => show(v.name)}>
                  <Icon name={v.icon} size={20} />
                  {view === v.name && <span>{v.label}</span>}
                </button>
              ))}
            </div>
          </nav>
          {/* On a wide screen the search opens from a screen too, as the sidebar's search does: home under it. */}
          <Search open={search} ready={based || wide()} onOpen={openSearch} />
        </div>
        <GroupSheet id={group} onClose={() => setGroup(null)} />
        <TokenSheet asset={token} onClose={() => setToken(null)} />
        <ActivitySheet id={activity} onClose={() => setActivity(null)} />
        <NftSheet entry={nft} onClose={() => setNft(null)} />
        <LockSheet open={locking} onClose={() => setLocking(false)} />
        <NotificationsSheet open={notes} onClose={() => setNotes(false)} />
        {/* To close the sheet is to say no: a request does not stay open behind the wallet. */}
        {/* A transaction that the user approved stays until the network's answer, or until the user closes it: it goes on, and the lock button is free. */}
        <Sheet title={request ? requestTitle(request) : ''} head={request && <SiteRequestHead request={request} onClose={leaveRequest} />} open={!!request} onClose={leaveRequest}>
          {request && <SiteRequestBody key={request.id} question={{ ...question, request }} />}
        </Sheet>
      </HiddenProvider>
    </NavContext.Provider>
  );
};

/** The vault decides the screen: no wallet, a locked wallet, the wallet while its data opens, or the wallet. */
export const App = () => {
  const wallet = useWallet();
  const { status } = useStore(wallet.vault);
  const { privateAddress } = useStore(wallet.accounts);
  const palette = usePagePalette(status === 'unlocked' ? privateAddress : '', status === 'none');
  const data = useStore(wallet.session);
  useForgetKeepPublic(status === 'none');
  // The setup flow goes on after this page made the vault: it still offers the passkey.
  const [offer, setOffer] = useState(false);
  // The screen that the setup ends with, for the first show of the wallet only.
  const [first, setFirst] = useState<Route>();
  const [session, setSession] = useState(0);
  const [seen, setSeen] = useState(status);
  // The lock page opened this wallet: it stays until home can show.
  const [unlocked, setUnlocked] = useState(false);
  if (seen !== status) {
    setSeen(status);
    setUnlocked(seen === 'locked' && status === 'unlocked');
    // Another page can lock or delete the wallet. The offer belongs to an open wallet, and a wallet
    // that is gone starts the setup again from its first page.
    if (status !== 'unlocked') {
      setOffer(false);
      setFirst(undefined);
    }
    if (status === 'none') setSession(session + 1);
  }
  const setup = status === 'none' || (offer && status === 'unlocked');

  // The core is not there yet, or the wallet's data opens after an unlock: home shows after that.
  const opening = status === 'loading' || (status === 'unlocked' && data.status !== 'open');

  return (
    <ToastProvider>
      <div className="app">
        {setup ? (
          <Onboarding
            key={session}
            onOffer={(active, then) => {
              setFirst(then);
              setOffer(active);
            }}
          />
        ) : status === 'locked' || (unlocked && opening && data.status !== 'error') ? (
          <Unlock palette={palette} opening={unlocked} />
        ) : opening ? (
          <main className="page" style={{ justifyContent: 'center', alignItems: 'center', textAlign: 'center' }} data-screen="opening">
            <img src="art/endy.svg" alt="Ender" width="92" height="92" />
            {data.status === 'error' && (
              <div className="page-actions">
                <Notice tone="negative" title="The wallet could not open">{data.error}</Notice>
                <Button size="lg" variant="secondary" block onClick={() => wallet.vault.lock()}>
                  Lock the wallet
                </Button>
              </div>
            )}
          </main>
        ) : (
          <Wallet privateAddress={privateAddress} palette={palette} first={first} />
        )}
      </div>
    </ToastProvider>
  );
};
