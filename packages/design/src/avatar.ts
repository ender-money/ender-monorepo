import { addressPalette, walletPalettes, type WalletPalette } from './landscape';
import type { Feature } from './sprites';
import { terrainOf } from './terrain';

// The round picture of an address: the same place as its landscape, close up and in soft shapes, which
// stay clear at 24 px where the pixels of the landscape do not.

const fill = (ink: string, d: string) => `<path fill="${ink}" d="${d}"/>`;
const line = (ink: string, width: number, d: string) => `<path fill="none" stroke="${ink}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" d="${d}"/>`;

function pine(x: number, h: number, ink: string): string {
  const at = (across: number, up: number) => `${+(x + h * across).toFixed(2)} ${+(-h * up).toFixed(2)}`;
  const side = (s: 1 | -1) => `M${at(0, 1)}C${at(.045 * s, .7)} ${at(.17 * s, .55)} ${at(.13 * s, .52)}Q${at(.3 * s, .3)} ${at(.2 * s, .27)}Q${at(.4 * s, .06)} ${at(.31 * s, 0)}H${x}Z`;
  return fill(ink, side(1) + side(-1) + `M${x - 1.6}-3h3.2V2h-3.2Z`);
}

/** Each one stands on (0, 0), about 44 high: its ink, its lit windows and a softer second tone. */
const objects: Record<Feature, (ink: string, light: string, second: string) => string> = {
  pine: (ink, _, second) => pine(-13, 27, second) + pine(12, 31, second) + pine(0, 46, ink),
  oak: (ink, _, second) => fill(ink, 'M-3 2Q-1-8-3-18H3Q1-8 4 2ZM-20-22a10 10 0 0 1 7-14 13 13 0 0 1 24-3 11 11 0 0 1 10 15 9 9 0 0 1-10 9H-12a9 9 0 0 1-8-7Z') + fill(second, 'M-14-27a9 9 0 0 1 8-10 11 11 0 0 1 12-2 9 9 0 0 1-6 8 12 12 0 0 1-14 4Z'),
  palm: (ink) => line(ink, 3.6, 'M-3 1Q-4-18 5-33') + fill(ink, 'M5-33Q-6-45-19-34-8-37 3-31ZM5-33Q-4-50-10-48-1-43 5-32ZM5-34Q12-49 24-42 13-41 6-31ZM5-33Q21-37 26-24 17-32 5-31ZM5-32Q-8-31-13-20-5-28 5-30Z'),
  tower: (ink, light) => fill(ink, 'M-10 1-8-31H8L10 1ZM-12-31V-42h5v5h4.5v-5h5v5H7v-5h5v11Z') + fill(light, 'M-3-24a3 3 0 0 1 6 0v6h-6Z'),
  lighthouse: (ink, light, second) => fill(ink, 'M-7 1-4.5-31h9L7 1ZM-7-31h14v-2.5H-7ZM-4.5-33v-7h9v7ZM-6-40q6-8 12 0Z') + fill(second, 'M-5.7-14h11.4l.6 7h-12.6ZM-4.8-26h9.6l.3 4h-10.2Z') + fill(light, 'M-2.6-39h5.2v5h-5.2Z'),
  cabin: (ink, light) => fill(ink, 'M-15 1V-15H15V1ZM-20-14-3-31q3-2.5 6 0L20-14ZM8-33h5v11H8Z') + fill(light, 'M-10-10h6.5v6.5H-10ZM3 1V-10.5h7V1Z'),
  windmill: (ink, light, second) => fill(ink, 'M-9 1-5-26q5-7 10 0L9 1Z') + fill(light, 'M-2.5 1v-6a2.5 2.5 0 0 1 5 0v6Z')
    + `<g transform="translate(0 -26) rotate(24)" stroke="${ink}" stroke-width="1.8" fill="${second}">${[0, 90, 180, 270].map((turn) => `<path transform="rotate(${turn})" d="M0 0V-19M0-6h5v-12.5H0"/>`).join('')}</g><circle cy="-26" r="2.6" fill="${ink}"/>`,
  cactus: (ink, _, second) => line(ink, 7.5, 'M0 1V-38') + line(ink, 5.6, 'M0-13H-8Q-12-13-12-17V-25M0-19H8Q12-19 12-23V-31') + line(second, 1.2, 'M-1-36V-4'),
  arch: (ink, _, second) => fill(ink, 'M-25 1C-25-22-19-40-1-41 17-41 25-24 25 1H13C13-15 9-25 0-25S-12-15-12 1Z') + line(second, 1.8, 'M-19-10Q-17-33-2-36'),
};

const horizons = {
  mountains: 'M0 27 9 13l5 7 5-5 8 12Z',
  valley: 'M0 12Q12 15 17 26H26Q32 15 40 12V30H0Z',
  islands: 'M0 27Q7 18 14 26T40 25V30H0Z',
  cliffs: 'M0 14H12L15 27H27L30 17H40V30H0Z',
  hills: 'M0 22Q10 12 20 21T40 18V30H0Z',
  desert: 'M0 26H5V14H13V26H40V30H0Z',
};

/** The object and the sun or moon keep to opposite sides, inside the round mask. The sky is the
 * picture's own background: a gradient of SVG needs an id, and many avatars share a DOM. */
export function avatarSvg(address: string, palette?: WalletPalette): string {
  const { terrain, feature, body, right, peak } = terrainOf(address);
  const [sky, haze, glow, far, trees, near] = walletPalettes[palette ?? addressPalette(address)][0];
  const x = 12 + (peak % 3), dry = terrain === 'hills' || terrain === 'desert';
  const art = (body === 'crescent'
    ? `<path transform="translate(${x} 11)" fill="#fffdf0" d="M1.6-4.4A4.7 4.7 0 1 0 4.4 1.9 4.2 4.2 0 0 1 1.6-4.4Z"/>`
    : `<circle cx="${x}" cy="11" r="4.2" fill="${body === 'sun' ? '#fff3bd' : '#ffffff'}"/>`)
    + fill(far, horizons[terrain])
    + fill(dry ? trees : `color-mix(in oklab, ${glow} 45%, ${trees})`, 'M0 26H40V40H0Z')
    + fill(near, 'M0 40V37Q7 36 12 30.5H40V40Z')
    + `<g transform="translate(26 31) scale(.5)">${objects[feature](near, '#fff3bd', `color-mix(in oklab, ${far} 62%, ${near})`)}</g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40" style="background:linear-gradient(${sky},${haze} 50%,${glow} 72%)">${right ? art : `<g transform="translate(40 0) scale(-1 1)">${art}</g>`}</svg>`;
}
