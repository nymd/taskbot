import type { CSSProperties } from 'react';

/** Simple 24x24 line icons for channels: stroke currentColor, 1.75 wide, round caps and joins. */
const PATHS = {
  checkbox: 'M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6Zm4.5 8 2.5 2.5L16 9',
  calendar: 'M7 3v3M17 3v3M4.5 6h15A1.5 1.5 0 0 1 21 7.5v11A1.5 1.5 0 0 1 19.5 20h-15A1.5 1.5 0 0 1 3 18.5v-11A1.5 1.5 0 0 1 4.5 6Zm0 5h15',
  mail: 'M4 6h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1Zm-.5 1.5L12 13l8.5-5.5',
  dollar: 'M12 3v18M16 6.5c-.9-1-2.4-1.5-4-1.5-2.5 0-4.5 1.3-4.5 3.2 0 4.4 9 2.6 9 7 0 1.9-2 3.3-4.5 3.3-1.8 0-3.4-.6-4.4-1.7',
  chart: 'M4 4v16h16M8.5 16v-5m4 5V8m4 8v-3',
  globe: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm-9 9h18M12 3c2.5 2.4 3.8 5.4 3.8 9s-1.3 6.6-3.8 9c-2.5-2.4-3.8-5.4-3.8-9s1.3-6.6 3.8-9Z',
  pin: 'M12 21s-6.5-5.5-6.5-10.5a6.5 6.5 0 1 1 13 0C18.5 15.5 12 21 12 21Zm0-8.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z',
  home: 'M4 11l8-7 8 7M6 9.5V20h12V9.5M10 20v-6h4v6',
  box: 'M12 3 4 7v10l8 4 8-4V7l-8-4Zm0 0v8m8-4-8 4-8-4m8 4v10',
  play: 'M8.5 5.5v13a1 1 0 0 0 1.5.87l11-6.5a1 1 0 0 0 0-1.74l-11-6.5A1 1 0 0 0 8.5 5.5Z',
  folder: 'M3.5 7A2.5 2.5 0 0 1 6 4.5h3.6a2 2 0 0 1 1.5.7l1 1.3H18A2.5 2.5 0 0 1 20.5 9v8A2.5 2.5 0 0 1 18 19.5H6A2.5 2.5 0 0 1 3.5 17V7Z',
  pencil: 'M4 20l1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L8 19l-4 1ZM14.5 6.5l3 3',
  search: 'M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Zm4.9 11.4L20 20',
  heart: 'M12 20s-8-4.7-8-10a4.5 4.5 0 0 1 8-2.8A4.5 4.5 0 0 1 20 10c0 5.3-8 10-8 10Z',
  people: 'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Zm-6 9v-1.5A4.5 4.5 0 0 1 7.5 14h3a4.5 4.5 0 0 1 4.5 4.5V20M16 4.6a3.5 3.5 0 0 1 0 6.8m2 2.7a4.5 4.5 0 0 1 3 4.4V20',
  briefcase: 'M9 6.5V5A1.5 1.5 0 0 1 10.5 3.5h3A1.5 1.5 0 0 1 15 5v1.5M4 8.5h16a1 1 0 0 1 1 1V19a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9.5a1 1 0 0 1 1-1Zm0 5h16',
  book: 'M12 6.5C10.4 5 8.2 4.5 5.5 4.5A1.5 1.5 0 0 0 4 6v11.5A1.5 1.5 0 0 0 5.5 19c2.7 0 4.9.5 6.5 2 1.6-1.5 3.8-2 6.5-2a1.5 1.5 0 0 0 1.5-1.5V6a1.5 1.5 0 0 0-1.5-1.5c-2.7 0-4.9.5-6.5 2Zm0 0V21',
  plane: 'M10.5 13.5 3 11l1.5-1.5 6 .5 4.5-4.5c.8-.8 2.2-.8 3 0s.8 2.2 0 3L13.5 13l.5 6-1.5 1.5-2.5-7.5Z',
  car: 'M5 11.5 6.5 7A2 2 0 0 1 8.4 5.5h7.2A2 2 0 0 1 17.5 7L19 11.5M4 11.5h16a1 1 0 0 1 1 1V17h-2.5m-13 0H3v-4.5a1 1 0 0 1 1-1Zm3.5 0a1.75 1.75 0 1 0 0 3.5 1.75 1.75 0 0 0 0-3.5Zm9 0a1.75 1.75 0 1 0 0 3.5 1.75 1.75 0 0 0 0-3.5ZM6.5 17h11',
  food: 'M7 3v7a2 2 0 0 0 2 2v9M7 3v4m3-4v4m3-4v4m-3 7h2a2 2 0 0 0 2-2V3m-2 18v-9',
  bag: 'M6 8h12l1.2 11a1.5 1.5 0 0 1-1.5 1.7H6.3A1.5 1.5 0 0 1 4.8 19L6 8Zm3 2V6.5a3 3 0 0 1 6 0V10',
  gift: 'M4 11h16v9a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-9Zm-.5-5h17v5h-17V6ZM12 6v15M12 6S10.5 3 8.5 3a2 2 0 0 0 0 4h3.5Zm0 0s1.5-3 3.5-3a2 2 0 0 1 0 4H12Z',
  plant: 'M12 13v8M12 13c0-4 2.5-7 7-7 0 4-2.5 7-7 7Zm0 0c0-4-2.5-7-7-7 0 4 2.5 7 7 7Zm-5 8h10',
  music: 'M9 18.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Zm0-5V6l11-2v11.5a2.5 2.5 0 1 0 0-5',
  palette: 'M12 3a9 9 0 1 0 0 18c1.4 0 2-.9 2-1.8 0-.9-.6-1.4-.6-2.2 0-1 .8-1.5 2-1.5H17a4.5 4.5 0 0 0 4-4.5C21 6.4 17 3 12 3Zm-5 8.5h.01M9.5 8h.01M14 7h.01',
  bolt: 'M13 3 5 13.5h5L10.5 21l8.5-11h-5.5L13 3Z',
  megaphone: 'M4 10v4a1 1 0 0 0 1 1h2l9 4.5v-15L7 9H5a1 1 0 0 0-1 1Zm4 5 .8 4.2a1.5 1.5 0 0 0 1.5 1.3h.4M19 9.5a3.5 3.5 0 0 1 0 5',
  stethoscope: 'M6 3v5a4 4 0 0 0 8 0V3M6 3H4.5m1.5 0h1.5M12.5 3H11m1.5 0h1.5M10 12v3a5 5 0 0 0 10 0v-2.5m0 0a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z',
  scale: 'M12 4v17m-4 0h8M6.5 20 12 5l5.5 15M6.5 7 3.5 13a3.2 3.2 0 0 0 6 0L6.5 7Zm11 0-3 6a3.2 3.2 0 0 0 6 0l-3-6ZM8.5 6.2 12 5l3.5 1.2',
  camera: 'M4 8.5A1.5 1.5 0 0 1 5.5 7h2L9 4.5h6L16.5 7h2A1.5 1.5 0 0 1 20 8.5v9A1.5 1.5 0 0 1 18.5 19h-13A1.5 1.5 0 0 1 4 17.5v-9Zm8 2.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z',
  code: 'M8.5 7 4 12l4.5 5M15.5 7l4.5 5-4.5 5M13.5 4.5l-3 15',
} as const;

export type ChannelIconName = keyof typeof PATHS;

/** The icon grid order in the New channel dialog (8 per row). */
export const CHANNEL_ICONS: ChannelIconName[] = [
  'checkbox', 'calendar', 'mail', 'dollar', 'chart', 'globe', 'pin', 'home',
  'box', 'play', 'folder', 'pencil', 'search', 'heart', 'people', 'briefcase',
  'book', 'plane', 'car', 'food', 'bag', 'gift', 'plant', 'music',
  'palette', 'bolt', 'megaphone', 'stethoscope', 'scale', 'camera', 'code',
];

export type ChannelColor = 'pink' | 'blush' | 'sand' | 'orange' | 'amber' | 'green' | 'teal' | 'slate' | 'blue' | 'violet';

/** Channel accent colors. Each key maps to a hex used for the icon and its tinted circle. */
export const CHANNEL_COLORS: Record<ChannelColor, string> = {
  pink: '#F93498',
  blush: '#FB7E9A',
  sand: '#D9A05B',
  orange: '#F26B3A',
  amber: '#F5A623',
  green: '#14C16F',
  teal: '#13B7A2',
  slate: '#7A8CA3',
  blue: '#1E86FC',
  violet: '#8F59F9',
};

export const CHANNEL_COLOR_ORDER: ChannelColor[] = ['pink', 'blush', 'sand', 'orange', 'amber', 'green', 'teal', 'slate', 'blue', 'violet'];

const FALLBACK_ICON: ChannelIconName = 'checkbox';
const FALLBACK_COLOR: ChannelColor = 'blue';

/** A channel icon drawn in `color`: inside a circle tinted at 16%, or bare when `bare` is set. */
export function ChannelIcon({ icon, color, size = 20, bare = false }: { icon: string; color: string; size?: number; bare?: boolean }) {
  const name = (icon in PATHS ? icon : FALLBACK_ICON) as ChannelIconName;
  const hex = color in CHANNEL_COLORS ? CHANNEL_COLORS[color as ChannelColor] : FALLBACK_COLOR;
  if (bare) {
    return (
      <svg aria-hidden width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={hex} strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
        <path d={PATHS[name]} />
      </svg>
    );
  }
  const style: CSSProperties = {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
    width: size, height: size, borderRadius: '50%', color: hex, background: `${hex}29`,
  };
  return (
    <span aria-hidden style={style}>
      <svg width={size * 0.62} height={size * 0.62} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
        <path d={PATHS[name]} />
      </svg>
    </span>
  );
}