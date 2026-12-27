/**
 * The icons of Ender's registry, inside the code of the pages. Not files of the build: the web wallet
 * would load only those of the user's tokens and networks, and its host would see which ones these are.
 */
import icons from './icons.json';
import { networks } from './registry.json';

const URLS = new Map(Object.entries(icons).map(([key, svg]) => [key, `data:image/svg+xml,${encodeURIComponent(svg)}`]));

/** The `src` of an icon, by the key that a listing or a group has. */
export const iconUrl = (key: string): string | undefined => URLS.get(key);

const NETWORKS = new Map(Object.entries(networks));

/** The `src` of a network's icon. Only its chain ID names it: any network can call itself "Ethereum". */
export const networkIconUrl = (chainId: number): string | undefined => iconUrl(NETWORKS.get(String(chainId)) ?? '');
