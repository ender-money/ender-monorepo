import { pictureSeed } from './pictureSeed';
import { featureSize, featureSvg } from './sprites';
import { terrainOf } from './terrain';
import type { ThemeName } from './tokens';

// Sky, haze, horizon, distant ridge, trees, foreground. Night preserves each
// landscape's hue and silhouette. The miniature keeps its bright colours in both themes.
export const walletPalettes = {
  Iris: [['#978fff','#f3b2df','#ffce92','#ae72a7','#784796','#3e2965'], ['#191936','#584381','#f99ca3','#734779','#493565','#1b1737']],
  Lagoon: [['#69c4e9','#a4e6da','#fff6ba','#5bb9b8','#34768f','#173555'], ['#091d32','#165674','#60e9cd','#237882','#114855','#0a202d']],
  Ember: [['#ff927d','#ffc695','#ffedac','#dd846a','#a14860','#51293f'], ['#28172e','#853a56','#ffab69','#a65353','#653044','#30182f']],
  Periwinkle: [['#82aaff','#c1d9ff','#ffd8ed','#878cd9','#5765b3','#282953'], ['#101738','#343f89','#edaffc','#5553ab','#333778','#161a40']],
  Forest: [['#86d6bb','#d0eea1','#ffe492','#7bb897','#317970','#123c43'], ['#0a2226','#165349','#a2ef93','#377d61','#165448','#09262c']],
  Orchid: [['#cf8bf7','#ffabbb','#ffe19d','#c16084','#8b4771','#492657'], ['#241535','#733979','#ff91a6','#944782','#4b285a','#231635']],
  Dusk: [['#6fa9e9','#ffb7aa','#ffe886','#aa83a2','#6e527e','#352c55'], ['#131c36','#3c527c','#ffa36e','#735072','#41395b','#171b36']],
  Tide: [['#58c5d8','#99f3e1','#fff1e5','#7794bc','#3b6090','#15294d'], ['#0e2037','#194c75','#61d8ff','#3076a8','#1b4775','#0b1932']],
} as const;

export type WalletPalette = keyof typeof walletPalettes;
// Keep this order stable so releases preserve existing address colours.
export const paletteNames = Object.keys(walletPalettes) as readonly WalletPalette[];
export const addressPalette = (address: string): WalletPalette =>
  paletteNames[pictureSeed(address.trim().toLowerCase()) % paletteNames.length]!;

/** Visual cues only. Different addresses can share a picture. Keep the address text visible. */
function scene(address: string, palette?: WalletPalette) {
  const key = address.trim().toLowerCase();
  const colours = walletPalettes[palette ?? addressPalette(key)];
  let state = pictureSeed('terrain:' + key);
  const roll = (n: number) => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return Math.floor((state / 4294967296) * n);
  };
  return { colours, roll };
}

const svg = (width: number, height: number, body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" shape-rendering="crispEdges">${body}</svg>`;

const path = (ink: string, d: string) => `<path fill="${ink}" d="${d}"/>`;
const rect = (ink: string, x: number, y: number, w: number, h: number) => path(ink, `M${x} ${y}h${w}v${h}H${x}Z`);

// One fixed path per colour index. Four stepped intervals give twelve phases
// around the loop. The unanimated group has the original still's fill.
const tidePhases = 12;
const tideStepMs = 250;
const indexedPaths = (bands: string[], stepMs: number) => bands.map((d, i) =>
  `<path style="animation-delay:-${i * stepMs}ms" d="${d}"/>`).join('');

function lighthouseRipples(bands: string[], glow: string, water: string) {
  return `<style>
    @keyframes tide {
      0%,100% { fill:color-mix(in srgb, ${glow} 55%, ${water}) }
      25%,75% { fill:${glow} }
      50% { fill:color-mix(in srgb, ${glow} 40%, white) }
    }
    @media (prefers-reduced-motion: no-preference) {
      .ripples path { animation:tide ${tidePhases * tideStepMs}ms steps(${tidePhases / 4}, end) infinite }
    }
  </style><g class="ripples" fill="${glow}" opacity=".68">${indexedPaths(bands, tideStepMs)}</g>`;
}

// Decreasing indices send the bright colour down each stream, then out from
// the point of impact. The underlying still also covers non-animating viewers.
function waterfallCycle(x: number, glow: string, water: string) {
  const streams: string[] = Array(12).fill('');
  const foam: string[] = Array(8).fill('');
  const dropMs = 100, foamMs = 200;
  // Offset, width and starting phase of each ribbon in the nine-pixel fall.
  for (const [left, width, phase] of [[-3, 2, 0], [-1, 1, 4], [1, 1, 8], [3, 1, 2]] as const) {
    for (let row = 0; row < 18; row++) {
      const index = (phase + 2 * streams.length - row) % streams.length;
      streams[index] += `M${left} ${row}h${width}v1h-${width}Z`;
    }
  }
  for (const side of [-1, 1]) {
    for (let distance = 1; distance <= 9; distance++) {
      const index = (side + 2 * foam.length - distance) % foam.length;
      const y = distance <= 3 ? 18 : distance <= 6 ? 19 : 20;
      foam[index] += `M${side * distance} ${y}h1v${distance > 6 || distance % 3 === 0 ? 1 : 2}h-1Z`;
    }
  }
  return `<style>
    @keyframes cascade {
      0%,100% { fill:color-mix(in srgb, ${glow} 64%, ${water}) }
      25%,75% { fill:${glow} }
      50% { fill:white }
    }
    @media (prefers-reduced-motion: no-preference) {
      .waterfall { opacity:.78 }
      .streams path { animation:cascade ${streams.length * dropMs}ms steps(3,end) infinite }
      .foam path { animation:cascade ${foam.length * foamMs}ms steps(2,end) infinite }
    }
  </style><g class="waterfall" transform="translate(${x} 84)" opacity="0">
    <g class="streams">${indexedPaths(streams, dropMs)}</g>
    <g class="foam">${indexedPaths(foam, foamMs)}</g>
  </g>`;
}

// Spread is measured in disc radii.
const skyLight = {
  crescent: { colour: '#dce8ff', spread: 3.6, stops: [[0, .23], [.28, .16], [.6, .065]] },
  moon: { colour: '#e4f3ff', spread: 4.2, stops: [[0, .38], [.24, .25], [.56, .09]] },
  sun: { colour: '#ffcd77', spread: 4.6, stops: [[0, .65], [.22, .49], [.52, .19]] },
} as const;

type Layout = 'home' | 'banner' | 'panorama' | 'lock';

/** The scene is shared by the address cover and both widths of the Home header.
 * Keep the lock screen independent of the address, even when a palette is saved. */
export function landscapeSvg(address: string, theme: ThemeName, layout: Layout = 'home', palette?: WalletPalette, motion: 'still' | 'cycle' = 'still'): string {
  return draw(address, theme, layout, palette, motion, true).whole;
}

/** The same scene in parts, for a page that moves them and has its own sun or moon. Each part is a picture of the same
 * size, from the back to the front: the sky, the hills, the water or the dunes, and the object. Nothing else is in them:
 * no sun, no moon, no shade for texts. `orb`: the centre of the scene's own sun or moon, in parts of the picture's width
 * and height, and its radius, in parts of the diagonal. */
export function landscapeLayers(address: string, theme: ThemeName, layout: 'home' | 'panorama' = 'home', palette?: WalletPalette) {
  const { sky, hills, front, object, orb } = draw(address, theme, layout, palette, 'still', false);
  return { sky, hills, front, object, orb };
}

/** `veil`: the shade at the left, below the texts of Home. */
function draw(address: string, theme: ThemeName, layout: Layout, palette: WalletPalette | undefined, motion: 'still' | 'cycle', veil: boolean) {
  const lock = layout === 'lock';
  const key = lock ? 'Ender valley' : address.trim().toLowerCase();
  const { colours, roll } = scene(key, palette);
  const { terrain, feature, body: celestial, sky: weather, right, height, peak, radius } = terrainOf(key);
  const day = theme === 'light';
  const [sky, haze, glow, far, trees, near] = colours[day ? 0 : 1];
  const banner = layout === 'banner';
  const scale = layout === 'panorama' || lock ? 2 : 1;
  const width = 180 * scale;
  const x = (banner ? (right ? 48 : 122) : 108) + peak * 3;
  const y = banner ? 43 + height * 2 : 26 + height * 3;
  const r = radius + (banner ? 4 : 8);
  // The balance and Endy occupy the edges of the Home header. Keep the feature
  // between them. In a shallow banner there's room to spread the composition.
  const focus = banner ? (right ? 132 : 48) : layout === 'panorama' ? (right ? 114 : 79) : 96;
  // A banner is shallow, so its objects are smaller. The level ground goes three pixels past either foot.
  const size = featureSize(feature), shrink = banner ? .72 : 1;
  const ledge = Math.ceil(size.ground * shrink / 2) + 3;
  const shore = focus + (right ? -1 : 1) * Math.max(18 + peak * 2, (ledge + 9) / scale);
  const defs = `<defs>
    <linearGradient id="sky" x2="0" y2="1">
      <stop stop-color="${sky}"/><stop offset=".52" stop-color="${haze}"/><stop offset=".83" stop-color="${glow}"/>
    </linearGradient>
    <linearGradient id="veil">
      <stop stop-color="${day ? '#f9f8ff' : '#08131d'}" stop-opacity="${day ? .68 : .91}"/>
      <stop offset=".78" stop-color="${day ? '#fffcf8' : '#0a1323'}" stop-opacity="${day ? .22 : .12}"/>
    </linearGradient>
    <linearGradient id="lake" x2="0" y2="1"><stop stop-color="${lock && !day ? far : glow}"/><stop offset="1" stop-color="${lock ? near : trees}"/></linearGradient>
  </defs>
  `;
  let body = `${defs}<path fill="url(#sky)" d="M0 0H${width}V106H0Z"/>`;
  // The full-window sky has its own sun or moon, sized independently of the window.
  if (!lock) {
    if (weather === 'aurora') {
      // Thin stepped curtains that brighten towards the lower edge.
      body += `<defs><linearGradient id="rays" x2="0" y2="1"><stop stop-color="${glow}" stop-opacity="0"/><stop offset="1" stop-color="${glow}" stop-opacity=".32"/></linearGradient></defs>`;
      let rays = '';
      for (let a = 0; a < width; a += 2) {
        const top = Math.round(25 + 13 * Math.sin(a / scale / 20 + peak) + 5 * Math.sin(a / scale / 8));
        rays += `M${a} 0h2v${top + roll(4)}h-2Z`;
      }
      body += `<path fill="url(#rays)" d="${rays}"/>`;
    }
    if (weather === 'clouds') {
      let clouds = '';
      for (let i = 0; i < 6; i++) {
        const a = roll(width), b = 12 + roll(53);
        clouds += `M${a} ${b}h6v-2h4v-3h9v2h3v2h7v2h4v1H${a}Z`;
      }
      body += `<path fill="${day ? '#ffffff' : haze}" opacity=".55" d="${clouds}"/>`;
    }
  }
  if (!lock && veil) body += `<path fill="url(#veil)" d="M0 0H${width}V106H0Z"/>`;
  // The seed gives more places than the sky needs. The first ones that are free stay: at most 15, far
  // from each other, and none behind the texts, the edges or the moon.
  const rolls = lock ? 200 : weather === 'stars' ? 100 : weather === 'aurora' ? 36 : 0;
  const most = lock || weather === 'stars' ? 15 : 6;
  const places = Array.from({ length: rolls }, () => [roll(width), roll(78)] as const);
  const free = (a: number, b: number) => {
    if (a < 3 || a > width - 3 || b < 2 || b > (lock ? 54 : 60)) return false;
    if (!lock && Math.hypot(a - x * scale, b - y) < r + 9) return false;
    const u = a / scale;
    if (layout === 'home') return !(u < 12 || u > 168 || (u < 100 && b > 27) || (u < 72 && b > 5 && b < 27) || (u > 142 && b > 3 && b < 29));
    return layout !== 'panorama' || u > 72 || b < 27;
  };
  const stars: (readonly [number, number])[] = [];
  for (const gap of lock ? [34, 26, 20] : [22, 17, 13]) {
    for (const [a, b] of places) {
      if (stars.length < most && free(a, b) && stars.every(([c, d]) => Math.hypot(a - c, (b - d) * 1.3) >= gap)) stars.push([a, b]);
    }
  }
  stars.forEach(([a, b], i) => {
    body += `<path fill="#fff" opacity="${i % 3 ? (day ? .75 : .6) : .95}" d="M${a} ${b}h1v1h-1Z"/>`;
  });
  for (let i = 0; i < 9; i++) {
    const a = lock ? roll(width) : banner ? roll(165) : (98 + roll(75)) * scale;
    const b = 48 + roll(29);
    const length = 9 + roll(19);
    body += `<path fill="${glow}" opacity=".32" d="M${a} ${b}h${length}v1H${a}ZM${a + 4} ${b - 1}h${length - 8}v1H${a + 4}Z"/>`;
  }
  const horizon = body.length;
  // Heights use the same 180-column coordinates for all three layouts.
  function ridge(ink: string, baseline: number, altitude: (column: number) => number, rough = true) {
    let d = 'M0 ' + baseline;
    for (let a = 0; a < width; a += 2) d += 'V' + Math.round(altitude(a / scale) + (rough ? roll(3) - 1 : 0)) + 'h2';
    body += path(ink, d + 'V' + baseline + 'Z');
  }
  if (lock) {
    // A constant valley keeps the unlock card clear of identifying features.
    const slope = .42 + roll(45) / 100;
    const twin = 128 + roll(47);
    body += '<g opacity=".62">';
    ridge(far, 105, (a) => 72 + 8 * Math.sin(a / 10.5) + 4 * Math.sin(a / 3.5) + 1.5 * Math.cos(a / 1.5));
    body += '</g>';
    ridge(far, 105, (a) => 95 - Math.max(0, 19 - Math.abs(a - 35) * slope, 18 - Math.abs(a - twin) * .48) + 3 * Math.sin(a / 3.5));
    ridge(trees, 105, (a) => 95 + 5 * Math.sin((2 * a + 35) / 14) - Math.abs(a - 90) * .085);
  } else {
    const mountain = (a: number) => Math.min(96, 65 + Math.abs(a - shore) * .96, 74 + Math.abs(a - 36) * .67, 71 + Math.abs(a - 151) * .78);
    const mesa = (a: number, centre: number, w: number) => Math.max(0, Math.abs(a - centre) - w);
    const distant = {
      mountains: mountain,
      valley: (a: number) => 92 - Math.abs(a - shore) * .24 + 4 * Math.sin(a / 6 + peak),
      hills: (a: number) => 87 + 8 * Math.cos((a - focus) / 13) + 3 * Math.sin(a / 9),
      islands: (a: number) => Math.min(103, 83 + Math.abs(a - (30 + peak * 4)) * .76, 76 + Math.abs(a - 147) * .81),
      cliffs: (a: number) => 77 + Math.min(21, mesa(a, shore, 13) * 4, mesa(a, 158, 18) * 5, mesa(a, 10, 21) * 4),
      desert: (a: number) => Math.min(99, 69 + mesa(a, shore, 6) * 4, 81 + mesa(a, shore, 11) * 1.8, 78 + mesa(a, 148, 10) * 4, 81 + mesa(a, 26, 14) * 4),
    };
    const smooth = terrain === 'hills' || terrain === 'desert';
    ridge(far, 105, distant[terrain], !smooth);
    if (terrain === 'mountains') {
      let caps = '';
      for (let i = 0; i < width; i += 2) {
        const h = Math.round(mountain(i / scale));
        if (h < 80) caps += `M${i} ${h}h2V${79 + roll(4)}h-2Z`;
      }
      body += `<path fill="#fffbe7" opacity=".73" d="${caps}"/>`;
    }
    ridge(trees, smooth ? 132 : 105, (a) => {
      if (terrain === 'islands') return Math.min(104, 93 + Math.abs(a - 14) * .45, 94 + Math.abs(a - 161) * .46);
      if (terrain === 'desert') return 99 + 7 * Math.sin((a - shore) / 19);
      if (terrain === 'cliffs') return 100 - Math.max(0, 16 - mesa(a, shore, 16) * 5, 18 - mesa(a, 4, 23) * 4);
      return 97 + 5 * Math.cos((a - focus) / 13) - Math.abs(a - focus) * .086;
    }, !smooth);
  }
  const waterline = body.length;
  const inlet = lock ? 90 : shore;
  const dry = !lock && (terrain === 'desert' || terrain === 'hills');
  if (dry) {
    // Gently lit edges on two overlapping dunes or meadows.
    const crest = (a: number) => 106 + 7 * Math.sin((a - focus) / 19);
    body += '<g opacity=".56">';
    ridge(glow, 132, crest, false);
    ridge(far, 132, (a) => crest(a) + 2, false);
    body += '</g>';
    ridge(trees, 132, (a) => 113 + 9 * Math.sin((a - focus) / 26 + 2), false);
  } else {
    body += rect('url(#lake)', 0, 101, width, 31);
    if (!lock && terrain === 'cliffs') {
      const fall = shore * scale;
      body += rect(glow, fall - 4, 83, 9, 21) + rect(glow, fall - 9, 103, 19, 2);
      body += `<g fill="#fff" opacity=".6"><path d="M${fall - 3} 84h2v13h-2ZM${fall + 1} 88h1v14h-1ZM${fall - 6} 102h13v2h-13Z"/></g>`;
      if (motion === 'cycle') body += waterfallCycle(fall, glow, trees);
    }
    const cycle = motion === 'cycle' && !lock && terrain === 'islands' && feature === 'lighthouse';
    const bands: string[] = Array(cycle ? tidePhases : 1).fill('');
    const spread = terrain === 'islands' && !lock ? 90 : 41;
    for (let i = 0; i < 52 * scale; i++) {
      const a = (inlet - spread) * scale + roll(2 * spread * scale);
      const row = roll(25);
      const end = a + 2 + roll(8);
      // Stagger adjacent rows and let the highlights travel along each streak.
      // Splitting a run consumes no extra randomness from the landscape seed.
      for (let left = a; left < end;) {
        const edge = cycle ? Math.min(left + 3, end) : end;
        const index = cycle ? tidePhases - 1 - (Math.floor(left / 3) + row * 5) % tidePhases : 0;
        bands[index] += `M${left} ${101 + row}h${edge - left}v1H${left}Z`;
        left = edge;
      }
    }
    body += cycle ? lighthouseRipples(bands, glow, trees) : `<path fill="${glow}" opacity=".68" d="${bands[0]}"/>`;
  }
  function bank(a: number) {
    if (lock) return 125 - Math.abs(a - 90) * .28;
    if (dry) return 117 + 10 * Math.sin((a - focus) / 20);
    if (terrain === 'islands') return 129 - Math.max(0, 18 - a, a - 159);
    if (terrain === 'valley') return 107 + 19 * Math.exp(-(((a - inlet) / 16) ** 2)) - Math.abs(a - inlet) * .09;
    return 125 - Math.abs(a - inlet) * .28;
  }
  ridge(near, 132, bank, !dry);
  if (lock || terrain === 'mountains' || terrain === 'valley') {
    for (let a = 0; a < width; a += lock ? 6 : 3) {
      const u = a / scale;
      if (Math.abs(u - inlet) < 23 || (!lock && Math.abs(u - focus) < 16)) continue;
      const h = lock ? 5 + roll(9) + Math.floor(Math.max(0, Math.abs(a - 180) - 100) / 9)
        : 3 + roll(7) + Math.floor(Math.max(0, Math.abs(u - 90) - 60) * .43);
      const top = Math.round(bank(u)) - h;
      let pine = `M${a} ${top}h1v${h + 3}h-1Z`;
      for (let j = 2; j < h; j += lock ? 2 : 3) {
        const span = Math.floor(j / 3) + 1;
        pine += `M${a - span} ${top + j}h${2 * span + 1}v${h + 3 - j}H${a - span}Z`;
      }
      body += path(near, pine);
    }
  }
  if (lock) return { whole: svg(width, 132, body), sky: '', hills: '', front: '', object: '', orb: { x: 0, y: 0, r: 0 } };
  // Step down from the flat shelf into the bank. The island stops at the waterline.
  const centre = focus * scale;
  const slope = terrain === 'islands'
    ? 'v1h3v2h4v2h3v2h5v2h3v2'
    : 'v2h4v2h2v3h4v3h2v2h4v4h2v3h4v5h3v6';
  const half = `M${centre} 102h${ledge}${slope}H${centre}Z`;
  body += path(near, half + half.replaceAll('h', 'h-'));
  if (terrain === 'islands') {
    body += `<path opacity=".55" fill="${trees}" d="M${focus * scale - 17} 114h34v1h-34ZM${focus * scale - 10} 116h19v1h-19ZM${focus * scale - 4} 118h7v1h-7Z"/>`;
  }
  const terrainSvg = svg(width, 132, body);
  // Draw the sprite and the disc in the unstretched viewport. The terrain can
  // span any panel width while the pixel grid and sun stay square and round.
  const diagonal = Math.hypot(width, banner ? width / 3 : 132) / Math.SQRT2;
  const disc = (size: number, shift = 0, rise = 0) => `<circle cx="${100 * (x + shift / scale) / 180}%" cy="${100 * y / 132 + 100 * rise / (banner ? 60 : 132)}%" r="${100 * size / diagonal}%"`;
  const light = celestial === 'moon' ? '#faffff' : '#fff9d1';
  const halo = skyLight[celestial];
  // A cooler sky keeps the pale moons visible against the daytime haze.
  const colour = day && celestial !== 'sun' ? '#6277c4' : halo.colour;
  // Bias the brightest point towards the lit side of the crescent.
  const focusPoint = celestial === 'crescent' ? ' fx="44%" fy="55%"' : '';
  let orb = `<defs><radialGradient id="halo"${focusPoint}>
    ${halo.stops.map(([offset, opacity]) => `<stop offset="${offset}" stop-color="${colour}" stop-opacity="${opacity}"/>`).join('')}
    <stop offset="1" stop-color="${colour}" stop-opacity="0"/>
  </radialGradient></defs>${disc(r * halo.spread)} fill="url(#halo)"/>`;
  if (celestial === 'crescent') {
    orb += `<mask id="phase">${disc(r)} fill="white"/>${disc(r, 4, -3)} fill="black"/></mask>`;
    orb += `<rect width="100%" height="100%" fill="${light}" mask="url(#phase)"/>`;
  } else {
    orb += disc(r) + ` fill="${light}"/>`;
    if (celestial === 'moon') orb += disc(2, -3, 2) + ` fill="${haze}" opacity=".5"/>` + disc(1, 2, -3) + ` fill="${haze}" opacity=".55"/>`;
  }
  const sprite = featureSvg(feature, near, glow, `color-mix(in oklab, ${near} 68%, ${day ? far : glow})`);
  const wide = size.width * shrink / scale, high = size.height * shrink / (banner ? 60 : 132);
  const object = `<svg x="${100 * (focus - wide / 2) / 180}%" y="${100 * (103 / 132 - high)}%" width="${100 * wide / 180}%" height="${100 * high}%" viewBox="0 0 ${size.columns} ${size.rows}" preserveAspectRatio="xMidYMax meet">${right ? sprite : `<g transform="translate(${size.columns} 0) scale(-1 1)">${sprite}</g>`}</svg>`;
  const frame = (inside: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" shape-rendering="crispEdges">
    ${inside}
  </svg>`;
  return {
    whole: frame(`${terrainSvg}\n    ${orb}\n    ${object}`),
    // Below the horizon the sky goes on, for the time when the land is away.
    sky: svg(width, 132, body.slice(0, horizon) + rect(glow, 0, 105, width, 27)),
    hills: svg(width, 132, defs + body.slice(horizon, waterline)),
    front: svg(width, 132, defs + body.slice(waterline)),
    object: frame(object),
    orb: { x: x / 180, y: y / 132, r: r / Math.hypot(width, 132) },
  };
}
