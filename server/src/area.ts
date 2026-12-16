import type { Area } from './types.js';

export type { Area };

export function areaForAccount(alias: string | null | undefined): Area {
  if (!alias) return null;
  const a = alias.toLowerCase();
  if (a === "work") return "work";
  if (a === "personal" || a === "home") return "personal";
  if (/^main(-\d+)?$/.test(a)) return "personal";
  return null;
}

export function parseArea(v: unknown): Area | undefined {
  if (v === "work" || v === "personal") return v;
  if (v === null) return null;
  return undefined;
}