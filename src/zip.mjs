// Minimal ZIP reader (stored + deflate, zip64 aware) using node:zlib. Enough for Xcode Cloud log bundles.
import { inflateRawSync } from 'node:zlib';

const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const MAX32 = 0xffffffff;

/** Lists entries of a zip buffer: [{ name, size, compressedSize, read() }]. */
export function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a zip file (no end of central directory).');
  let count = buf.readUInt16LE(eocd + 10);
  let cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset === MAX32 || count === 0xffff) {
    const loc = eocd - 20;
    if (loc < 0 || buf.readUInt32LE(loc) !== SIG_ZIP64_LOCATOR) throw new Error('Broken zip64 archive.');
    const rec = Number(buf.readBigUInt64LE(loc + 8));
    if (buf.readUInt32LE(rec) !== SIG_ZIP64_EOCD) throw new Error('Broken zip64 record.');
    count = Number(buf.readBigUInt64LE(rec + 32));
    cdOffset = Number(buf.readBigUInt64LE(rec + 48));
  }
  const entries = [];
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== SIG_CENTRAL) throw new Error('Corrupt central directory.');
    const method = buf.readUInt16LE(p + 10);
    let compressedSize = buf.readUInt32LE(p + 20);
    let size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    let localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    // zip64 extra field: values present only for the fields that overflowed, in this order.
    for (let e = p + 46 + nameLen; e < p + 46 + nameLen + extraLen; ) {
      const id = buf.readUInt16LE(e);
      const len = buf.readUInt16LE(e + 2);
      if (id === 0x0001) {
        let q = e + 4;
        if (size === MAX32) { size = Number(buf.readBigUInt64LE(q)); q += 8; }
        if (compressedSize === MAX32) { compressedSize = Number(buf.readBigUInt64LE(q)); q += 8; }
        if (localOffset === MAX32) { localOffset = Number(buf.readBigUInt64LE(q)); }
      }
      e += 4 + len;
    }
    const offset = localOffset;
    entries.push({
      name,
      size,
      compressedSize,
      isDirectory: name.endsWith('/'),
      read() {
        if (buf.readUInt32LE(offset) !== SIG_LOCAL) throw new Error(`Corrupt local header for ${name}.`);
        const start = offset + 30 + buf.readUInt16LE(offset + 26) + buf.readUInt16LE(offset + 28);
        const raw = buf.subarray(start, start + compressedSize);
        if (method === 0) {
          if (compressedSize !== size) throw new Error(`Corrupt stored entry ${name}.`);
          return raw;
        }
        if (method === 8) return inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) });
        throw new Error(`Unsupported compression method ${method} for ${name}.`);
      },
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}
