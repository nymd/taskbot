export type ArchiveKind = 'user' | 'assistant' | 'tool_call' | 'tool_result' | 'summary';

export const SUMMARY_PREFIX = '[Automatic summary of the earlier conversation';

export function renderArchiveItem(
  item: any
): { kind: ArchiveKind; name: string; callId: string | null; text: string } | null {
  throw new Error('not implemented');
}

export function archiveItems(
  botId: string,
  generation: number,
  items: { item: any; createdAt: number | null }[]
): number {
  throw new Error('not implemented');
}
