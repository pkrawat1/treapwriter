// A ZIP reader for files from outside (.docx). Entries inflate one at a time
// and only when asked for, against limits counted on the bytes that come
// out: the sizes an archive declares are whatever its author wrote.
import { crc32 } from './zip.js';

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const EOCD_SIZE = 22;
const MAX_COMMENT = 0xffff;

export const UNZIP_LIMITS = {
  entries: 4096,
  // Bytes inflated from one archive, over all reads.
  total: 256 * 1024 * 1024,
};

export class ZipError extends Error {}

// Inflates `data`, giving up once more than `max` bytes have come out. Null
// when that happens.
async function inflate(data, max) {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

function findEnd(v) {
  const last = v.byteLength - EOCD_SIZE;
  for (let i = last; i >= 0 && i >= last - MAX_COMMENT; i--) {
    if (v.getUint32(i, true) === EOCD) return i;
  }
  throw new ZipError('not a zip archive');
}

// Part names compare without case, and a relationship may write them with a
// leading slash.
const keyOf = (name) => name.replace(/^\/+/, '').toLowerCase();

export class ZipReader {
  constructor(bytes, limits = {}) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.limits = { ...UNZIP_LIMITS, ...limits };
    this.left = this.limits.total;
    this.entries = new Map();
    try {
      this._readDirectory();
    } catch (err) {
      // A DataView read past the end.
      if (err instanceof RangeError) throw new ZipError('the archive is cut short');
      throw err;
    }
  }

  _readDirectory() {
    const { bytes, view: v } = this;
    const end = findEnd(v);
    const count = v.getUint16(end + 10, true);
    if (count > this.limits.entries) throw new ZipError(`more than ${this.limits.entries} entries`);
    let p = v.getUint32(end + 16, true);
    const dec = new TextDecoder();
    for (let k = 0; k < count; k++) {
      if (v.getUint32(p, true) !== CENTRAL) throw new ZipError('bad central directory');
      const nameLen = v.getUint16(p + 28, true);
      const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
      const key = keyOf(name);
      if (!this.entries.has(key)) {
        this.entries.set(key, {
          name,
          flags: v.getUint16(p + 8, true),
          method: v.getUint16(p + 10, true),
          crc: v.getUint32(p + 16, true),
          packed: v.getUint32(p + 20, true),
          size: v.getUint32(p + 24, true),
          at: v.getUint32(p + 42, true),
        });
      }
      p += 46 + nameLen + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
    }
  }

  has(name) {
    return this.entries.has(keyOf(name));
  }

  // The entry's bytes, or null when the archive has no such entry or it
  // inflates to more than `max` bytes. Throws for damaged data and once the
  // reads together pass the archive's limit.
  async read(name, max = Infinity) {
    const e = this.entries.get(keyOf(name));
    if (!e || e.size > max) return null;
    if (e.flags & 1) throw new ZipError(`${e.name}: encrypted`);
    if (e.method !== 0 && e.method !== 8) throw new ZipError(`${e.name}: compression method ${e.method}`);
    const { view: v } = this;
    if (e.at + 30 > v.byteLength || v.getUint32(e.at, true) !== LOCAL) throw new ZipError(`${e.name}: no local header`);
    const from = e.at + 30 + v.getUint16(e.at + 26, true) + v.getUint16(e.at + 28, true);
    if (from + e.packed > v.byteLength) throw new ZipError(`${e.name}: cut short`);
    const packed = this.bytes.subarray(from, from + e.packed);
    const cap = Math.min(max, this.left);
    let data = packed;
    if (e.method === 8) {
      try {
        data = await inflate(packed, cap);
      } catch {
        throw new ZipError(`${e.name}: bad deflate data`);
      }
    } else if (packed.length > cap) data = null;
    if (!data) {
      if (cap < max) throw new ZipError('the archive inflates to too much');
      return null;
    }
    this.left -= data.length;
    if (crc32(data) !== e.crc) throw new ZipError(`${e.name}: bad crc`);
    return data;
  }
}
