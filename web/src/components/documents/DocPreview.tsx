import { memo, useMemo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { DeliverableFormat } from './api';
import { diffLines } from './lineDiff';
import { parseCsv } from './csv';

/** Same markdown as Markdown.tsx, except images render as their alt text and are never requested. */
const markdownComponents: Components = {
  a: ({ node: _n, ...props }) => <a {...props} target="_blank" rel="noreferrer noopener" />,
  table: ({ node: _n, ...props }) => (<div className="md-table"><table {...props} /></div>),
  img: ({ node: _n, alt, src: _src, ...props }) => <span {...props}>{alt}</span>,
};

const DocMarkdown = memo(function DocMarkdown({ text }: { text: string }) {
  return (
    <div className="md docs-md">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>{text}</ReactMarkdown>
    </div>
  );
});

function DocCsv({ text }: { text: string }) {
  const table = useMemo(() => parseCsv(text), [text]);
  if (table.rows.length === 0) return <div className="cfg-empty cfg-empty--flat">No rows.</div>;
  return (
    <div className="docs-csv">
      <div className="docs-csv__scroll">
        <table className="docs-csv__table">
          <tbody>
            {table.rows.map((row, i) => (
              <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
      {table.truncated && <div className="docs-csv__note">Showing the first {table.rows.length} of {table.totalRows} rows.</div>}
    </div>
  );
}

/** Renders a document version by its format: markdown as prose, csv as a scrollable table. */
export function DocPreview({ format, text }: { format: DeliverableFormat; text: string }) {
  return format === 'csv' ? <DocCsv text={text} /> : <DocMarkdown text={text} />;
}

/** Line diff of two version texts; changes are marked with + and -, not by colour alone. */
export function DocDiff({ from, to }: { from: string; to: string }) {
  const diff = useMemo(() => diffLines(from, to), [from, to]);
  return (
    <div className="docs-diff">
      {diff.truncated && (
        <div className="docs-diff__note">Too many changed lines to compare line by line — every line of the older version is shown as removed and every line of the newer version as added.</div>
      )}
      <div className="docs-diff__scroll">
        <pre className="docs-diff__pre">
          {diff.lines.map((line, i) => (
            <div key={i} className={`docs-diff__line docs-diff__line--${line.kind}`}>
              {line.kind === 'added' ? '+ ' : line.kind === 'removed' ? '- ' : '  '}{line.text}
            </div>
          ))}
        </pre>
      </div>
    </div>
  );
}