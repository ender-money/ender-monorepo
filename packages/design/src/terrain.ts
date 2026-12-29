import { pictureSeed } from './pictureSeed';
import type { Feature } from './sprites';

export const terrains = {
  mountains: ['pine', 'tower', 'cabin'],
  islands: ['palm', 'lighthouse'],
  valley: ['pine', 'cabin', 'windmill'],
  cliffs: ['lighthouse', 'arch', 'tower'],
  hills: ['oak', 'windmill', 'cabin'],
  desert: ['cactus', 'arch'],
} as const satisfies Record<string, readonly Feature[]>;

const terrainNames = Object.keys(terrains) as (keyof typeof terrains)[];
const skies = ['clear', 'stars', 'clouds', 'aurora'] as const;
const bodies = ['sun', 'crescent', 'moon'] as const;

/** Keep artwork choices independent of the palette and the number of pixels drawn. */
export function terrainOf(address: string) {
  const key = address.trim().toLowerCase();
  const pick = <T>(name: string, list: readonly T[]): T => list[pictureSeed(name + ':' + key) % list.length]!;
  const terrain = pick('region', terrainNames);
  const feature = pick<Feature>('feature', terrains[terrain]);
  // Preserve the original four-way assignment. Only the retired fourth slot
  // is redistributed among the three remaining bodies.
  const bodySeed = pictureSeed('body:' + key);
  const body = bodies[bodySeed % 4] ?? bodies[bodySeed % bodies.length]!;
  const seed = pictureSeed(key);
  return {
    terrain, feature, sky: pick('sky', skies), body,
    right: Boolean(seed & 8), peak: (seed >>> 4) % 6, height: (seed >>> 8) % 5, radius: (seed >>> 12) % 3,
  };
}
