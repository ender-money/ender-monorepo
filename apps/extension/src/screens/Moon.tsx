/**
 * The code of an address as the moon of the Railgun account's night, or as the sun of a public
 * account's day: private or public shows before a word is read. It looks the same in both themes.
 */
import { useEffect, useState } from 'react';
import type { CSSProperties, PointerEvent } from 'react';
import { addressPalette } from '@ender/design';
import type { WalletPalette } from '@ender/design';

import { FADE, Qr, lessMotion, useLayers, useWide } from '../ui';

/** What the moon needs to go below the horizon, and what the next sky needs to come. `ui.css` has the same times. */
const SET = 280;
const DAWN = 420;

type Scene = { address: string; night: boolean; palette: WalletPalette };
const keyOf = (s: Scene): string => `${s.address} ${s.night} ${s.palette}`;

/** One of the two pictures of a place: its sky, or its land. */
const Layer = ({ scene, part, fresh }: { scene: Scene; part: 'sky' | 'land'; fresh: boolean }) => {
  const art = useLayers(scene.address, scene.night, useWide() ? 'panorama' : 'home', scene.palette);
  return <div className={`place-${part}`} data-fresh={fresh || undefined} style={art} />;
};

/**
 * `address`: empty until Railgun's engine gives it; there is no place then, and no moon. With another
 * address the moon sets, the sky changes, and the next one rises. `wave`: each new number sends
 * a wave of light through the code, from `at` (in percent of the code); 0 is none. `onTouch`: a press on the code.
 */
export const Moon = ({ address, night, palette = addressPalette(address), label, wave, at, onTouch }: { address: string; night: boolean; palette?: WalletPalette; label: string; wave: number; at: readonly [number, number]; onTouch: (at: readonly [number, number]) => void }) => {
  const next: Scene = { address, night, palette };
  const [scene, setScene] = useState(next);
  /** The place before this one: it stays below the new one while that comes. */
  const [past, setPast] = useState<Scene | null>(null);
  const changes = keyOf(scene) !== keyOf(next);

  useEffect(() => {
    if (!changes) return;
    // With nothing in the sky yet, there is nothing to wait for.
    const timer = setTimeout(
      () => {
        setPast(scene);
        setScene(next);
      },
      lessMotion() || !scene.address ? 0 : SET,
    );
    return () => clearTimeout(timer);
  }, [keyOf(scene), keyOf(next)]);
  useEffect(() => {
    if (!past) return;
    const timer = setTimeout(() => setPast(null), lessMotion() ? FADE : DAWN);
    return () => clearTimeout(timer);
  }, [past]);

  const touch = (e: PointerEvent<HTMLElement>): void => {
    const box = e.currentTarget.getBoundingClientRect();
    onTouch([((e.clientX - box.left) / box.width) * 100, ((e.clientY - box.top) / box.height) * 100]);
  };
  // With no address yet there is no place: the page is dark until it comes.
  const layers = [past, scene].filter((s): s is Scene => !!s?.address);
  return (
    <div className="place">
      {layers.map((s) => <Layer key={keyOf(s)} scene={s} part="sky" fresh={s === scene && past !== null} />)}
      <div className="moon" data-kind={scene.night ? 'night' : 'day'} data-down={changes || !scene.address || undefined}>
        <div className="moon-face">
          {scene.address && (
            // The button below the code does the same, with a name: this one is for a finger that goes to the code.
            <div className="moon-code" onClick={touch as never}>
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
      {layers.map((s) => <Layer key={keyOf(s)} scene={s} part="land" fresh={s === scene && past !== null} />)}
    </div>
  );
};
