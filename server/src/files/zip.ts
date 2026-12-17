import { readFile } from 'node:fs/promises';

export interface ZipEntry { name: string; compressedSize: number; uncompressedSize: number }

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const MAX_ENTRIES = 10_000;
/** EOCD is 22 bytes and may be followed by a comment of up to 65535 bytes. */
const MAX_COMMENT = 0xffff;

/** Reads only the central directory; never inflates. Returns null for a file that is not a readable zip. */
export async function zipEntries(path: string): Promise<ZipEntry[] | null> {
  let buf: Buffer;
  try {
    buf = await readFile(path);
  } catch {
    return null;
  }
  // Locate the end-of-central-directory record by scanning backwards from the end.
  let eocd = -1;
  const earliest = Math.max(0, buf.length - 22 - MAX_COMMENT);
  for (let i = buf.length - 22; i >= earliest; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIGNATURE) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  // ZIP64 markers: the 16-bit fields saturate at 0xffff and the 32-bit ones at 0xffffffff.
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) return null;
  if (cdOffset + cdSize > buf.length) return null;
  if (count > MAX_ENTRIES) return null;
  const entries: ZipEntry[] = [];
  let p = cdOffset;
  const end = cdOffset + cdSize;
  for (let i = 0; i < count; i++) {
    if (p + 46 > end) return null;
    if (buf.readUInt32LE(p) !== CENTRAL_SIGNATURE) return null;
    const compressedSize = buf.readUInt32LE(p + 20);
    const uncompressedSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const recordEnd = p + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > end) return null;
    // A ZIP64 size marker means the real size lives in a ZIP64 extra field we do not parse.
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) return null;
    entries.push({ name: buf.toString('utf8', p + 46, p + 46 + nameLen), compressedSize, uncompressedSize });
    p = recordEnd;
  }
  // The records must fill the declared directory exactly, and the directory must
  // end exactly where the end-of-central-directory record begins.
  if (p !== end || end !== eocd || entries.length !== count) return null;
  return entries;
}