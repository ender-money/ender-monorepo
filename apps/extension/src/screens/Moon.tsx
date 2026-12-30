/**
 * The code of an address as the moon of the Railgun account's night, or as the sun of a public
 * account's day: private or public shows before a word is read. It looks the same in both themes.
 *
 * When home's picture is in view, it grows into this one, and it goes back when the screen closes.
 * `--grown` (0: home's picture, 1: this one) moves the edge, the land and the moon together: `ui.css` has the rules.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, MouseEvent } from 'react';
import { addressPalette } from '@ender/design';
import type { WalletPalette } from '@ender/design';

import { FADE, Qr, lessMotion, useLayers, useWide } from '../ui';

/** What the moon and the land need to go down, and what the next ones need to come. `ui.css` has the same times. */
const LEAVE = 250;
const COME = 800;

/** Home's picture on its way: its place on home when the screen opened, and where it goes. */
export type Art = { from: DOMRect; goes: 'in' | 'still' | 'out' };

/** Less of home's picture than this, below the bar, is not enough to grow from. */
const LEAST = 60;
const BAR = 60;

/** The place of home's picture, when the user sees it and wants motion. */
export const artOnHome = (): DOMRect | null => {
  // The search lies over the views, and makes them inert.
  const art = lessMotion() ? null : document.querySelector('.base > main:not([inert]) .home .scenery');
  // A browser without `checkVisibility` opens the screen as it opens the others.
  const box = art?.checkVisibility?.() ? art.getBoundingClientRect() : null;
  return box && box.bottom > BAR + LEAST ? box : null;
};

type Scene = { address: string; night: boolean; palette: WalletPalette };
const keyOf = (s: Scene): string => `${s.address} ${s.night} ${s.palette}`;

const useScene = (s: Scene) => useLayers(s.address, s.night, useWide() ? 'panorama' : 'home', s.palette);

type Part = { scene: Scene; fresh: boolean };

const Sky = ({ scene, fresh }: Part) => {
  const { sky, colours } = useScene(scene);
  return (
    <div className="place-sky" data-fresh={fresh || undefined} style={colours}>
      <i style={sky} />
    </div>
  );
};

/** `leaves`: another account comes, and the land goes down. */
const Land = ({ scene, fresh, leaves }: Part & { leaves: boolean }) => {
  const { hills, front, object } = useScene(scene);
  return (
    <div className="place-land" data-fresh={fresh || undefined} data-leaves={leaves || undefined}>
      <i className="land-hills" style={hills} />
      <i className="land-front" style={front} />
      {/* The water hides what is below it, while the object rises. */}
      <span className="land-object">
        <i style={object} />
      </span>
    </div>
  );
};

/** The ground below the picture. It is above the land, which goes down behind it. */
const Foot = ({ scene, fresh }: Part) => <div className="place-foot" data-fresh={fresh || undefined} style={useScene(scene).colours} />;

/**
 * `address`: empty until Railgun's engine gives it; there is no place then, and no moon. With another
 * address the moon sets and the land goes down, and the next ones rise. `wave`: each new number sends
 * a wave of light through the code, from `at` (in percent of the code); 0 is none. `onTouch`: a press on the code.
 * `art`: home's picture becomes this one. `onArt`: it came to its place, or back to home.
 */
export const Moon = ({ address, night, palette = addressPalette(address), label, wave, at, onTouch, art, onArt }: { address: string; night: boolean; palette?: WalletPalette; label: string; wave: number; at: readonly [number, number]; onTouch: (at: readonly [number, number]) => void; art?: Art; onArt: () => void }) => {
  const next: Scene = { address, night, palette };
  const [scene, setScene] = useState(next);
  /** The place before this one: its sky stays below the new one while that comes. */
  const [past, setPast] = useState<Scene | null>(null);
  const changes = keyOf(scene) !== keyOf(next);
  const { orb } = useScene(scene);
  const wide = useWide();

  useEffect(() => {
    if (!changes) return;
    // With nothing in the sky yet, there is nothing to wait for.
    const timer = setTimeout(
      () => {
        setPast(scene);
        setScene(next);
      },
      lessMotion() || !scene.address ? 0 : LEAVE,
    );
    return () => clearTimeout(timer);
  }, [keyOf(scene), keyOf(next)]);
  useEffect(() => {
    if (!past) return;
    const timer = setTimeout(() => setPast(null), lessMotion() ? FADE : COME);
    return () => clearTimeout(timer);
  }, [past]);

  const place = useRef<HTMLDivElement>(null);
  const goes = art?.goes ?? 'still';
  const went = useRef<Art['goes']>('still');
  useLayoutEffect(() => {
    const before = went.current;
    went.current = goes;
    if (!art || goes === 'still') return;
    const el = place.current!;
    // Back while the picture still grows: it turns round where it is, and the way is the same.
    if (before === 'still') {
      const home = goes === 'in' ? art.from : artOnHome();
      if (!home) return onArt();
      const here = el.getBoundingClientRect();
      const land = el.querySelector('.place-land')!.getBoundingClientRect();
      const moon = el.querySelector('.code-moon')!.getBoundingClientRect();
      // On a phone, home's picture is lower than its box by the edge at its end, and its sides can be out of view (`.scenery`).
      const height = home.height - (wide ? 0 : 18);
      const width = wide ? home.width : Math.max(home.width, (height * 180) / 132);
      const left = home.left + (home.width - width) / 2;
      const way = {
        '--cut': `${here.bottom - home.top - height}px`,
        '--land-y': `${home.top + height - land.bottom}px`,
        '--land-size': width / land.width,
        '--moon-x': `${left + orb.x * width - moon.left - moon.width / 2}px`,
        '--moon-y': `${home.top + orb.y * height - moon.top - moon.height / 2}px`,
        '--moon-size': (2 * orb.r * Math.hypot(width, height)) / moon.width,
      };
      for (const [name, value] of Object.entries(way)) el.style.setProperty(name, String(value));
    }
    // Each of these settles: at its end, or when another screen comes over this one. With less motion there are none.
    let turned = false;
    void Promise.allSettled(el.getAnimations().map((a) => a.finished)).then(() => {
      if (!turned) onArt();
    });
    return () => {
      turned = true;
    };
  }, [goes]);

  const touch = (e: MouseEvent<HTMLElement>): void => {
    const box = e.currentTarget.getBoundingClientRect();
    onTouch([((e.clientX - box.left) / box.width) * 100, ((e.clientY - box.top) / box.height) * 100]);
  };
  // With no address yet there is no place: the page is dark until it comes.
  const places = [past, scene].filter((s): s is Scene => !!s?.address);
  const fresh = (s: Scene): boolean => s === scene && past !== null;
  return (
    <div ref={place} className="place">
      {places.map((s) => <Sky key={keyOf(s)} scene={s} fresh={fresh(s)} />)}
      <div className="code-moon" data-kind={scene.night ? 'night' : 'day'} data-down={changes || !scene.address || undefined}>
        <div className="moon-face">
          {scene.address && (
            // The button below the code does the same, with a name: this one is for a finger that goes to the code.
            <div className="moon-code" onClick={touch}>
              <Qr text={scene.address} label={label} />
              {wave > 0 && !changes && (
                <div key={wave} className="moon-wave" style={{ '--x': `${at[0]}%`, '--y': `${at[1]}%` } as CSSProperties} aria-hidden="true">
                  <Qr text={scene.address} />
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      {scene.address && <Land key={keyOf(scene)} scene={scene} fresh={fresh(scene)} leaves={changes} />}
      {places.map((s) => <Foot key={keyOf(s)} scene={s} fresh={fresh(s)} />)}
    </div>
  );
};
