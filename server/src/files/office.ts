import type { FilePart } from '../types.js';

export async function extractOffice(_path: string, _type: 'docx' | 'xlsx' | 'csv', _signal?: AbortSignal): Promise<FilePart[]> {
  return [{ ord: 0, label: 'document', kind: 'text', text: '', status: 'skipped', note: 'Office files cannot be read yet.' }];
}