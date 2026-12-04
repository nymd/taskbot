// Cuts one agent step's tool outputs down to a total character budget (fairly,
// via water-filling), so the step fits a small model's context window.

export const CUT_MARK = (kept: number, total: number) => `\n…(cut to fit the model's context: kept ${kept} of ${total} characters)`;

type Part = Record<string, unknown>;

/** Text of a content part: the `text` of `input_text` parts, else ''. */
const partText = (p: unknown): string =>
  typeof p === 'object' && p !== null && (p as Part).type === 'input_text' && typeof (p as Part).text === 'string'
    ? ((p as Part).text as string)
    : '';

/** Total text chars of an item: string output, or the text of its array parts. */
const itemLen = (item: { output?: unknown }): number => {
  const out = item.output;
  if (typeof out === 'string') return out.length;
  if (Array.isArray(out)) return out.reduce((sum, p) => sum + partText(p).length, 0);
  return 0;
};

/** A string cut to `allot` chars, with the cut mark over the original length. */
const cutString = (text: string, allot: number): string => {
  const keep = Math.max(0, allot - CUT_MARK(allot, text.length).length);
  return text.slice(0, keep) + CUT_MARK(keep, text.length);
};

/** Array output: walk input_text parts in order, giving each of the allot; rest becomes ''. */
const cutParts = (parts: unknown[], allot: number): unknown[] => {
  let budgetLeft = allot;
  let cut = false;
  return parts.map((p) => {
    const text = partText(p);
    if (text === '') return p;
    if (cut) return { ...(p as Part), text: '' };
    if (text.length <= budgetLeft) {
      budgetLeft -= text.length;
      return p;
    }
    const kept = Math.max(0, budgetLeft - CUT_MARK(budgetLeft, text.length).length);
    budgetLeft = 0;
    cut = true;
    return { ...(p as Part), text: text.slice(0, kept) + CUT_MARK(kept, text.length) };
  });
};

export function fitStepOutputs<T extends { output?: unknown }>(outputs: T[], maxChars: number): T[] {
  const budget = Math.max(0, maxChars);
  const lens = outputs.map(itemLen);
  if (lens.reduce((a, b) => a + b, 0) <= budget) return outputs;

  const positive = outputs
    .map((_, i) => i)
    .filter((i) => lens[i] > 0)
    .sort((a, b) => lens[a] - lens[b]);

  const allot = new Array<number>(outputs.length).fill(0);
  let left = budget;
  let remaining = positive.length;
  for (const i of positive) {
    const share = Math.floor(left / remaining);
    const a = Math.min(lens[i], share);
    allot[i] = a;
    left -= a;
    remaining--;
  }

  return outputs.map((item, i) => {
    if (allot[i] >= lens[i]) return item;
    if (typeof item.output === 'string') return { ...item, output: cutString(item.output, allot[i]) };
    if (Array.isArray(item.output)) return { ...item, output: cutParts(item.output, allot[i]) };
    return item;
  });
}
