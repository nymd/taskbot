// Line icons for bot avatars, drawn on a 24x24 grid. Each entry is a list of path
// `d` strings plus optional circles, stroked with the bot's colour (no fill).
export interface IconDef {
  paths?: string[];
  circles?: Array<{ cx: number; cy: number; r: number }>;
}

const ICONS: Record<string, IconDef> = {
  blob: { paths: ['M4 5.5h16v13H4z', 'M8 12.5l2.7 2.7L16.5 9'] },
  cloud: { paths: ['M7 18h10a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 7.2 8.6 4.7 4.7 0 0 0 7 18z'] },
  square: { paths: ['M4.5 5.5h15v13h-15z'] },
  sparkle: { paths: ['M12 3.5l1.9 6.6 6.6 1.9-6.6 1.9L12 20.5l-1.9-6.6-6.6-1.9 6.6-1.9z'] },
  clover: {
    circles: [
      { cx: 12, cy: 7.4, r: 3.3 }, { cx: 7.4, cy: 12, r: 3.3 },
      { cx: 16.6, cy: 12, r: 3.3 }, { cx: 12, cy: 16.6, r: 3.3 },
    ],
  },
  heart: { paths: ['M12 20s-7.5-4.7-7.5-9.7C4.5 7.4 6.4 5.5 8.7 5.5c1.4 0 2.6.7 3.3 1.8.7-1.1 1.9-1.8 3.3-1.8 2.3 0 4.2 1.9 4.2 4.8C19.5 15.3 12 20 12 20z'] },
  flower: {
    circles: [
      { cx: 12, cy: 5.8, r: 2.6 }, { cx: 17.9, cy: 9, r: 2.6 }, { cx: 15.7, cy: 15.8, r: 2.6 },
      { cx: 8.3, cy: 15.8, r: 2.6 }, { cx: 6.1, cy: 9, r: 2.6 },
    ],
    paths: ['M12 12m-2.4 0a2.4 2.4 0 1 0 4.8 0a2.4 2.4 0 1 0-4.8 0'],
  },
  teardrop: { paths: ['M12 3.5c3 4 6 7.2 6 10.5a6 6 0 0 1-12 0c0-3.3 3-6.5 6-10.5z'] },
  tablet: { paths: ['M4.5 5.5h15v13h-15z', 'M11 16.5h2'] },
  wedge: { paths: ['M4 19.5L12 4.5l8 15z'] },
  house: { paths: ['M4 11l8-7 8 7', 'M6.5 9.5V19.5h11V9.5', 'M10.5 19.5v-5h3v5'] },
  star: { paths: ['M12 3.6l2.5 5.2 5.7.7-4.2 3.9 1.1 5.6-5.1-2.8-5.1 2.8 1.1-5.6-4.2-3.9 5.7-.7z'] },
  hex: { paths: ['M12 3.5l7.4 4.25v8.5L12 20.5l-7.4-4.25v-8.5z'] },
};

const MAPPINGS: Record<string, keyof typeof ICONS> = {
  blob: 'blob', cloud: 'cloud', square: 'tablet', sparkle: 'sparkle', clover: 'clover',
  heart: 'heart', flower: 'flower', teardrop: 'teardrop', tablet: 'tablet', wedge: 'wedge',
  house: 'house', star: 'star', hex: 'hex',
  pebble: 'blob', bean: 'blob', egg: 'cloud', squircle: 'cloud', capsule: 'tablet',
  cylinder: 'tablet', gem: 'hex', crystal: 'hex', shield: 'house', dome: 'house',
  arch: 'house', leaf: 'teardrop',
};

export const FALLBACK_ICON: IconDef = ICONS.blob;

export function iconDef(shape: string): IconDef {
  return ICONS[MAPPINGS[shape] ?? 'blob'] ?? FALLBACK_ICON;
}
