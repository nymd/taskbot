/** One-line plain text for previews: strips Markdown code, headings, emphasis and link syntax. */
export function plainPreview(text: string | null | undefined): string {
  if (!text) return '';
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`\n]*)`/g, '$1')
    // images and links with one level of balanced parens in the URL
    .replace(/!\[([^\]]*)\]\((?:[^()\s]|\([^()\s]*\))*\)/g, '$1')
    .replace(/\[([^\]]*)\]\((?:[^()\s]|\([^()\s]*\))*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    // bold with **: require space or boundary before and after so 2**10 is kept
    .replace(/(?:^|(?<=\s))\*\*(?!\s)((?:[^*]|\*(?!\*))+?)(?<!\s)\*\*(?=\s|$)/g, '$1')
    // __X__ (dunder identifiers like __init__) are kept as-is; no stripping needed
    .replace(/(?<![a-zA-Z0-9_*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![a-zA-Z0-9_*])/g, '$1')
    .replace(/(?<![a-zA-Z0-9_*])_(?!\s)([^_\n]+?)(?<!\s)_(?![a-zA-Z0-9_*])/g, '$1')
    .replace(/~~(?!\s)([\s\S]*?)(?<!\s)~~/g, '$1')
    // strip orphaned ** (not between alphanum chars) and unterminated [ from truncated previews
    .replace(/(?<![a-zA-Z0-9])\*\*/g, '')
    .replace(/\[/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
