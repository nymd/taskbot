import type { AvatarColor, AvatarShape, Bot } from '@shared/types';
import { palette } from '../lib/colors';
import { Icon } from '../components/Icon';
import { iconDef } from './icons';

/** Icons offered in the Create New Bot picker, in the design's order (rows of 5/5/3). */
export const PICKER_SHAPES: AvatarShape[] = ['blob', 'cloud', 'square', 'sparkle', 'clover', 'heart', 'flower', 'teardrop', 'tablet', 'wedge', 'house', 'star', 'hex'];

interface Props {
  shape: AvatarShape | string;
  color: AvatarColor | string;
  /** Slot size in px. The icon circle fills the slot. */
  size: number;
  star?: boolean;
  /** Selected-icon ring. */
  ring?: boolean;
  className?: string;
  title?: string;
}

export function BotAvatar({ shape, color, size, star, ring, className, title }: Props) {
  const icon = iconDef(shape);
  const fill = palette(color).fill;
  const stroke = color === 'black' ? 'var(--color-text-primary)' : fill;
  const iconSize = size * 0.55;
  return (
    <span className={`bot-avatar ${className ?? ''}`} style={{ width: size, height: size, color: stroke, borderRadius: '50%', background: `color-mix(in srgb, ${fill} 16%, transparent)`, boxShadow: ring ? '0 0 0 2px var(--color-bg-tertiary), 0 0 0 3.5px var(--color-text-secondary)' : undefined }} title={title} role="img" aria-label={title}>
      <svg width={iconSize} height={iconSize} viewBox="0 0 24 24" fill="none" stroke={stroke} strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" style={{ position: 'absolute', left: '50%', top: '50%', transform: 'translate(-50%, -50%)' }} aria-hidden>
        {icon.paths?.map((d, i) => <path key={i} d={d} />)}
        {icon.circles?.map((c, i) => <circle key={i} cx={c.cx} cy={c.cy} r={c.r} />)}
      </svg>
      {star && (
        <span className="bot-avatar__star" style={{ width: size * 0.2667, height: size * 0.2667 }}>
          <Icon name="star" size={size * 0.1333} color="#FFFFFF" />
        </span>
      )}
    </span>
  );
}

export function BotAvatarFor({ bot, size, star, className }: { bot: Pick<Bot, 'avatarShape' | 'avatarColor' | 'name'> & { isPrimary?: boolean }; size: number; star?: boolean; className?: string }) {
  return <BotAvatar shape={bot.avatarShape} color={bot.avatarColor} size={size} star={star} className={className} title={bot.name} />;
}
