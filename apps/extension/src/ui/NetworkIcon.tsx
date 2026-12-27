import { networkIconUrl } from '../registry/icons';

type Chain = { chainId: number; name: string };

/** A network's icon in Ender's registry, or its first letter for a network that is not there. Never an image that a directory of networks gives. */
export const NetworkIcon = ({ network: { chainId, name }, size = 36 }: { network: Chain; size?: number }) => {
  const icon = networkIconUrl(chainId);
  return (
    <span
      className="network-icon"
      aria-hidden="true"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.44), background: icon ? undefined : `hsl(${(chainId * 137.508) % 360} 38% 34%)` }}
      data-initial={icon ? undefined : (Array.from(name.trim())[0]?.toUpperCase() ?? '?')}
    >
      {icon && <img src={icon} alt="" />}
    </span>
  );
};
