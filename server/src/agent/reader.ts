/** A loaded page for the reader: its text, or a screenshot as a data: URL. */
export interface PageSource { url: string; title: string; text?: string; image?: string }
export interface ReaderResult { relevant: boolean; unreadable: boolean; summary: string; price: string; shipping: string; stock: string }
export const READER_SYSTEM = '';
export function parseReaderReply(raw: string): ReaderResult {
  return { relevant: true, unreadable: false, summary: raw.slice(0, 400), price: '', shipping: '', stock: '' };
}
type ExtractFn = (question: string, src: PageSource) => Promise<ReaderResult>;
let testExtract: ExtractFn | null = null;
export function setReaderForTests(fn: ExtractFn | null): void { testExtract = fn; }
export async function readerExtract(question: string, src: PageSource): Promise<ReaderResult> {
  if (testExtract) return testExtract(question, src);
  throw new Error('reader not implemented');
}
