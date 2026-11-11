/**
 * Move screenshots out of tool outputs into a single user message after each run of
 * consecutive `function_call_output` items, so models that reject images in tool output
 * (or not in user messages) still see them. Returns a new array; never mutates its input.
 */
export function moveToolImages(items: any[]): any[] {
  const out: any[] = [];
  let i = 0;
  while (i < items.length) {
    if (items[i]?.type !== 'function_call_output') {
      out.push(items[i]);
      i++;
      continue;
    }
    const collected: any[] = [];
    while (i < items.length && items[i]?.type === 'function_call_output') {
      const it = items[i];
      i++;
      if (Array.isArray(it.output) && it.output.some((c: any) => c?.type === 'input_image')) {
        const texts = it.output.filter((c: any) => c?.type === 'input_text').map((c: any) => c.text);
        const images = it.output.filter((c: any) => c?.type === 'input_image');
        out.push({ ...it, output: (texts.length ? texts.join('\n') + '\n' : '') + '[Screenshot attached in the next message.]' });
        collected.push({ type: 'input_text', text: `Screenshot from tool call ${it.call_id}:` }, ...images);
      } else {
        out.push(it);
      }
    }
    if (collected.length) {
      out.push({ role: 'user', content: [{ type: 'input_text', text: '[Screenshots from your tool calls above, in order. They come from your own computer, not from the user.]' }, ...collected] });
    }
  }
  return out;
}
