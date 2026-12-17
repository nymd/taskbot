/** A CSV parser for the document preview: quoted fields, embedded commas and newlines, and "" escapes.
 *  Rows a single empty field makes (blank lines) are dropped; the rest are kept as parsed. */

export interface CsvTable {
  rows: string[][];
  totalRows: number;
  truncated: boolean;
}

export const CSV_ROW_LIMIT = 500;

export function parseCsv(text: string, limit = CSV_ROW_LIMIT): CsvTable {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;
  const endField = () => { row.push(field); field = ''; };
  const endRow = () => {
    endField();
    if (row.length > 1 || row[0] !== '') rows.push(row);
    row = [];
  };
  while (i < text.length) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; }
        else { quoted = false; i += 1; }
      } else { field += c; i += 1; }
      continue;
    }
    if (c === '"' && field === '') { quoted = true; i += 1; continue; }
    if (c === ',') { endField(); i += 1; continue; }
    if (c === '\n' || c === '\r') {
      endRow();
      if (c === '\r' && text[i + 1] === '\n') i += 2;
      else i += 1;
      continue;
    }
    field += c;
    i += 1;
  }
  if (quoted || field !== '' || row.length > 0) endRow();
  return {
    rows: rows.slice(0, limit),
    totalRows: rows.length,
    truncated: rows.length > limit,
  };
}