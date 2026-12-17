/** Turns a technical tool slug into app/action/account words. Shared by the permissions screens so both describe rules the same way. */
export function humanizeTool(slug: string): { app: string; action: string; account: string | null } {
  const [tool, account] = slug.split('@');
  const parts = tool.split(/[_:]/).filter(Boolean);
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
  if (parts.length < 2) return { app: cap(tool), action: '', account: account ?? null };
  return { app: cap(parts[0]), action: cap(parts.slice(1).join(' ')), account: account ?? null };
}

/** The app and action in words, the account in brackets. The technical slug stays out of the summary. */
export function humanizeToolLabel(slug: string): string {
  const h = humanizeTool(slug);
  const parts = [h.action ? `${h.app} ${h.action}` : h.app];
  if (h.account) parts.push(`(${h.account})`);
  return parts.join(' ');
}

/** The bot an activity line came from, so a group never mixes bots. */
export function activityBotName(a: { botId: string; botName: string }): string {
  return a.botName || a.botId;
}

/** A group key of bot, tool, account and decision, so a blocked entry never merges with one that was allowed. */
export function activityGroupKey(a: { botId: string; tool: string; decision: string }): string {
  const h = humanizeTool(a.tool);
  return `${a.botId}\u0000${a.tool}\u0000${h.account ?? ''}\u0000${a.decision}`;
}
