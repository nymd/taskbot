import type { AppGroup } from './types.js';

/** Curated groups shown first in Connect Apps, in display order. */
export const APP_GROUPS: (AppGroup & { categories: string[] })[] = [
  { id: 'communication', label: 'Communication', categories: ['email', 'communication', 'team chat', 'video conferencing'], slugs: ['gmail', 'outlook', 'slack', 'microsoft_teams', 'zoom', 'discord', 'telegram'] },
  { id: 'productivity', label: 'Productivity', categories: ['productivity', 'calendar', 'scheduling & booking', 'documents', 'spreadsheets', 'notes', 'file management & storage'], slugs: ['googlecalendar', 'googledrive', 'googledocs', 'googlesheets', 'notion', 'dropbox', 'calendly', 'airtable'] },
  { id: 'projects', label: 'Projects', categories: ['project management', 'task management'], slugs: ['linear', 'jira', 'asana', 'trello', 'clickup', 'todoist'] },
  { id: 'code', label: 'Code', categories: ['developer tools', 'databases', 'server monitoring'], slugs: ['github', 'gitlab', 'vercel', 'supabase', 'sentry'] },
  { id: 'sales', label: 'Sales & support', categories: ['crm', 'customer support', 'contact management'], slugs: ['hubspot', 'salesforce', 'zendesk', 'intercom'] },
  { id: 'social', label: 'Social & marketing', categories: ['marketing', 'social media accounts', 'social media marketing', 'email newsletters'], slugs: ['linkedin', 'twitter', 'reddit', 'youtube', 'mailchimp'] },
  { id: 'design', label: 'Design', categories: ['images & design'], slugs: ['figma', 'canva'] },
  { id: 'commerce', label: 'Commerce', categories: ['ecommerce', 'payment processing'], slugs: ['shopify', 'stripe'] },
];

const RANK: Record<string, number> = {};
for (const g of APP_GROUPS) for (const slug of g.slugs) RANK[slug] ??= Object.keys(RANK).length;

/** Position of a curated slug in the flattened group list, or Infinity. */
export function popularRank(slug: string): number {
  return RANK[slug] ?? Infinity;
}

/** Curated apps first (in rank order), then the rest in their original order (stable). */
export function sortPopularFirst<T extends { slug: string }>(items: T[]): T[] {
  const picked: T[] = [];
  const rest: T[] = [];
  for (const item of items) (popularRank(item.slug) === Infinity ? rest : picked).push(item);
  picked.sort((a, b) => popularRank(a.slug) - popularRank(b.slug));
  return [...picked, ...rest];
}

/** Groups restricted to the slugs actually in the catalog, without `categories`. */
export function groupsFor(catalogSlugs: Set<string>): AppGroup[] {
  const out: AppGroup[] = [];
  for (const g of APP_GROUPS) {
    const slugs = g.slugs.filter((s) => catalogSlugs.has(s));
    if (slugs.length) out.push({ id: g.id, label: g.label, slugs });
  }
  return out;
}

/** Group-id filter (curated slugs first, then category matches) or the exact-category filter. */
export function filterByCategory<T extends { slug: string; categories: string[] }>(items: T[], category: string): T[] {
  const group = APP_GROUPS.find((g) => g.id === category);
  if (!group) return items.filter((t) => t.categories.some((x) => x.toLowerCase() === category.toLowerCase()));
  const cats = group.categories.map((c) => c.toLowerCase());
  const out: T[] = [];
  const seen = new Set<string>();
  for (const slug of group.slugs) {
    const hit = items.find((t) => t.slug === slug);
    if (hit && !seen.has(hit.slug)) { out.push(hit); seen.add(hit.slug); }
  }
  for (const t of items) {
    if (!seen.has(t.slug) && t.categories.some((x) => cats.includes(x.toLowerCase()))) { out.push(t); seen.add(t.slug); }
  }
  return out;
}
