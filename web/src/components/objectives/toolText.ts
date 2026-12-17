/** Turns a technical tool slug into app/action/account words. Shared by the permissions screens so both describe rules the same way. */
export function humanizeTool(slug: string): { app: string; action: string; account: string | null } {
  const [tool, account] = slug.split('@');
  const parts = tool.split(/[_:]/).filter(Boolean);
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
  if (parts.length < 2) return { app: cap(tool), action: '', account: account ?? null };
  return { app: cap(parts[0]), action: cap(parts.slice(1).join(' ')), account: account ?? null };
}
