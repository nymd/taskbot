const URL_PAREN = '(?:[^()\\s]|\\([^()\\s]*\\))*';

/** One-line plain text for previews: strips Markdown code, headings, emphasis and link syntax. */
export function plainPreview(text: string | null | undefined): string {
  if (!text) return '';
  let s = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`\n]*)`/g, '$1')
    // images, links and links with titles: one level of balanced parens in the URL
    .replace(new RegExp(`!\\[([^\\]]*)\\]\\(\\s*${URL_PAREN}(?:\\s+"[^"]*")?\\s*\\)`, 'g'), '$1')
    .replace(new RegExp(`\\[([^\\]]*)\\]\\(\\s*${URL_PAREN}(?:\\s+"[^"]*")?\\s*\\)`, 'g'), '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    // bold with **: preceded by start/space/opening paren so 2**10 is kept
    .replace(/(?:^|(?<=[\s(]))\*\*(?!\s)((?:[^*]|\*(?!\*))+?)(?<!\s)\*\*(?![a-zA-Z0-9*_])/g, '$1')
    // single * emphasis; __dunder__ identifiers are kept as-is
    .replace(/(?<![a-zA-Z0-9_*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![a-zA-Z0-9_*])/g, '$1')
    .replace(/(?<![a-zA-Z0-9_*])_(?!\s)([^_\n]+?)(?<!\s)_(?![a-zA-Z0-9_*])/g, '$1')
    .replace(/~~(?!\s)([\s\S]*?)(?<!\s)~~/g, '$1')
    // orphaned ** left by truncated previews, but not 2**10
    .replace(/(?<![a-zA-Z0-9*])\*\*/g, '');
  // unterminated [ link (optionally with a partial URL) at the end of the string
  s = s.replace(/\s*\[[^\]\n]*\]\(\s*[^)\]]*$|\s*\[[^\]\n]*$/, '');
  return s.replace(/\s+/g, ' ').trim();
}
