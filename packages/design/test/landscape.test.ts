import { expect, test } from 'bun:test';
import { addressPalette, avatarSvg, landscapeLayers, landscapeSvg, paletteNames, walletPalettes } from '../src';
import { featureSize, featureSvg } from '../src/sprites';
import { terrainOf, terrains } from '../src/terrain';

const address = '0x4f2a9c1b7e3d5a6082f1b4c7d9e0a3b5c6d7c81e';
const pictures = (seed: string) => [
  avatarSvg(seed),
  landscapeSvg(seed, 'light'),
  landscapeSvg(seed, 'dark'),
  landscapeSvg(seed, 'light', 'banner'),
  landscapeSvg(seed, 'light', 'panorama'),
];

test('the same address keeps its artwork across casing and whitespace changes', () => {
  expect(pictures('  ' + address.toUpperCase() + ' ')).toEqual(pictures(address));
  expect(pictures(address)).toEqual(pictures(address));
});

test('a sky has at most 15 stars, all small dots, and none behind the texts of Home', () => {
  const starsOf = (art: string, scale: number) => Array.from(
    art.matchAll(/<path fill="#fff" opacity="[\d.]+" d="M(\d+) (\d+)h1v1h-1Z"\/>/g), ([, x, y]) => ({ x: Number(x) / scale, y: Number(y) }));
  const counts: Record<string, number[]> = { clear: [], clouds: [], aurora: [], stars: [] };
  for (let i = 0; i < 300; i++) {
    const seed = 'wallet-' + i;
    for (const layout of ['home', 'panorama', 'banner'] as const) {
      const art = landscapeSvg(seed, 'dark', layout);
      expect(art).not.toContain('h1v2h2v1h-2v2h-1v-2h-2v-1h2Z');
      const stars = starsOf(art, layout === 'panorama' ? 2 : 1);
      if (layout === 'home') expect(stars.filter((s) => s.x < 100 && s.y > 27)).toEqual([]);
      if (layout === 'panorama') expect(stars.filter((s) => s.x <= 72 && s.y >= 27)).toEqual([]);
      counts[terrainOf(seed).sky]!.push(stars.length);
    }
  }
  expect(Math.max(...counts.clear!, ...counts.clouds!)).toBe(0);
  expect(Math.max(...counts.aurora!)).toBeLessThanOrEqual(6);
  expect(Math.max(...counts.stars!)).toBeLessThanOrEqual(15);
  expect(Math.min(...counts.stars!)).toBeGreaterThanOrEqual(6);
  expect(starsOf(landscapeSvg('', 'dark', 'lock'), 2).length).toBeLessThanOrEqual(15);
});

test('cycling only recolours existing island lighthouse ripples', () => {
  const seed = '0x' + '18b'.padStart(40, '0');
  const pixels = (paths: string) => {
    const result = new Set<string>();
    for (const [, x, y, width] of paths.matchAll(/M(-?\d+) (\d+)h(\d+)v1H-?\d+Z/g)) {
      for (let i = 0; i < Number(width); i++) result.add([Number(x) + i, y].join(','));
    }
    return result;
  };
  for (const theme of ['light', 'dark'] as const) {
    for (const layout of ['home', 'panorama', 'banner'] as const) {
      const still = landscapeSvg(seed, theme, layout);
      const cycling = landscapeSvg(seed, theme, layout, undefined, 'cycle');
      expect(landscapeSvg(seed, theme, layout, undefined, 'still')).toBe(still);
      expect(still).not.toContain('@keyframes');
      expect(cycling).toBe(landscapeSvg(seed.toUpperCase(), theme, layout, undefined, 'cycle'));
      expect(cycling).toContain('prefers-reduced-motion: no-preference');
      const original = still.match(/<path fill="[^"]+" opacity=".68" d="[^"]+"\/>/)![0];
      const layer = cycling.match(/<style>[\s\S]*?<\/style><g class="ripples"[^>]*>.*?<\/g>/)![0];
      expect(cycling.replace(layer, original)).toBe(still);
      expect(pixels(original).size).toBeGreaterThan(0);
      expect(pixels(layer)).toEqual(pixels(original));
    }
    expect(landscapeSvg(seed, theme, 'lock', undefined, 'cycle')).toBe(landscapeSvg(seed, theme, 'lock'));
  }
});

test('cliff waterfalls cycle only the falling water and foam over the same still', () => {
  for (const n of [94, 600, 917]) {
    const seed = '0x' + n.toString(16).padStart(40, '0');
    for (const layout of ['home', 'banner', 'panorama'] as const) {
      for (const theme of ['light', 'dark'] as const) {
        const still = landscapeSvg(seed, theme, layout);
        const cycling = landscapeSvg(seed, theme, layout, undefined, 'cycle');
        expect(still).not.toContain('@keyframes');
        expect(cycling).toBe(landscapeSvg(seed.toUpperCase(), theme, layout, undefined, 'cycle'));
        expect(cycling).toContain('prefers-reduced-motion: no-preference');
        expect(cycling).toContain('class="streams"');
        expect(cycling).toContain('class="foam"');
        expect(cycling.replace(/<style>[\s\S]*?<\/style><g class="waterfall"[\s\S]*?<\/g>\s*<\/g>/, '')).toBe(still);
      }
    }
  }
});

test('the whole address contributes, including the middle and last digit', () => {
  const original = pictures(address);
  for (const other of [address.replace('6082', '6982'), address.slice(0, -1) + 'a']) {
    pictures(other).forEach((image, i) => expect(image).not.toBe(original[i]));
  }
});

test('changing the time of day retains the terrain and landmarks', () => {
  for (const layout of ['home', 'banner', 'panorama'] as const) {
    const day = landscapeSvg(address, 'light', layout);
    const night = landscapeSvg(address, 'dark', layout);
    expect(day).not.toBe(night);
    const geometry = (image: string) => image.match(/ (?:d|cx|cy|r)="[^"]+"/g);
    expect(geometry(day)).toEqual(geometry(night));
  }
});

test('the lock screen shares only the chosen colours, regardless of the address', () => {
  for (const theme of ['light', 'dark'] as const) {
    const locked = landscapeSvg('', theme, 'lock', 'Tide');
    expect(landscapeSvg(address, theme, 'lock', 'Tide')).toBe(locked);
    expect(landscapeSvg(address, theme, 'lock', 'Iris')).not.toBe(locked);
    expect(locked).not.toMatch(/href|<script|NaN|Infinity|undefined/);
  }
});

test('the sun and halo stay outside the stretched terrain at the same relative position', () => {
  const position = (layout: 'home' | 'panorama' | 'banner') => {
    const image = landscapeSvg(address, 'light', layout);
    const discs = image.split('</svg>')[1]!.match(/<circle cx="[\d.]+%" cy="[\d.]+%" r="[\d.]+%"/g);
    expect(discs).toHaveLength(2);
    return discs!.map((disc) => disc.split(' r=')[0]);
  };
  expect(position('panorama')).toEqual(position('home'));
  position('banner');
});

test('a Home palette recolours the same landmarks without changing the generated address artwork', () => {
  const automatic = addressPalette(address);
  const original = pictures(address);
  expect(avatarSvg(address, automatic)).toBe(original[0]!);
  expect(landscapeSvg(address, 'dark', 'home', automatic)).toBe(original[2]!);
  const geometry = (svg: string) => svg.replace(/#[a-f0-9]{6}/gi, '#colour');
  const avatars = new Set<string>();
  for (const palette of paletteNames) {
    const avatar = avatarSvg(address, palette);
    avatars.add(avatar);
    expect(geometry(avatar)).toBe(geometry(original[0]!));
    for (const theme of ['light', 'dark'] as const) {
      const chosen = landscapeSvg(address, theme, 'home', palette);
      expect(geometry(chosen)).toBe(geometry(landscapeSvg(address, theme)));
    }
  }
  expect(avatars.size).toBe(paletteNames.length);
  expect(pictures(address)).toEqual(original);
});

test('names and addresses never enter SVG markup', () => {
  for (const seed of [address, '"><image href="https://example.com"/>', '0zk1' + 'a'.repeat(123)]) {
    for (const image of pictures(seed)) {
      expect(image).not.toContain(seed);
      expect(image).not.toMatch(/href|<script|NaN|Infinity|undefined/);
    }
  }
});

test('features stay in their terrain and stand on level ground in each layout', () => {
  const pairs = new Set<string>();
  const skies = new Set<string>();
  const bodies = new Set<string>();
  for (let i = 0; i < 256; i++) {
    const seed = '0x' + i.toString(16).padStart(40, '0');
    const { terrain, feature, body, sky } = terrainOf(seed);
    if (feature === 'cactus') expect(terrain).toBe('desert');
    skies.add(sky);
    bodies.add(body);
    const pair = terrain + '/' + feature;
    if (pairs.has(pair)) continue;
    pairs.add(pair);
    const [, night] = walletPalettes[addressPalette(seed)];
    for (const layout of ['home', 'panorama', 'banner'] as const) {
      const art = landscapeSvg(seed, 'dark', layout);
      if (terrain !== 'cliffs' && pair !== 'islands/lighthouse') {
        expect(landscapeSvg(seed, 'dark', layout, undefined, 'cycle')).toBe(art);
      }
      expect(art).toContain(featureSvg(feature, night[5], night[2], `color-mix(in oklab, ${night[5]} 68%, ${night[2]})`));
      expect(art).toContain('preserveAspectRatio="xMidYMax meet"');
      // Both sides of the level ground extend beyond the sprite's feet.
      const shelf = /M(\d+) 102h(\d+)v[^"]+?H\1ZM\1 102h-\2v/.exec(art);
      expect(Number(shelf?.[2]) * 2).toBeGreaterThanOrEqual(featureSize(feature).ground * (layout === 'banner' ? .72 : 1) + 6);
      expect(art).not.toMatch(/NaN|Infinity|undefined/);
    }
  }
  expect(pairs).toEqual(new Set(Object.entries(terrains).flatMap(([name, list]) => list.map((feature) => name + '/' + feature))));
  expect(skies).toEqual(new Set(['clear', 'clouds', 'aurora', 'stars']));
  expect(bodies).toEqual(new Set(['sun', 'moon', 'crescent']));
});

test('a small picture shows the object, the land and the light of its landscape, with no id', () => {
  const seen = new Map<string, string>();
  for (let i = 0; i < 600; i++) {
    const seed = 'wallet-' + i, art = avatarSvg(seed, 'Tide');
    expect(art).not.toMatch(/ id=|url\(|NaN|undefined/);
    const { terrain, feature, body, right, peak } = terrainOf(seed);
    const place = [terrain, feature, body, right, peak % 3].join();
    expect(seen.get(place) ?? art).toBe(art);
    seen.set(place, art);
  }
  expect(new Set(seen.values()).size).toBe(seen.size);
});

test('each sky object has a round, fading glow only in landscapes', () => {
  const seen = new Set<string>();
  const glows = new Set<string>();
  for (let i = 0; i < 100 && seen.size < 3; i++) {
    const seed = 'wallet-' + i;
    const { body } = terrainOf(seed);
    if (seen.has(body)) continue;
    seen.add(body);
    expect(avatarSvg(seed)).not.toContain('<radialGradient');
    const positions = (layout: 'home' | 'panorama' | 'banner') => {
      const outer = landscapeSvg(seed, 'dark', layout).split('</svg>')[1]!;
      const glow = outer.match(/<radialGradient id="halo"[^>]*>[\s\S]*?<\/radialGradient>/)?.[0];
      expect(glow).toMatch(/<stop offset="1"[^>]*stop-opacity="0"\/>\s*<\/radialGradient>/);
      expect(outer).toContain('fill="url(#halo)"');
      glows.add(glow!);
      return Array.from(outer.matchAll(/<circle cx="([\d.]+)%" cy="([\d.]+)%" r="([\d.]+)%"/g), (match) => match.slice(1, 3));
    };
    const home = positions('home');
    expect(home.length).toBeGreaterThanOrEqual(2);
    expect(home.slice(0, 2)).toEqual(positions('panorama').slice(0, 2));
    const banner = positions('banner');
    expect(banner[0]).toEqual(banner[1]);
  }
  expect(seen.size).toBe(3);
  expect(glows.size).toBe(3);
});

test('the parts of a scene are the scene, without its sun, moon and shade', () => {
  for (const seed of [address, 'wallet-1', 'wallet-2', 'wallet-3']) {
    for (const theme of ['light', 'dark'] as const) {
      const { orb, ...parts } = landscapeLayers(seed, theme);
      const whole = landscapeSvg(seed, theme);
      // The sky fills its picture. The others do not: what is behind them shows.
      for (const [name, part] of Object.entries(parts)) {
        expect(part.includes('fill="url(#sky)"')).toBe(name === 'sky');
        expect(part).not.toContain('url(#halo)');
        expect(part).not.toContain('fill="url(#veil)"');
        // Each shape of a part is in the whole picture too, but for the light that goes on below the horizon.
        for (const [shape] of part.matchAll(/<path [^>]*>/g)) if (!shape.includes('"M0 105h')) expect(whole).toContain(shape);
      }
      // No shape of the land is in two parts.
      const shapes = [parts.hills, parts.front, parts.object].flatMap((part) => [...new Set(part.match(/<path [^>]*>/g))]);
      expect(new Set(shapes).size).toBe(shapes.length);
      // The place of the sun or the moon is the one of the whole picture.
      const [, x, y] = whole.match(/<circle cx="([\d.]+)%" cy="([\d.]+)%"/)!;
      expect(orb.x * 100).toBeCloseTo(Number(x));
      expect(orb.y * 100).toBeCloseTo(Number(y));
      expect(orb.r).toBeGreaterThan(0);
      expect(landscapeLayers(seed.toUpperCase(), theme)).toEqual({ ...parts, orb });
    }
  }
});
