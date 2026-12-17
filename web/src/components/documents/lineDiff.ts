/** Line diff with no dependencies: strip the common prefix and suffix, then LCS the middles.
 *  When the remaining n*m is over DIFF_MAX_CELLS the diff gives up and reports every old line
 *  removed and every new line added, flagged truncated, so a huge document cannot stall the page. */

export type DiffKind = 'same' | 'added' | 'removed';

export interface DiffLine {
  kind: DiffKind;
  text: string;
}

export interface LineDiff {
  lines: DiffLine[];
  truncated: boolean;
}

export const DIFF_MAX_CELLS = 4_000_000;

function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

/** Classic LCS lengths by dynamic programming; the table is kept for the backtrack walk. */
function lcsLines(a: string[], b: string[]): DiffLine[] {
  const n = a.length;
  const m = b.length;
  const width = m + 1;
  const dp = new Int32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i * width + j] = a[i] === b[j]
        ? dp[(i + 1) * width + j + 1] + 1
        : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i] });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      out.push({ kind: 'removed', text: a[i] });
      i += 1;
    } else {
      out.push({ kind: 'added', text: b[j] });
      j += 1;
    }
  }
  while (i < n) { out.push({ kind: 'removed', text: a[i] }); i += 1; }
  while (j < m) { out.push({ kind: 'added', text: b[j] }); j += 1; }
  return out;
}

export function diffLines(oldText: string, newText: string): LineDiff {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const lines: DiffLine[] = [];
  for (let i = 0; i < start; i += 1) lines.push({ kind: 'same', text: a[i] });
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  if (midA.length * midB.length > DIFF_MAX_CELLS) {
    for (const text of midA) lines.push({ kind: 'removed', text });
    for (const text of midB) lines.push({ kind: 'added', text });
    for (let i = endA; i < a.length; i += 1) lines.push({ kind: 'same', text: a[i] });
    return { lines, truncated: true };
  }
  for (const line of lcsLines(midA, midB)) lines.push(line);
  for (let i = endA; i < a.length; i += 1) lines.push({ kind: 'same', text: a[i] });
  return { lines, truncated: false };
}