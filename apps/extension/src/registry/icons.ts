/**
 * The icons of Ender's registry, inside the code of the pages. Not files of the build: the web wallet
 * would load only those of the user's tokens, and its host would see which tokens these are.
 */
import icons from './icons.json';

const URLS = new Map(Object.entries(icons).map(([key, svg]) => [key, `data:image/svg+xml,${encodeURIComponent(svg)}`]));

/** The `src` of an icon, by the key that a listing or a group has. */
export const iconUrl = (key: string): string | undefined => URLS.get(key);
