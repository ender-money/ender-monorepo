/**
 * The extension's components: React DOM and CSS (`ui.css`). The mobile app has its own set in React
 * Native, with the same names and props. What both draw comes from `@ender/design`.
 */
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import qrcode from 'qrcode-generator';
import type { ButtonHTMLAttributes, CSSProperties, HTMLAttributes, InputHTMLAttributes, PointerEvent as ReactPointerEvent, ReactNode, RefObject } from 'react';
import { avatarSvg, exactParts, icons, landscapeLayers, landscapeSvg, motion, rounded, usd, walletPalettes, addressPalette } from '@ender/design';
import type { ChainFacts, IconName, IconShape, Round, WalletPalette } from '@ender/design';
import { useSheetStep } from '../back';
import { paletteStyle } from '../theme';
import { iconUrl } from '../registry/icons';

const cx = (...names: (string | false | null | undefined)[]): string => names.filter(Boolean).join(' ');

const shape = (s: IconShape, key: number, props?: Record<string, unknown>): ReactNode =>
  s[0] === 'path' ? (
    <path key={key} d={s[1]} {...props} />
  ) : s[0] === 'circle' ? (
    <circle key={key} cx={s[1]} cy={s[2]} r={s[3]} {...props} />
  ) : (
    <rect key={key} x={s[1]} y={s[2]} width={s[3]} height={s[4]} rx={s[5]} {...props} />
  );

/** An interface icon. Decoration only: the control that holds it has the name. */
export const Icon = ({ name, size = 18 }: { name: IconName; size?: number }) => (
  <svg className="icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
    {icons[name].map((s, i) => shape(s, i))}
  </svg>
);

/** The web build on a wide screen: the sidebar in place of the dock, dialogs in place of sheets (`ui.css`, the same width). */
const desktop = __WEB__ && matchMedia('(min-width: 1024px)');
export const wide = (): boolean => desktop && desktop.matches;
const watchWidth = (refresh: () => void) => {
  if (!desktop) return () => {};
  desktop.addEventListener('change', refresh);
  return () => desktop.removeEventListener('change', refresh);
};
export const useWide = () => useSyncExternalStore(watchWidth, wide);

/** The system asks for less motion. Read at each use: the user can change it while the wallet is open. */
export const lessMotion = (): boolean => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** With less motion nothing moves, and a change still fades for this long, in milliseconds. `ui.css` has the same time. */
export const FADE = 150;

/**
 * A number that goes to `to` in `ms` milliseconds, from where it is: fast at the start, and slow to
 * its end. With no time, or with less motion, it is at `to` at once.
 */
export const useCount = (to: number, ms: number): number => {
  const [at, setAt] = useState(to);
  const now = useRef(to);
  useEffect(() => {
    const from = now.current;
    if (from === to) return;
    const set = (value: number): void => {
      now.current = value;
      setAt(value);
    };
    if (!ms || lessMotion()) return set(to);
    let frame = 0;
    const start = performance.now();
    const tick = (time: number): void => {
      const k = Math.min(1, (time - start) / ms);
      set(k === 1 ? to : from + (to - from) * (1 - 2 ** (-10 * k)));
      if (k < 1) frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
    // The time is that of the change that starts: a new time does not start the count again.
  }, [to]);
  return at;
};

/** A part of a list whose value (`of`) changed while it is in view: one trace of light crosses it, one time. */
export const Trace = ({ of, children, ...rest }: { of: string } & HTMLAttributes<HTMLDivElement>) => {
  const ref = useRef<HTMLDivElement>(null);
  const was = useRef(of);
  useEffect(() => {
    if (was.current === of) return;
    was.current = of;
    const el = ref.current;
    if (!el || lessMotion()) return;
    const light = `linear-gradient(100deg, transparent, color-mix(in srgb, ${getComputedStyle(el).getPropertyValue('--accent')} 20%, transparent), transparent)`;
    // The band is as wide as half of the row: these two places are before its start and after its end.
    const band = (x: string): Keyframe => ({ backgroundImage: light, backgroundRepeat: 'no-repeat', backgroundSize: '55% 100%', backgroundPosition: `${x} 0` });
    el.animate([band('-125%'), band('225%')], { duration: 750, easing: 'ease-out' });
  }, [of]);
  return (
    <div ref={ref} {...rest}>
      {children}
    </div>
  );
};

/** The light that a thumb takes as it lands: at its peak after 75 ms, and gone in 0.7 s. It stretches on its way. */
const land = (thumb: Element | null | undefined): void => {
  if (!thumb || lessMotion()) return;
  thumb.animate([{ scale: '1 1' }, { scale: '1.12 0.94', offset: 0.3 }, { scale: '1 1' }], { duration: motion.time.move + 150, easing: 'ease-out' });
  thumb.animate([{ opacity: 0 }, { opacity: 1, offset: 0.11 }, { opacity: 0 }], { duration: 700, delay: 160, pseudoElement: '::after' });
};

/**
 * The thumb of a row of choices follows the pointer. A press that moves carries the thumb, and it
 * lets go on the choice that it is over. A press that does not move stays a click. The element of
 * the ref has `--i`, the place of the thumb in choices, and the thumb is its `<i>`.
 */
export const useSlide = <E extends HTMLElement>(count: number, chosen: number, pick: (place: number) => unknown): RefObject<E | null> => {
  const box = useRef<E>(null);
  const live = useRef({ count, chosen, pick });
  live.current = { count, chosen, pick };
  const first = useRef(true);
  useEffect(() => {
    if (first.current) first.current = false;
    else land(box.current?.querySelector(':scope > i'));
  }, [chosen]);
  useEffect(() => {
    const el = box.current;
    const thumb = el?.querySelector<HTMLElement>(':scope > i');
    if (!el || !thumb) return;
    /** The place of the thumb, in choices, with its middle at `x`. */
    const at = (x: number): number => {
      // The dock's labelled selection is wider than an inactive icon. Map the centre
      // of the thumb over its actual travel, also for equal-width segmented controls.
      const travel = el.clientWidth - 2 * thumb.offsetLeft - thumb.offsetWidth;
      if (travel <= 0) return 0;
      const offset = x - el.getBoundingClientRect().left - el.clientLeft - thumb.offsetLeft - thumb.offsetWidth / 2;
      return Math.min(1, Math.max(0, offset / travel)) * (live.current.count - 1);
    };
    let start: number | null = null;
    /** The pointer of the press: a second finger or pen does not carry the thumb. */
    let pointer = -1;
    let last = { x: 0, time: 0 };
    const down = (e: PointerEvent): void => {
      // One press at a time: a second finger does not take over the thumb.
      if (e.button !== 0 || (start !== null && e.pointerId !== pointer)) return;
      start = e.clientX;
      pointer = e.pointerId;
    };
    // A press that leaves the control before it carries the thumb is over: its release can be elsewhere.
    const leave = (e: PointerEvent): void => {
      if (e.pointerId === pointer && !el.classList.contains('carried')) start = null;
    };
    const move = (e: PointerEvent): void => {
      if (start === null || e.pointerId !== pointer) return;
      // A press that left the control before it moved, and ended outside, sent no `pointerup` here: it is over.
      if (!(e.buttons & 1)) {
        start = null;
        return;
      }
      if (!el.classList.contains('carried')) {
        // A press that stays in its place is a click on a choice.
        if (Math.abs(e.clientX - start) < 6) return;
        el.classList.add('carried');
        // The click that comes after goes to this element, and not to a choice.
        el.setPointerCapture(e.pointerId);
      }
      const speed = Math.abs(e.clientX - last.x) / Math.max(1, e.timeStamp - last.time);
      last = { x: e.clientX, time: e.timeStamp };
      el.style.setProperty('--i', String(at(e.clientX)));
      // The thumb is longer while it goes fast.
      el.style.setProperty('--pull', String(1 + Math.min(0.16, speed * 0.1)));
    };
    const up = (e: PointerEvent): void => {
      if (e.pointerId !== pointer) return;
      start = null;
      if (!el.classList.contains('carried')) return;
      el.classList.remove('carried');
      el.style.removeProperty('--pull');
      const to = e.type === 'pointerup' ? Math.round(at(e.clientX)) : live.current.chosen;
      el.style.setProperty('--i', String(to));
      // A choice that fails leaves the controlled value as it was, and React does not set `--i` again: the thumb goes back here.
      if (to !== live.current.chosen) void Promise.resolve(live.current.pick(to)).catch(() => el.style.setProperty('--i', String(live.current.chosen)));
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointerleave', leave);
    el.addEventListener('pointercancel', up);
    return () => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointerleave', leave);
      el.removeEventListener('pointercancel', up);
    };
  }, []);
  return box;
};

/** The small, theme-independent version of this address's landscape. */
export const Sigil = ({ seed, size = 40, palette }: { seed: string; size?: number; palette?: WalletPalette }) => {
  const svg = useMemo(() => avatarSvg(seed, palette), [seed, palette]);
  return <span className="disc sigil" style={{ width: size, height: size }} aria-hidden="true" dangerouslySetInnerHTML={{ __html: svg }} />;
};

// A background SVG can have different media settings from its host document.
const watchMotion = (refresh: () => void) => {
  const query = matchMedia('(prefers-reduced-motion: reduce)');
  query.addEventListener('change', refresh);
  return () => query.removeEventListener('change', refresh);
};

/** Isolate the SVG gradients from other accounts on the page. CSS picks the theme. */
export const useLandscape = (address: string, layout: Parameters<typeof landscapeSvg>[2], palette?: WalletPalette): CSSProperties => {
  const still = useSyncExternalStore(watchMotion, lessMotion);
  return useMemo(() => {
    const image = (theme: 'light' | 'dark') => {
      const art = landscapeSvg(address, theme, layout, palette, still ? 'still' : 'cycle');
      return 'url("data:image/svg+xml,' + encodeURIComponent(art) + '")';
    };
    // The colour of the picture's ground, for a page that goes on below it.
    const [day, night] = walletPalettes[palette ?? addressPalette(address)];
    return { '--landscape-day': image('light'), '--landscape-night': image('dark'), '--ground-day': day[5], '--ground-night': night[5] } as CSSProperties;
  }, [address, layout, palette, still]);
};

/** The parts of an account's place, as styles: `landscapeLayers` says what each one is. `colours`: `--top` and `--ground` go on above and below the pictures. */
export const useLayers = (address: string, night: boolean, layout: 'home' | 'panorama', palette: WalletPalette) =>
  useMemo(() => {
    const { sky, hills, front, object, orb } = landscapeLayers(address, night ? 'dark' : 'light', layout, palette);
    const image = (art: string) => ({ backgroundImage: 'url("data:image/svg+xml,' + encodeURIComponent(art) + '")' });
    const colours = walletPalettes[palette][night ? 1 : 0];
    return { sky: image(sky), hills: image(hills), front: image(front), object: image(object), orb, colours: { '--top': colours[0], '--ground': colours[5] } as CSSProperties };
  }, [address, night, layout, palette]);

/** A part of a whole, as a ring: `part` in percent. The words beside it say the same. */
export const Ring = ({ part, size }: { part: number; size: number }) => (
  <svg className="ring-part" width={size} height={size} viewBox="0 0 20 20" aria-hidden="true">
    <circle cx="10" cy="10" r="7.6" />
    {part > 0 && <circle cx="10" cy="10" r="7.6" pathLength="100" strokeDasharray={`${part} 100`} transform="rotate(-90 10 10)" />}
  </svg>
);

/** A round holder for an icon, where a row has no sigil. */
export const Disc = ({ icon, size = 40 }: { icon: IconName; size?: number }) => (
  <span className="disc" style={{ width: size, height: size }}>
    <Icon name={icon} size={Math.round(size * 0.45)} />
  </span>
);

/** What `TokenMark` draws: a token, or a group of the registry. */
type Marked = { symbol: string; listed?: { icon: string; kind?: string } };
/**
 * A token's mark: its icon in Ender's registry, or its first letter for a token that is not there. A
 * token that is not listed can call itself "USDC": with the icon of the real one, the user could not
 * tell the two apart. The icons are in the page's code: a wallet must not tell any host which tokens
 * it shows. A wrapped currency has the icon of the currency, in a ring.
 */
export const TokenMark = ({ token: { symbol, listed }, size = 40 }: { token: Marked; size?: number }) => (
  <span className="disc token-mark" data-kind={listed?.kind} style={{ width: size, height: size, fontSize: Math.round(size * 0.43) }} aria-hidden="true">
    {listed ? <img src={iconUrl(listed.icon)} alt="" /> : symbol.slice(0, 1)}
  </span>
);

const HiddenContext = createContext(false);
/** Above the screens: true while the eye hides the balances. */
export const HiddenProvider = HiddenContext.Provider;
/** True while the eye hides the balances: a part that is no text hides itself (an NFT's picture). */
export const useHidden = (): boolean => useContext(HiddenContext);

/** The time for the change to go from the top of the screen to its bottom, when the eye hides or shows the balances, in milliseconds. */
const SWEEP = 260;

const Dots = ({ count }: { count: number }) => (
  <span className="mdots" role="img" aria-label="Hidden">
    {Array.from({ length: count }, (_, i) => (
      <i key={i} />
    ))}
  </span>
);

/**
 * A balance in the text of its place. While the eye hides the balances, dots are in its place, and
 * `unit` stays: "•••• ETH". At each change, the new content comes out of a blur. The change goes
 * down the screen: each balance changes at the time of its place.
 */
export const Veiled = ({ children, unit, dots = 4 }: { children: ReactNode; unit?: string; dots?: number }) => {
  const hidden = useContext(HiddenContext);
  const ref = useRef<HTMLSpanElement>(null);
  // What is in view now. It comes after `hidden` by the time of its place, `SWEEP` at the most.
  const [veiled, setVeiled] = useState(hidden);
  useEffect(() => {
    if (veiled === hidden) return;
    const less = lessMotion();
    // One that is not in view has no place: it changes at once.
    const place = (ref.current?.getBoundingClientRect().top ?? 0) / innerHeight;
    const timer = setTimeout(
      () => {
        setVeiled(hidden);
        ref.current?.animate(less ? [{ opacity: 0 }, {}] : [{ filter: 'blur(7px)', opacity: 0 }, {}], { duration: less ? FADE : 300 });
      },
      less || place < 0 || place > 1 ? 0 : place * SWEEP,
    );
    return () => clearTimeout(timer);
  }, [hidden]);
  return (
    <span ref={ref}>
      {veiled ? <Dots count={dots} /> : children}
      {unit && ` ${unit}`}
    </span>
  );
};

/** A balance with its cents dimmed. */
export const Amount = ({ children, className }: { children: string; className?: string }) => {
  const point = children.lastIndexOf('.');
  return (
    <span className={cx('amount', className)}>
      <Veiled dots={6}>
        {point < 0 ? children : children.slice(0, point)}
        {point >= 0 && <span className="amount-cents">{children.slice(point)}</span>}
      </Veiled>
    </span>
  );
};

/**
 * A number by the display rule (`rounded`): `~` where it lost digits, all the digits on hover. The
 * subscript count of zeros is for the eye only: a reader and a copy get the zeros. `mark={false}`:
 * the text before it says the direction already ("≤").
 */
export const Num = ({ value, round = 'nearest', mark = true }: { value: string; round?: Round; mark?: boolean }) => {
  const r = rounded(value, round);
  const text = mark ? r.text : r.text.replace(/^~/, '');
  const sub = /^(.*0\.0)([₀-₉]+)(.*)$/.exec(text);
  return (
    <span className="num" title={r.exact}>
      {sub ? (
        <>
          {sub[1]}
          <span className="zsub" aria-hidden="true">
            {sub[2]}
          </span>
          {/* The zeros that the count stands for: not drawn, but read and copied. */}
          <span className="zhide">{'0'.repeat(Number([...sub[2]!].map((c) => '₀₁₂₃₄₅₆₇₈₉'.indexOf(c)).join('')) - 1)}</span>
          {sub[3]}
        </>
      ) : (
        text
      )}
    </span>
  );
};

/**
 * Dollars by the display rule (`usd`): no `~`, because each dollar value is an estimate. A value
 * of a million or more shows in M, B or T, with all its digits on hover.
 */
export const Usd = ({ value, round = 'nearest' }: { value: number; round?: Round }) => (
  <span title={Math.abs(value) >= 1_000_000 ? usd(value, round, true) : undefined}>{usd(value, round)}</span>
);

/** The amount that the user signs: all its digits, with those after the rounded ones dim. */
export const Signed = ({ value }: { value: string }) => {
  const { bright, dim } = exactParts(value);
  return (
    <>
      {bright}
      {dim && <span className="signed-dim">{dim}</span>}
    </>
  );
};

/**
 * A small "?" (or `label`, such as "Why?") that opens an explanation over the page: the browser's
 * popover. Escape or a click outside closes it. It keeps no state: it is closed each time.
 */
export const Help = ({ label = '?', name = 'What this means', children }: { label?: string; name?: string; children: ReactNode }) => {
  const id = useId();
  const anchor = `--help-${id.replace(/\W/g, '')}`;
  return (
    <>
      <button type="button" className={label === '?' ? 'help-btn' : 'help-link'} popoverTarget={id} aria-label={label === '?' ? name : undefined} style={{ anchorName: anchor } as CSSProperties}>
        {label}
      </button>
      {/* A span: the "?" can be in a line of text. */}
      <span id={id} popover="auto" className="help-pop" style={{ positionAnchor: anchor } as CSSProperties}>
        {children}
      </span>
    </>
  );
};

/**
 * What the public chain shows of a transaction ("Public", an eye) and what it hides
 * ("Hidden", an eye with a line through it), in short words. The two words carry the meaning: the eye
 * alone does not, and a line that needs a click to be understood is not said. A reader hears the
 * longer words before each list.
 */
export const OnChain = ({ facts }: { facts: ChainFacts }) => (
  <div className="chain" data-chain>
    <p className="chain-line" title="Anyone can read this on the chain">
      <Icon name="show" size={16} />
      <span className="chain-key" aria-hidden="true">
        Public
      </span>
      <span className="sr">The chain shows: </span>
      <span>{facts.shows.join(' · ')}</span>
    </p>
    {facts.hides.length > 0 && (
      <p className="chain-line chain-hides" title="The chain does not show this">
        <Icon name="hide" size={16} />
        <span className="chain-key" aria-hidden="true">
          Hidden
        </span>
        <span className="sr">The chain hides: </span>
        <span>{facts.hides.join(' · ')}</span>
      </p>
    )}
    {/* The same columns as the lines above: a mark, a word, the facts. */}
    {facts.payer && (
      <p className="chain-line chain-link" title="The chain links this address to the transaction">
        <Icon name="link" size={16} />
        <span className="chain-key" aria-hidden="true">
          Linked
        </span>
        <span className="sr">The chain links this address to the transaction: </span>
        <span>{facts.payer}, which pays the fee</span>
      </p>
    )}
    {facts.then && (
      <p className="chain-line">
        <Icon name="shield" size={16} />
        <span className="chain-key">Then</span>
        <span>{facts.then}</span>
      </p>
    )}
  </div>
);

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'danger';
  size?: 'md' | 'lg';
  icon?: IconName;
  /** The action runs: the button is off, and readers hear that it is busy. */
  busy?: boolean;
  /** As wide as its container. */
  block?: boolean;
};

export const Button = ({ variant = 'primary', size = 'md', icon, busy, block, className, children, disabled, ...rest }: ButtonProps) => (
  <button type="button" {...rest} className={cx('btn', `btn-${variant}`, `btn-${size}`, block && 'btn-block', className)} disabled={disabled || busy} aria-busy={busy || undefined}>
    {icon && <Icon name={icon} size={size === 'lg' ? 18 : 16} />}
    {children}
  </button>
);

/** A round button with an icon only. `label` is its name for readers and its tooltip. */
export const IconButton = ({ icon, label, className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { icon: IconName; label: string }) => (
  <button type="button" {...rest} className={cx('icon-btn', className)} aria-label={label} title={label}>
    <Icon name={icon} />
  </button>
);

/** The words of an action in a line of text, or at the end of a row: "Try again", "Disconnect". What takes the press is larger than the words. */
export const LinkButton = ({ className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement>) => <button type="button" {...rest} className={cx('link', className)} />;

/** What lies on the page: lines (`KeyValue`), or with `list` rows (`Row`), which go to its edges. */
export const Card = ({ list, className, ...rest }: HTMLAttributes<HTMLDivElement> & { list?: boolean }) => <div {...rest} className={cx('card', list && 'card-list', className)} />;

/**
 * A label and its value, in a card, a sheet or a review. `stack`: a value that is a sentence or a
 * whole address goes below its label. `after`: a second value at the end.
 */
export const KeyValue = ({ label, icon, stack, after, children, ...rest }: HTMLAttributes<HTMLDivElement> & { label: string; icon?: IconName; stack?: boolean; after?: ReactNode }) => (
  <div {...rest} className="kv" data-stack={stack || undefined}>
    <span className="k">
      {icon && <Icon name={icon} size={15} />}
      {label}
    </span>
    <span className="q">{children}</span>
    {after && <span className="kv-after">{after}</span>}
  </div>
);

type FieldProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> & {
  label: string;
  /** The label stays for readers, but is not shown. */
  hideLabel?: boolean;
  icon?: IconName;
  /** A control at the end of the field, such as "show the password". */
  trailing?: ReactNode;
  error?: string | null;
  hint?: ReactNode;
  /** A text area with this many rows, for a recovery phrase. */
  rows?: number;
  /** For a text area: `onChange` of an input does not fit its element. */
  onText?: (value: string) => void;
};

export const Field = ({ label, hideLabel, icon, trailing, error, hint, rows, onText, className, onChange, ...rest }: FieldProps) => {
  const id = useId();
  const note = error || hint;
  const shared = { id, 'aria-invalid': error ? true : undefined, 'aria-describedby': note ? `${id}-note` : undefined } as const;
  return (
    <div className={cx('field-wrap', className)}>
      <label htmlFor={id} className={cx('field-label', hideLabel && 'sr')}>
        {label}
      </label>
      <div className={cx('field', !!rows && 'field-area', error && 'field-bad')}>
        {icon && <Icon name={icon} />}
        {rows ? (
          <textarea {...shared} rows={rows} value={rest.value} placeholder={rest.placeholder} autoCapitalize="none" autoComplete="off" spellCheck={false} onChange={(e) => onText?.(e.target.value)} />
        ) : (
          <input {...rest} {...shared} onChange={(e) => (onChange?.(e), onText?.(e.target.value))} />
        )}
        {trailing}
      </div>
      {note && (
        <p id={`${id}-note`} className={cx('field-note', error && 'field-note-bad')} role={error ? 'alert' : undefined}>
          {note}
        </p>
      )}
    </div>
  );
};

type RowProps = Omit<HTMLAttributes<HTMLElement>, 'title' | 'onClick'> & {
  leading?: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  trailing?: ReactNode;
  trailingMeta?: ReactNode;
  /** A control or a mark at the end, as it is: a switch, a link. */
  end?: ReactNode;
  /** An arrow at the end: the row opens something. */
  opens?: boolean;
  /** An action that takes something away. */
  danger?: boolean;
  /** With it, the row is a button. */
  onClick?: () => void;
  /** A row that is a button, and is not a choice now. */
  disabled?: boolean;
};

/** A row of a list: a token, an activity, an address, a network, a setting, a choice of a form. */
export const Row = ({ leading, title, meta, trailing, trailingMeta, end, opens, danger, onClick, disabled, className, ...rest }: RowProps) => {
  const body = (
    <>
      {leading}
      <span className="row-main">
        <span className="row-title">{title}</span>
        {meta && <span className="row-meta">{meta}</span>}
      </span>
      {(trailing || trailingMeta) && (
        <span className="row-end">
          {trailing && <span className="row-title">{trailing}</span>}
          {trailingMeta && <span className="row-meta">{trailingMeta}</span>}
        </span>
      )}
      {end}
      {opens && (
        <span className="chev">
          <Icon name="chevronRight" size={16} />
        </span>
      )}
    </>
  );
  const name = cx('row', onClick && 'row-btn', danger && 'row-danger', className);
  return onClick ? (
    <button type="button" {...rest} className={name} onClick={onClick} disabled={disabled}>
      {body}
    </button>
  ) : (
    <div {...rest} className={name}>
      {body}
    </div>
  );
};

/** `signal`: a dot after the label, with what it says. `bad` gives it the colour of a failure, and no motion. */
type SegmentedOption<T> = { value: T; label: string; signal?: { label: string; bad?: boolean } };

/** One choice from a few, all in view. Radio inputs below: the arrow keys move the choice. A thumb goes to the choice, and the pointer can carry it. */
/** `onChange` can give a promise: when it rejects, a thumb that the pointer carried goes back to the choice of `value`. The caller shows the error. */
export const Segmented = <T extends string>({ label, options, value, onChange }: { label: string; options: readonly SegmentedOption<T>[]; value: T; onChange: (value: T) => void | Promise<unknown> }) => {
  const name = useId();
  const chosen = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  );
  const box = useSlide<HTMLFieldSetElement>(options.length, chosen, (place) => onChange(options[place]!.value));
  return (
    <fieldset ref={box} className="seg" style={{ '--n': options.length, '--i': chosen } as CSSProperties}>
      <legend className="sr">{label}</legend>
      <i className="thumb" />
      {options.map((o) => (
        <label key={o.value}>
          <input type="radio" className="sr" name={name} checked={o.value === value} onChange={() => void Promise.resolve(onChange(o.value)).catch(() => {})} />
          <span>
            {o.label}
            {o.signal && <i className={cx('live', o.signal.bad && 'bad')} role="img" aria-label={o.signal.label} title={o.signal.label} />}
          </span>
        </label>
      ))}
    </fieldset>
  );
};

type MenuOption<T> = {
  value: T;
  /** In the list. */
  label: string;
  /** On the button, in place of its picture. */
  short?: string;
  leading: ReactNode;
};

/**
 * One choice from a list that opens below its button. The list is the browser's popover: Escape or a
 * click outside closes it, and the focus goes back to the button. Radio inputs below, as in `Segmented`.
 * The button has `icon`, then the picture of the choice (or its `short` words). A reader hears its name.
 */
export const Menu = <T extends string>({ label, icon, options, value, onChange }: { label: string; icon: IconName; options: readonly MenuOption<T>[]; value: T; onChange: (value: T) => void }) => {
  const id = useId();
  const list = useRef<HTMLDivElement>(null);
  // The list is at its own button: each menu has an anchor name of its own.
  const anchor = `--menu-${id.replace(/W/g, '')}`;
  const chosen = options.find((o) => o.value === value) ?? options[0];
  return (
    <>
      <button type="button" className={cx('menu-btn', chosen !== options[0] && 'on')} popoverTarget={id} aria-label={`${label}: ${chosen?.label}`} title={chosen?.label} style={{ anchorName: anchor } as CSSProperties}>
        <Icon name={icon} size={16} />
        {chosen?.short ?? chosen?.leading}
        <Icon name="chevronDown" size={14} />
      </button>
      <div ref={list} id={id} popover="auto" className="menu" style={{ positionAnchor: anchor } as CSSProperties}>
        <fieldset>
          <legend className="sr">{label}</legend>
          {options.map((o) => (
            <label key={o.value}>
              <input
                type="radio"
                className="sr"
                name={id}
                checked={o.value === value}
                onChange={() => onChange(o.value)}
                // A click closes the list, also on the choice that is chosen already. An arrow key
                // makes a click with no count: the list stays open while the keys go through it.
                onClick={(e) => e.detail > 0 && list.current?.hidePopover()}
              />
              <span>
                {o.leading}
                {o.label}
                <Icon name="check" size={16} />
              </span>
            </label>
          ))}
        </fieldset>
      </div>
    </>
  );
};

/** A bar from 0 to 1: progress, in the colour of the palette, or a strength, in the colour of its verdict. */
export const Meter = ({ value, label, tone = 'accent' }: { value: number; label: string; tone?: 'accent' | 'success' | 'warning' | 'negative' }) => (
  <div className={cx('meter', `meter-${tone}`)} role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value * 100)}>
    <i style={{ width: `${Math.round(Math.min(1, Math.max(0, value)) * 100)}%` }} />
  </div>
);

/**
 * The steps of a transaction, in their order. `at` is the place of the one that runs now: those
 * before it are done. `note` goes after the name of that one, such as how far it is.
 */
export const Stages = ({ steps, at, note }: { steps: readonly string[]; at: number; note?: string }) => (
  <ol className="stages">
    {steps.map((step, i) => (
      <li key={step} className={i < at ? 'done' : i === at ? 'now' : undefined} aria-current={i === at ? 'step' : undefined}>
        {step}
        {i === at && note ? ` ${note}` : ''}
      </li>
    ))}
  </ol>
);

/** `info`: good to know. `warning`: the user can lose privacy, or misread something. `negative`: a danger, or something that failed. */
export type Tone = 'info' | 'success' | 'warning' | 'negative';
const TONE_ICONS: Record<Tone, IconName> = { info: 'info', success: 'check', warning: 'warning', negative: 'danger' };
/** The worst one first. */
const TONES: Tone[] = ['negative', 'warning', 'success', 'info'];

/**
 * A message in the page: an icon, a heading and one sentence. The heading says it by itself. A list
 * can show it with no sentence (`Notices`). `id`: a name for the tests.
 */
export const Notice = ({ tone = 'warning', title, id, children }: { tone?: Tone; title?: ReactNode; id?: string; children?: ReactNode }) => (
  <div className={cx('notice', `notice-${tone}`)} role={tone === 'negative' ? 'alert' : undefined} data-notice={id}>
    <Icon name={TONE_ICONS[tone]} size={20} />
    <div>
      {title && <b>{title}</b>}
      {children && <div className="notice-text">{children}</div>}
    </div>
  </div>
);

/** A message of a list. `open`: it starts open, as it is the answer to what the user just did. */
export type Message = { id: string; tone: Tone; title: string; text?: ReactNode; open?: boolean };

/** A low window has no place for a sentence: a message there starts closed, also when it is the only one. */
const lowWindow = matchMedia('(max-height: 560px)');
const watchLow = (refresh: () => void) => {
  lowWindow.addEventListener('change', refresh);
  return () => lowWindow.removeEventListener('change', refresh);
};
/** So many messages show whole headings. More than that scroll in their own box. */
const SHOWN = 3;

/**
 * The messages of a screen or a sheet, above its buttons. One is open, as a `Notice`. Of several, each
 * is its heading, and one at a time opens: what the user decides on stays in view.
 */
export const Notices = ({ items }: { items: (Message | false | null | undefined)[] }) => {
  const list = items.filter((m): m is Message => !!m).sort((a, b) => TONES.indexOf(a.tone) - TONES.indexOf(b.tone));
  const first = list.find((m) => m.open)?.id ?? null;
  const [open, setOpen] = useState(first);
  useEffect(() => {
    if (first) setOpen(first);
  }, [first]);
  const low = useSyncExternalStore(watchLow, () => lowWindow.matches);
  const base = useId();
  const box = useRef<HTMLDivElement>(null);
  if (!list.length) return null;
  const folds = list.length > 1 || low;
  const toggle = (id: string, at: HTMLElement): void => {
    const next = open === id ? null : id;
    setOpen(next);
    // In a list that scrolls, the sentence that the user asked for comes into the list's view.
    if (next) setTimeout(() => box.current && box.current.scrollHeight > box.current.clientHeight && at.scrollIntoView({ block: 'nearest', behavior: lessMotion() ? 'auto' : 'smooth' }), motion.time.state);
  };
  return (
    <div ref={box} className="notices" data-many={list.length > SHOWN || undefined}>
      {list.map((m) =>
        folds && m.text ? (
          <div key={m.id} className={cx('notice', 'notice-folds', `notice-${m.tone}`)} role={m.tone === 'negative' ? 'alert' : undefined} data-notice={m.id} data-open={open === m.id || undefined}>
            <button type="button" aria-expanded={open === m.id} aria-controls={`${base}-${m.id}`} onClick={(e) => toggle(m.id, e.currentTarget.parentElement!)}>
              <Icon name={TONE_ICONS[m.tone]} size={20} />
              <b>{m.title}</b>
              <Icon name="chevronDown" size={18} />
            </button>
            <div id={`${base}-${m.id}`} className="notice-fold">
              <div className="notice-text">{m.text}</div>
            </div>
          </div>
        ) : (
          <Notice key={m.id} id={m.id} tone={m.tone} title={m.title}>
            {m.text}
          </Notice>
        ),
      )}
    </div>
  );
};

/** How long a toast stays, in milliseconds. */
const TOAST_MS = 6000;
/** How far a pull to the side must go to send a toast away, in pixels. */
const TOAST_PULL = 56;
const ToastContext = createContext<(error: unknown) => void>(() => {});
let toasts = 0;

/** One toast. It goes away by itself, on a click, and when a pull to the side sends it away: then to that side. */
const Toast = ({ text, onGone }: { text: string; onGone: () => void }) => {
  const ref = useRef<HTMLDivElement>(null);
  /** Where the press started, and how far the pointer is from there. */
  const pull = useRef<{ x: number; by: number } | null>(null);
  const leave = (by = 0): void => {
    const el = ref.current;
    if (!el || lessMotion()) return onGone();
    // While it leaves, a click goes to what is below it: the toast is above the bar of a screen.
    el.style.pointerEvents = 'none';
    // A close is faster than an open.
    el.animate({ opacity: 0, translate: by ? `${Math.sign(by) * 120}% 0` : '0 -8px' }, { duration: motion.time.state, easing: 'ease-in', fill: 'forwards' }).finished.then(onGone, onGone);
  };
  useEffect(() => {
    const timer = setTimeout(leave, TOAST_MS);
    return () => clearTimeout(timer);
  }, []);
  const end = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const p = pull.current;
    pull.current = null;
    if (!p) return;
    e.currentTarget.style.transition = '';
    // A press with no move is a click. A short pull comes back.
    if (e.type === 'pointerup' && (Math.abs(p.by) < 4 || Math.abs(p.by) > TOAST_PULL)) leave(Math.abs(p.by) > TOAST_PULL ? p.by : 0);
    else e.currentTarget.style.translate = '';
  };
  return (
    <div
      ref={ref}
      className="toast"
      role="alert"
      onPointerDown={(e) => {
        pull.current = { x: e.clientX, by: 0 };
        e.currentTarget.setPointerCapture(e.pointerId);
        e.currentTarget.style.transition = 'none';
      }}
      onPointerMove={(e) => {
        if (!pull.current) return;
        pull.current.by = e.clientX - pull.current.x;
        e.currentTarget.style.translate = `${pull.current.by}px 0`;
      }}
      onPointerUp={end}
      onPointerCancel={end}
    >
      <Icon name="danger" size={20} />
      <span>{text}</span>
    </div>
  );
};

/**
 * The failure of an action that the user started, where no field or screen can show it: a toast at
 * the top. One at a time: a new one takes the place of the last.
 */
export const ToastProvider = ({ children }: { children: ReactNode }) => {
  const [toast, setToast] = useState<{ id: number; text: string; at: Element } | null>(null);
  const fail = useCallback((error: unknown) => {
    // In the open sheet, when there is one: a modal dialog makes the rest of the page inert.
    const sheets = document.querySelectorAll('dialog[open]');
    setToast({ id: ++toasts, text: error instanceof Error ? error.message : String(error), at: sheets[sheets.length - 1] ?? document.body });
  }, []);
  return (
    <ToastContext.Provider value={fail}>
      {children}
      {/* Only the toast that leaves takes itself away: a newer one stays. */}
      {toast && createPortal(<Toast key={toast.id} text={toast.text} onGone={() => setToast((now) => (now?.id === toast.id ? null : now))} />, toast.at)}
    </ToastContext.Provider>
  );
};

/** Shows an action's failure in the toast: `.catch(useFail())`. */
export const useFail = (): ((error: unknown) => void) => useContext(ToastContext);

export const Checkbox = ({ checked, onChange, children }: { checked: boolean; onChange: (checked: boolean) => void; children: ReactNode }) => (
  <label className="check">
    <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
    <span>{children}</span>
  </label>
);

/** The time of a sheet's way down, in milliseconds. `ui.css` has the same time (`--out`). */
const SHEET_OUT = 240;

/**
 * A sheet that a finger or a mouse can pull down. It follows the pointer from its head, and a finger
 * can also pull its content while that is at its top. A pull of a third of the sheet, or a short fast
 * one, asks to close it; a shorter one lets it go back. It never decides by itself: `onClose` does.
 */
const useSheetPull = (ref: RefObject<HTMLDialogElement | null>, open: boolean, onClose: () => void): void => {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog || !open) return;
    // On a wide screen the sheet is a dialog in the middle of the window.
    const held = (): boolean => !wide();
    dialog.classList.toggle('fixed', !held());
    let start: { x: number; y: number } | null = null;
    let height = 1;
    let pulls = false;
    /** The last places of the pointer, for its speed when it lets go. */
    let trail: { y: number; time: number }[] = [];
    const begin = (x: number, y: number): void => {
      start = { x, y };
      pulls = false;
      trail = [];
    };
    /** True while the sheet is at the pointer. */
    const move = (x: number, y: number, time: number): boolean => {
      if (!start) return false;
      if (!pulls) {
        const [dx, dy] = [Math.abs(x - start.x), y - start.y];
        // A way to the side or up is for what is in the sheet.
        if (dx > 8 && dx > dy) start = null;
        if (dy < -4) start = null;
        if (!start || dy < 6) return false;
        pulls = true;
        height = dialog.offsetHeight;
        // From here, so that the sheet does not jump by the first pixels.
        start = { x, y };
        dialog.classList.add('held');
      }
      trail = [...trail.filter((p) => time - p.time < 100), { y, time }];
      const by = y - start.y;
      // Above its place it gives way a little.
      dialog.style.transform = `translateY(${by > 0 ? by : -8 * (1 - Math.exp(by / 60))}px)`;
      dialog.style.setProperty('--pulled', String(Math.min(1, Math.max(0, by / height))));
      return true;
    };
    const end = (y: number | null, time: number): void => {
      const from = start;
      start = null;
      if (!pulls || !from) return;
      pulls = false;
      const first = trail[0];
      const speed = first && y !== null && time > first.time ? (y - first.y) / (time - first.time) : 0;
      const by = y === null ? 0 : y - from.y;
      dialog.classList.remove('held');
      if (by > 0 && speed > -0.1 && (by > height / 3 || speed > 0.5)) close.current();
      // The styles go in the same frame as the answer of the owner: the sheet goes on from where it is, down or back up.
      dialog.style.transform = '';
      dialog.style.removeProperty('--pulled');
    };

    /** A sheet can lie in the page of another one, below its element. */
    const mine = (at: Element | null): boolean => at?.closest('dialog') === dialog;
    const HEAD = '.sheet-head, .sheet-top';
    const CONTROL = 'button, a, input, textarea, select, label';
    let pointer = -1;
    const onDown = (e: PointerEvent): void => {
      const at = e.target as Element;
      // The line at the top is no element of its own: it is the start of the body.
      const line = at.classList.contains('sheet-body') && e.clientY < at.getBoundingClientRect().top + 24;
      if (e.pointerType !== 'mouse' || e.button !== 0 || !held() || !mine(at) || !(line || at.closest(HEAD)) || at.closest(CONTROL)) return;
      pointer = e.pointerId;
      dialog.setPointerCapture(pointer);
      begin(e.clientX, e.clientY);
    };
    const onMove = (e: PointerEvent): void => {
      if (e.pointerId === pointer) move(e.clientX, e.clientY, e.timeStamp);
    };
    /** The click of a press on the head goes to the dialog, which has the pointer: it is not a click on the page behind. */
    const eat = (e: MouseEvent): void => {
      e.stopPropagation();
      e.preventDefault();
    };
    const onUp = (e: PointerEvent): void => {
      if (e.pointerId !== pointer) return;
      pointer = -1;
      dialog.addEventListener('click', eat, { capture: true, once: true });
      setTimeout(() => dialog.removeEventListener('click', eat, { capture: true }), 50);
      end(e.type === 'pointerup' ? e.clientY : null, e.timeStamp);
    };
    // A finger: touch events, because only they can stop the scroll of the content that has started.
    const onTouch = (e: TouchEvent): void => {
      const touch = e.touches[0]!;
      let at = e.target as Element | null;
      if (e.touches.length > 1 || !held() || !mine(at) || at?.closest('textarea, select') || !at?.closest('.sheet-body')) return end(null, e.timeStamp);
      // What scrolls under the finger must be at its top, up to the sheet.
      for (; at && at !== dialog; at = at.parentElement) if (at.scrollTop > 0) return;
      begin(touch.clientX, touch.clientY);
    };
    const onTouchMove = (e: TouchEvent): void => {
      const touch = e.touches[0]!;
      if (move(touch.clientX, touch.clientY, e.timeStamp) && e.cancelable) e.preventDefault();
    };
    const onTouchEnd = (e: TouchEvent): void => end(e.type === 'touchend' ? e.changedTouches[0]!.clientY : null, e.timeStamp);
    dialog.addEventListener('pointerdown', onDown);
    dialog.addEventListener('pointermove', onMove);
    dialog.addEventListener('pointerup', onUp);
    dialog.addEventListener('pointercancel', onUp);
    dialog.addEventListener('touchstart', onTouch, { passive: true });
    dialog.addEventListener('touchmove', onTouchMove, { passive: false });
    dialog.addEventListener('touchend', onTouchEnd);
    dialog.addEventListener('touchcancel', onTouchEnd);
    return () => {
      dialog.classList.remove('held');
      dialog.style.transform = '';
      dialog.style.removeProperty('--pulled');
      dialog.removeEventListener('pointerdown', onDown);
      dialog.removeEventListener('pointermove', onMove);
      dialog.removeEventListener('pointerup', onUp);
      dialog.removeEventListener('pointercancel', onUp);
      dialog.removeEventListener('touchstart', onTouch);
      dialog.removeEventListener('touchmove', onTouchMove);
      dialog.removeEventListener('touchend', onTouchEnd);
      dialog.removeEventListener('touchcancel', onTouchEnd);
    };
  }, [open]);
};

/**
 * A panel that comes up from the bottom, over the page: a list to choose from, or a short task. A
 * native dialog: it keeps the focus inside. A pull down closes it too.
 *
 * `open` alone opens and closes it. Escape and a click outside only ask, through `onClose`: the
 * owner can then show something else in the same sheet. The content is on the page only while the
 * sheet is open and while it goes down, so what it holds is gone when it closes.
 *
 * `head` takes the place of the line with the title: a `SheetTop`, for a sheet about one thing.
 * `secret`: the content leaves the page at the close, not after the way down. An answer that comes
 * later (a phrase after its password) then finds no component to show it in, or to act for.
 */
export const Sheet = ({ title, head, open, onClose, secret, children, palette }: { palette?: WalletPalette; title: string; head?: ReactNode; open: boolean; onClose: () => void; secret?: boolean; children: ReactNode }) => {
  const ref = useRef<HTMLDialogElement>(null);
  // The content of the last time that it was open stays while the sheet goes down: its owner has no content for it then.
  const last = useRef({ title, head, children, palette });
  if (open) last.current = { title, head, children, palette };
  const shown = last.current;
  // The content is on the page: from the open to the end of the way down.
  const [kept, setKept] = useState(false);
  // A new number at each open: a sheet that opens again while it goes down has new content.
  const opens = useRef(0);
  const was = useRef(false);
  if (open && !was.current) opens.current++;
  was.current = open;
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      // The browser gives the focus to the first control, which is the way out. A field that the
      // sheet is for takes it: React's `autoFocus` comes before the dialog is open, and does nothing.
      dialog.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    }
    if (open) return setKept(true);
    // The browser closed it already, with no way down.
    if (!dialog.open) return setKept(false);
    dialog.close();
    if (lessMotion()) return setKept(false);
    // `ui.css` moves the closed dialog down in this time.
    const timer = setTimeout(() => setKept(false), SHEET_OUT);
    return () => clearTimeout(timer);
  }, [open]);
  useSheetStep(open);
  useSheetPull(ref, open, onClose);
  return (
    // A click on the dialog itself is a click on its backdrop: the content is in the element below.
    <dialog
      ref={ref}
      className={cx('sheet', shown.palette && 'tinted')}
      style={shown.palette && paletteStyle(shown.palette)}
      aria-label={shown.title}
      onCancel={(e) => {
        // Escape: without this, the dialog closes by itself while `open` still says that it is open.
        e.preventDefault();
        // A confirmation can sit over a detail sheet. Escape dismisses only the top one.
        e.stopPropagation();
        onClose();
      }}
      // A second Back or Escape with no touch between them closes the dialog with no `cancel` before it.
      // The owner can refuse (it saves something): the sheet opens again then, with what it has to say.
      onClose={(e) => {
        const dialog = e.currentTarget;
        if (e.target !== dialog || !open || dialog.open) return;
        onClose();
        setTimeout(() => was.current && dialog.isConnected && !dialog.open && dialog.showModal(), 0);
      }}
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      {(open || (kept && !secret)) && (
        <div key={opens.current} className="sheet-body">
          {shown.head || (
            <div className="sheet-head">
              <h2>{shown.title}</h2>
              <IconButton icon="close" label="Close" onClick={onClose} />
            </div>
          )}
          {shown.children}
        </div>
      )}
    </dialog>
  );
};

/** The head of a sheet about one thing, a token or an address: its mark, its name with a line below, its value, and the way out. */
export const SheetTop = ({ leading, title, meta, value, onClose }: { leading: ReactNode; title: string; meta: ReactNode; value: ReactNode; onClose: () => void }) => (
  <div className="sheet-top">
    {leading}
    <span className="row-main">
      <h2 className="row-title">{title}</h2>
      <span className="row-meta">{meta}</span>
    </span>
    <span className="sheet-value">{value}</span>
    <IconButton icon="close" label="Close" onClick={onClose} />
  </div>
);

/** The three big squares of a code: `[row, column]` of each one's corner. */
const eyesOf = (count: number) => [[0, 0], [0, count - 7], [count - 7, 0]] as const;

/**
 * A QR code of dots, in the colour of the text around it, as large as its box. Give it a dark colour
 * on a light ground, in both themes, with that ground on each side of it: some cameras cannot read a
 * light code on a dark ground. Without `label` it is a picture only.
 */
export const Qr = ({ text, label }: { text: string; label?: string }) => {
  const { d, count } = useMemo(() => {
    // Level L for a long text, a 0zk address: its code has fewer and larger dots, and a camera reads those from
    // farther away. What a higher level adds is for a code on paper, which can have damage.
    const code = qrcode(0, text.length > 100 ? 'L' : 'M');
    code.addData(text);
    code.make();
    const count = code.getModuleCount();
    const eyes = eyesOf(count);
    let d = '';
    for (let row = 0; row < count; row++) {
      for (let col = 0; col < count; col++) {
        if (!code.isDark(row, col) || eyes.some(([r, c]) => row >= r && row < r + 7 && col >= c && col < c + 7)) continue;
        d += `M${col + 0.02} ${row + 0.5}a.48 .48 0 1 0 .96 0a.48 .48 0 1 0-.96 0`;
      }
    }
    return { d, count };
  }, [text]);
  return (
    <svg className="qr" viewBox={`0 0 ${count} ${count}`} role={label ? 'img' : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <path d={d} />
      {eyesOf(count).map(([row, col]) => (
        <g key={`${row} ${col}`}>
          <rect className="qr-ring" x={col + 0.5} y={row + 0.5} width={6} height={6} rx={1.85} />
          <rect x={col + 2} y={row + 2} width={3} height={3} rx={1} />
        </g>
      ))}
    </svg>
  );
};

/**
 * A line of quiet text that opens to show more. What is behind it is one click away, not on the
 * page. The browser's own element: the keyboard opens and closes it.
 */
export const Disclosure = ({ title, children }: { title: string; children: ReactNode }) => (
  <details className="more">
    <summary>
      {title}
      <Icon name="chevronDown" size={14} />
    </summary>
    <div className="more-body">{children}</div>
  </details>
);

/** A setting that is on or off, and changes at once. */
export const Switch = ({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange: (checked: boolean) => void; disabled?: boolean }) => (
  <button type="button" role="switch" className="switch" aria-label={label} aria-checked={checked} disabled={disabled} onClick={() => onChange(!checked)}>
    <i />
  </button>
);

/** The name of what comes below it: a list, a card, a part of a form or of a sheet. One action can be at its end. */
export const SectionHeader = ({ title, action }: { title: ReactNode; action?: ReactNode }) => (
  <div className="sec">
    <h2>{title}</h2>
    {action}
  </div>
);
