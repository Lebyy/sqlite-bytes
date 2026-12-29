// A read-only SQLite database file reader in plain JavaScript.
// No WebAssembly, no native addon, no dependencies.
// Spec: https://www.sqlite.org/fileformat2.html
// Scope: UTF-8 databases, table B-trees (leaf 0x0D, interior 0x05),
// record decoding, overflow-page chains. See README limits.

import { parseCreateTable, parseCreateIndex, uniqueConstraints, SqlParseError } from './sql-parse.mjs';

const MAGIC = 'SQLite format 3\u0000';

export class SqliteFormatError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SqliteFormatError';
  }
}

/** Decode an SQLite varint at `offset`; returns [value, nextOffset]. */
export function readVarint(bytes, offset) {
  let value = 0n;
  for (let i = 0; i < 8; i += 1) {
    const b = bytes[offset + i];
    if (b === undefined) throw new SqliteFormatError(`truncated varint at ${offset}`);
    value = (value << 7n) | BigInt(b & 0x7f);
    if ((b & 0x80) === 0) return [value, offset + i + 1];
  }
  const last = bytes[offset + 8];
  if (last === undefined) throw new SqliteFormatError(`truncated varint at ${offset}`);
  return [(value << 8n) | BigInt(last), offset + 9];
}

const u16 = (b, o) => (b[o] << 8) | b[o + 1];
const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;

/** Parse the 100-byte database header. */
export function readHeader(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new SqliteFormatError('expected a Uint8Array');
  if (bytes.length < 100) throw new SqliteFormatError('file shorter than the 100-byte header');
  let magic = '';
  for (let i = 0; i < 16; i += 1) magic += String.fromCharCode(bytes[i]);
  if (magic !== MAGIC) throw new SqliteFormatError('not a SQLite database (bad magic)');
  let pageSize = u16(bytes, 16);
  if (pageSize === 1) pageSize = 65536;
  if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0) throw new SqliteFormatError(`invalid page size ${pageSize}`);
  const encodingCode = u32(bytes, 56);
  const encoding = encodingCode === 0 || encodingCode === 1 ? 'utf-8' : encodingCode === 2 ? 'utf-16le' : encodingCode === 3 ? 'utf-16be' : 'unknown';
  return {
    pageSize,
    pageCount: u32(bytes, 28) || Math.floor(bytes.length / pageSize),
    encoding,
    writeVersion: bytes[18],
    readVersion: bytes[19],
    reservedBytes: bytes[20],
    textEncoding: encodingCode,
  };
}

/** Read page `n` (1-based) as a Uint8Array view. */
function page(bytes, header, n) {
  const start = (n - 1) * header.pageSize;
  const end = start + header.pageSize;
  if (n < 1 || end > bytes.length) throw new SqliteFormatError(`page ${n} out of range`);
  return bytes.subarray(start, end);
}

/** Read the cell pointer array of a B-tree page; returns payload descriptors. */
function btreeCells(pg, pageOffset, header, bytes) {
  const type = pg[pageOffset];
  const cellCount = u16(pg, pageOffset + 3);
  const ptrBase = pageOffset + (type === 0x05 || type === 0x02 ? 12 : 8);
  const cells = [];
  for (let i = 0; i < cellCount; i += 1) {
    const ptr = u16(pg, ptrBase + i * 2);
    cells.push(ptr);
  }
  return { type, cellCount, cells };
}

/**
 * Read a cell payload (which may be split across overflow pages).
 * `local` bytes are at `dataStart`; `total` is the full payload length.
 */
function readPayload(bytes, header, pageStart, dataStart, local, total) {
  const out = new Uint8Array(total);
  const first = Math.min(local, total);
  out.set(bytes.subarray(pageStart + dataStart, pageStart + dataStart + first), 0);
  let copied = first;
  let next = local < total ? u32(bytes, pageStart + dataStart + local) : 0;
  let guard = 0;
  while (copied < total) {
    if (next === 0) throw new SqliteFormatError('overflow chain ended early');
    if (guard++ > header.pageCount + 1) throw new SqliteFormatError('overflow chain too long');
    const ovStart = (next - 1) * header.pageSize;
    const usable = header.pageSize - header.reservedBytes - 4;
    const chunk = Math.min(usable, total - copied);
    out.set(bytes.subarray(ovStart + 4, ovStart + 4 + chunk), copied);
    copied += chunk;
    next = u32(bytes, ovStart);
  }
  return out;
}

/** Decode only the first two values of a record (cheap: header + 2 fields). */
function decodeFirstN(payload, n = 2) {
  let pos = 0;
  const [headerSize, p1] = readVarint(payload, pos);
  pos = p1;
  const serials = [];
  while (pos < Number(headerSize) && serials.length < n) {
    const [sv, np] = readVarint(payload, pos);
    serials.push(Number(sv)); pos = np;
  }
  let dataPos = Number(headerSize);
  const vals = [];
  for (const sv of serials) {
    if (sv === 0) { vals.push(null); continue; }
    if (sv >= 1 && sv <= 6) {
      const sizes = [0, 1, 2, 3, 4, 6, 8]; const n = sizes[sv];
      let v = 0n;
      for (let i = 0; i < n; i += 1) v = (v << 8n) | BigInt(payload[dataPos + i]);
      vals.push(Number(BigInt.asIntN(n * 8, v))); dataPos += n;
    } else if (sv === 7) { vals.push(new DataView(payload.buffer, payload.byteOffset + dataPos, 8).getFloat64(0, false)); dataPos += 8; }
    else if (sv === 8) vals.push(0);
    else if (sv === 9) vals.push(1);
    else if (sv >= 12) { const n = Math.floor((sv - 12) / 2); vals.push(new TextDecoder('utf-8').decode(payload.subarray(dataPos, dataPos + n))); dataPos += n; }
    else break;
  }
  return vals;
}

/** Decode a record (serial types + values) from a payload buffer. */
export function decodeRecord(payload) {
  let pos = 0;
  const [headerSize, p1] = readVarint(payload, pos);
  pos = p1;
  const serials = [];
  while (pos < Number(headerSize)) {
    const [s, np] = readVarint(payload, pos);
    serials.push(Number(s));
    pos = np;
  }
  const values = [];
  let dataPos = Number(headerSize);
  for (const s of serials) {
    if (s === 0) { values.push(null); continue; }
    if (s >= 1 && s <= 6) {
      const sizes = [0, 1, 2, 3, 4, 6, 8];
      const n = sizes[s];
      // BigInt.asIntN handles sign extension for 1..8 byte two's complement ints
      let v = 0n;
      for (let i = 0; i < n; i += 1) v = (v << 8n) | BigInt(payload[dataPos + i]);
      values.push(Number(BigInt.asIntN(n * 8, v)));
      dataPos += n;
    } else if (s === 7) {
      const dv = new DataView(payload.buffer, payload.byteOffset + dataPos, 8);
      values.push(dv.getFloat64(0, false));
      dataPos += 8;
    } else if (s === 8) {
      values.push(0);
    } else if (s === 9) {
      values.push(1);
    } else if (s >= 12) {
      const n = Math.floor((s - 12) / 2);
      const slice = payload.subarray(dataPos, dataPos + n);
      if (s % 2 === 0) values.push(slice.slice()); // BLOB
      else values.push(new TextDecoder('utf-8').decode(slice));
      dataPos += n;
    } else {
      throw new SqliteFormatError(`unsupported serial type ${s}`);
    }
  }
  return values;
}

const usableSize = (header) => header.pageSize - header.reservedBytes;

/** Local payload size per the spec's maxLocal/minLocal rule. */
function localSize(header, total, isIndex = false) {
  const u = usableSize(header);
  // table leaves keep up to usable-35; index pages use 64/255 of (usable-12)
  const maxLocal = isIndex ? Math.floor(((u - 12) * 64) / 255) - 23 : u - 35;
  const minLocal = Math.floor(((u - 12) * 32) / 255) - 23;
  if (total <= maxLocal) return total;
  const k = minLocal + ((total - minLocal) % (u - 4));
  return k <= maxLocal ? k : minLocal;
}

/** Walk a table B-tree; returns rows as { rowid, values } in rowid order. */
export function walkTable(bytes, header, rootPage) {
  const rows = [];
  const visit = (pageNo) => {
    const pg = page(bytes, header, pageNo);
    const pageStart = (pageNo - 1) * header.pageSize;
    const hdrOffset = pageNo === 1 ? 100 : 0;
    const type = pg[hdrOffset];
    const { cells } = btreeCells(pg, hdrOffset, header, bytes);
    if (type === 0x0d) {
      for (const ptr of cells) {
        let p = ptr;
        const [total, p1] = readVarint(pg, p);
        p = p1;
        const [rowid, p2] = readVarint(pg, p);
        p = p2;
        const local = localSize(header, Number(total));
        const payload = readPayload(bytes, header, pageStart, p, local, Number(total));
        rows.push({ rowid: Number(rowid), values: decodeRecord(payload) });
      }
    } else if (type === 0x05) {
      const interior = [];
      for (const ptr of cells) {
        const child = u32(pg, ptr);
        interior.push(child);
      }
      const right = u32(pg, hdrOffset + 8);
      for (const child of [...interior, right]) visit(child);
    } else {
      throw new SqliteFormatError(`page ${pageNo}: unexpected page type 0x${type.toString(16)}`);
    }
  };
  visit(rootPage);
  return rows;
}

/**
 * Walk an index B-tree (page types 0x0a leaf, 0x02 interior) and return the
 * decoded records in key order. Used for WITHOUT ROWID tables, whose rows
 * live in an index B-tree keyed by the PRIMARY KEY.
 */
export function walkIndex(bytes, header, rootPage) {
  const rows = [];
  const visit = (pageNo) => {
    const pg = page(bytes, header, pageNo);
    const pageStart = (pageNo - 1) * header.pageSize;
    const type = pg[0];
    const { cells } = btreeCells(pg, 0, header, bytes);
    if (type === 0x0a) {
      for (const ptr of cells) {
        const [total, p] = readVarint(pg, ptr);
        const local = localSize(header, Number(total), true);
        const payload = readPayload(bytes, header, pageStart, p, local, Number(total));
        rows.push(decodeRecord(payload));
      }
    } else if (type === 0x02) {
      // index interior cells carry a real key (unlike table interiors):
      // [4-byte left child][payload size varint][payload]
      for (const ptr of cells) {
        visit(u32(pg, ptr));
        const [total, p] = readVarint(pg, ptr + 4);
        const local = localSize(header, Number(total), true);
        const payload = readPayload(bytes, header, pageStart, p, local, Number(total));
        rows.push(decodeRecord(payload));
      }
      visit(u32(pg, 8)); // right-most child pointer lives at offset 8
    } else {
      throw new SqliteFormatError(`page ${pageNo}: unexpected index page type 0x${type.toString(16)}`);
    }
  };
  visit(rootPage);
  return rows;
}

/**
 * In an index record for a WITHOUT ROWID table, values appear as the PRIMARY
 * KEY columns (in key order) followed by the remaining columns (in declared
 * order). Return, for each record position, the declared column index.
 */
export function indexRecordOrder(columns, tablePk) {
  const pk = tablePk.map((n) => {
    const i = columns.indexOf(n);
    if (i === -1) throw new SqliteFormatError(`PRIMARY KEY column ${n} is not in the column list`);
    return i;
  });
  const rest = columns.map((_, i) => i).filter((i) => !pk.includes(i));
  return [...pk, ...rest];
}

/** Read the sqlite_schema table (root page 1). */
export function readSchema(bytes, header = readHeader(bytes)) {
  const rows = walkTable(bytes, header, 1);
  const entries = rows.map(({ values }) => ({
    type: values[0], name: values[1], tableName: values[2], rootPage: values[3], sql: values[4],
  }));
  return entries.filter((e) => (e.type === 'table' || e.type === 'index') && typeof e.name === 'string');
}

/** Parse a table's CREATE TABLE SQL into { columns, rowidAlias, withoutRowid, ... }. */
export function tableShape(table) {
  if (typeof table.sql !== 'string') throw new SqlParseError(`table ${table.name} has no SQL text`);
  if (/^\s*CREATE\s+VIRTUAL\s+TABLE/i.test(table.sql)) {
    return { name: table.name, columns: null, virtual: true, rowidAlias: -1, withoutRowid: false, tablePk: null };
  }
  const shape = parseCreateTable(table.sql);
  // column-level PRIMARY KEY (e.g. `k TEXT PRIMARY KEY`) is the key list too
  let tablePk = shape.tablePk;
  if (!tablePk) {
    const colPk = shape.columnDefs.filter((c) => c.primaryKey).map((c) => c.name);
    if (colPk.length > 0) tablePk = colPk;
  }
  return { ...shape, name: table.name, virtual: false, tablePk };
}

/** A raw UTF-8 byte bound (may end mid-character) used as a seek limit. */
export class ByteBound {
  constructor(bytes) { this.bytes = bytes; }
}

/** SQLite's BINARY collation: UTF-8 byte order, then the type rank. */
export function compareBinary(a, b) {
  const bound = (v) => (v instanceof ByteBound ? v.bytes : null);
  const rank = (v) => {
    if (v === null || v === undefined) return 0;
    if (v instanceof ByteBound) return 2;
    if (typeof v === 'number' || typeof v === 'bigint') return 1;
    if (v instanceof Uint8Array) return 3;
    return 2;
  };
  const ra = rank(a); const rb = rank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  if (ra === 0) return 0;
  if (ra === 1) return Number(a) < Number(b) ? -1 : Number(a) > Number(b) ? 1 : 0;
  if (ra === 2) {
    // a ByteBound compares as raw bytes; a string compares as its UTF-8 bytes
    const toBytes = (v) => bound(v) ?? (v instanceof Uint8Array ? v : new TextEncoder().encode(String(v)));
    const x = toBytes(a); const y = toBytes(b);
    for (let i = 0; i < Math.min(x.length, y.length); i += 1) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
    return x.length < y.length ? -1 : x.length > y.length ? 1 : 0;
  }
  const x = a; const y = b;
  for (let i = 0; i < Math.min(x.length, y.length); i += 1) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return x.length < y.length ? -1 : x.length > y.length ? 1 : 0;
}

/** NOCASE (ASCII only): fold A-Z to a-z, then compare as BINARY. */
export function compareNoCase(a, b) {
  const fold = (v) => (typeof v === 'string' ? v.replace(/[A-Z]/g, (c) => c.toLowerCase()) : v);
  return compareBinary(fold(a), fold(b));
}

/** RTRIM (ASCII 0x20): trailing spaces are ignored. */
export function compareRtrim(a, b) {
  const trim = (v) => (typeof v === 'string' ? v.replace(/ +$/, '') : v);
  return compareBinary(trim(a), trim(b));
}

const foldNoCase = (v) => (typeof v === 'string' ? v.replace(/[A-Z]/g, (c) => c.toLowerCase()) : v);
const foldRtrim = (v) => (typeof v === 'string' ? v.replace(/ +$/, '') : v);
const foldIdentity = (v) => v;

/**
 * Collations this reader understands, with whether a TEXT prefix can be
 * bounded in their order. BINARY, NOCASE and RTRIM are byte-prefix safe: the
 * folded key keeps a prefix, so a bound on the folded prefix is valid.
 */
const BUILTIN_COLLATIONS = {
  BINARY: { compare: compareBinary, fold: foldIdentity, prefixSafe: true },
  NOCASE: { compare: compareNoCase, fold: foldNoCase, prefixSafe: true },
  RTRIM: { compare: compareRtrim, fold: foldRtrim, prefixSafe: true },
};

/** User-registered collations: name (uppercase) -> { compare, fold, prefixSafe }. */
const collationRegistry = new Map();

/**
 * Register a collation so db.seek()/db.indexes() can use it.
 * `options.prefixSafe` (default false) declares that the comparator folds keys
 * so that a TEXT prefix stays a prefix after folding — only then can `prefix`
 * seek use a bound. `options.fold` (default identity) maps a value to its
 * comparison key.
 */
export function registerCollation(name, cmp, options = {}) {
  if (typeof name !== 'string' || name.length === 0) throw new SqliteFormatError('collation name must be a non-empty string');
  if (typeof cmp !== 'function') throw new SqliteFormatError('collation comparator must be a function');
  collationRegistry.set(name.toUpperCase(), {
    compare: cmp,
    fold: typeof options.fold === 'function' ? options.fold : foldIdentity,
    prefixSafe: options.prefixSafe === true,
  });
  return cmp;
}

/** Remove a registered collation (returns true if it was there). */
export function unregisterCollation(name) {
  return collationRegistry.delete(String(name).toUpperCase());
}

/**
 * Fraction of a column's sample covered by [lo, hi) (or lo..hi inclusive),
 * from equi-depth buckets: buckets fully inside count fully, boundary buckets
 * count by the share of their span that falls inside.
 */
function histogramRangeFraction(hist, lo, hi, { loInclusive = true, hiInclusive = false, cmp, total }) {
  if (!hist || hist.length === 0 || !total) return null;
  // exact order-statistic count when the sorted sample values are attached:
  // bucket interpolation is linear in keyRank, which is NOT linear in
  // lexicographic order across a digit carry ('k009' -> 'k010' jumps 247
  // rank units), so it over-estimated the low end of a key range (comp.db
  // [k000,k010) said 11 vs 6 real). Counting the sample is a measurement.
  const vals = hist.values;
  if (Array.isArray(vals) && vals.length > 0) {
    let n = 0;
    for (const v of vals) {
      if (lo !== undefined) { const d = cmp(v, lo); if (d < 0 || (d === 0 && !loInclusive)) continue; }
      if (hi !== undefined) { const d = cmp(v, hi); if (d > 0 || (d === 0 && !hiInclusive)) continue; }
      n += 1;
    }
    if (n > 0) return Math.max(0, Math.min(1, n / total));
  }
  // position of x within a bucket, 0..1, linearly interpolated from the
  // bucket's own lo/hi (key-rank is monotone for the string/number keys here)
  const pos = (b, x) => {
    if (x === undefined) return null;
    if (cmp(x, b.lo) <= 0) return 0;
    if (cmp(x, b.hi) >= 0) return 1;
    const rLo = keyRank(b.lo); const rHi = keyRank(b.hi); const rx = keyRank(x);
    if (rHi <= rLo) return 0.5;
    return Math.max(0, Math.min(1, (rx - rLo) / (rHi - rLo)));
  };
  let acc = 0;
  for (const b of hist) {
    const belowLo = lo !== undefined && (loInclusive ? cmp(b.hi, lo) < 0 : cmp(b.hi, lo) <= 0);
    if (belowLo) continue;
    const aboveHi = hi !== undefined && (hiInclusive ? cmp(b.lo, hi) > 0 : cmp(b.lo, hi) >= 0);
    if (aboveHi) continue;
    // fraction of this bucket's span that falls inside [lo, hi)
    let start = lo === undefined ? 0 : pos(b, lo);
    let end = hi === undefined ? 1 : pos(b, hi);
    if (lo !== undefined && loInclusive && cmp(lo, b.lo) <= 0) start = 0;
    if (hi !== undefined && hiInclusive && cmp(hi, b.hi) >= 0) end = 1;
    if (hi !== undefined && hiInclusive && cmp(hi, b.hi) < 0) end = pos(b, hi);
    const frac = Math.max(0, Math.min(1, end - start));
    acc += b.count * frac;
  }
  return Math.max(0, Math.min(1, acc / total));
}

/** Pick the comparator for a column's collation; unknown collations fall back to BINARY. */
export function comparatorFor(collation) {
  const c = String(collation || 'BINARY').toUpperCase();
  if (collationRegistry.has(c)) {
    const r = collationRegistry.get(c);
    return { compare: r.compare, fold: r.fold, prefixSafe: r.prefixSafe, supported: true, name: c, registered: true };
  }
  if (BUILTIN_COLLATIONS[c]) {
    const b = BUILTIN_COLLATIONS[c];
    return { compare: b.compare, fold: b.fold, prefixSafe: b.prefixSafe, supported: true, name: c };
  }
  return { compare: compareBinary, fold: foldIdentity, prefixSafe: false, supported: false, name: c };
}

/** Names of collations that can use a prefix bound (built in + registered). */
export function prefixSafeCollations() {
  const names = Object.keys(BUILTIN_COLLATIONS).filter((n) => BUILTIN_COLLATIONS[n].prefixSafe);
  for (const [n, r] of collationRegistry) if (r.prefixSafe) names.push(n);
  return names;
}

/** Does `entryValue` start with `prefix` under the collation? */
function prefixMatches(entryValue, prefix, collation) {
  if (typeof entryValue !== 'string') return false;
  const info = comparatorFor(collation);
  const foldedEntry = info.fold(entryValue);
  if (typeof foldedEntry !== 'string') return false;
  return foldedEntry.startsWith(info.fold(prefix));
}

/** Compare an index entry against a key (scalar or array) using the index's orders. */
function compareEntry(entry, key, orders, collations) {
  const ks = Array.isArray(key) ? key : [key];
  for (let i = 0; i < ks.length; i += 1) {
    const cmp = comparatorFor(collations && collations[i]).compare;
    const c = cmp(entry[i], ks[i]) * (orders[i] ?? 1);
    if (c !== 0) return c;
  }
  return 0;
}

/**
 * Scan an index B-tree from `lower` upward, reading only the pages that can
 * contain entries in [lower, upper]. Interior pages are searched in order and
 * subtrees whose largest key is below `lower` are skipped entirely.
 * Returns { entries, pagesRead }.
 */
function scanIndex(bytes, header, rootPage, lower, upper, prefix, orders, upperExclusive = true, collations = null, col2Upper = null, col3Upper = null) {
  const out = [];
  let pagesRead = 0;
  let stop = false;

  let visited = 0;
  let skipped = 0;
  let prevLead;
  let prevLeadSeen = false;
  let prevKey2; // [col0, col1] of the previous entry, for the col3 group
  let prevKey2Seen = false;
  const leafEntries = (pg, pageStart, cells) => {
    for (const ptr of cells) {
      const [total, p] = readVarint(pg, ptr);
      const local = localSize(header, Number(total), true);
      const payload = readPayload(bytes, header, pageStart, p, local, Number(total));
      // per-leading-group early stop: within one leading value entries are
      // ordered by b, so once b passes col2's upper bound the rest of the group
      // is skipped using a partial decode (first two fields only). When the
      // leading value changes the b order restarts, so decoding resumes.
      if (col2Upper !== null || col3Upper !== null) {
        const first = decodeFirstN(payload, col3Upper !== null ? 3 : 2);
        if (col2Upper !== null && first.length >= 2) {
          const sameLead = prevLeadSeen && compareEntry([first[0]], [prevLead], [orders[0] ?? 1], [collations && collations[0]]) === 0;
          if (sameLead) {
            const c = compareEntry([first[1]], [col2Upper.value], [col2Upper.order ?? 1], [col2Upper.collation ?? 'BINARY']);
            if (c > 0 || (c === 0 && !col2Upper.inclusive)) { skipped += 1; continue; }
          }
          prevLead = first[0]; prevLeadSeen = true;
        }
        // col3: within a fixed (col0, col1) pair the entries are ordered by
        // col2, so once col2 passes col3's upper bound the rest of that pair
        // group can be skipped (the col2 order restarts when col1 changes).
        if (col3Upper !== null && first.length >= 3) {
          // pair identity must use the index comparators, not ===: under NOCASE
          // 'A' and 'a' are one group, and DESC indexes reverse the order.
          const c0 = comparatorFor(collations && collations[0]).compare;
          const c1 = comparatorFor(collations && collations[1]).compare;
          const samePair = prevKey2Seen
            && c0(first[0], prevKey2[0]) === 0
            && c1(first[1], prevKey2[1]) === 0;
          if (samePair) {
            const c = compareEntry([first[2]], [col3Upper.value], [col3Upper.order ?? 1], [col3Upper.collation ?? 'BINARY']);
            if (c > 0 || (c === 0 && !col3Upper.inclusive)) { skipped += 1; continue; }
          }
          prevKey2 = [first[0], first[1]]; prevKey2Seen = true;
        }
      }
      const entry = decodeRecord(payload);
      visited += 1;
      if (lower !== undefined && compareEntry(entry, lower, orders, collations) < 0) continue;
      if (upper !== undefined) {
        const c = compareEntry(entry, upper, orders, collations);
        if (c > 0 || (c === 0 && upperExclusive)) { stop = true; return; }
      }
      if (prefix !== undefined && prefix !== null) {
        if (!prefixMatches(entry[0], prefix, collations && collations[0])) {
          if (compareEntry(entry, prefix, orders, collations) > 0) { stop = true; return; }
          continue;
        }
      }
      out.push(entry);
    }
  };
  const visit = (pageNo) => {
    if (stop) return;
    const pg = page(bytes, header, pageNo);
    const pageStart = (pageNo - 1) * header.pageSize;
    pagesRead += 1;
    const type = pg[0];
    const { cells } = btreeCells(pg, 0, header, bytes);
    if (type === 0x0a) {
      leafEntries(pg, pageStart, cells);
    } else if (type === 0x02) {
      for (const ptr of cells) {
        const [total, p] = readVarint(pg, ptr + 4);
        const local = localSize(header, Number(total), true);
        const key = decodeRecord(readPayload(bytes, header, pageStart, p, local, Number(total)));
        if (lower !== undefined && compareEntry(key, lower, orders, collations) < 0) continue; // skip whole subtree
        visit(u32(pg, ptr));
        if (stop) return;
        // the interior key is itself an entry (it lives in no leaf)
        if (lower !== undefined && compareEntry(key, lower, orders, collations) < 0) continue;
        if (upper !== undefined) {
          const c = compareEntry(key, upper, orders, collations);
          if (c > 0 || (c === 0 && upperExclusive)) { stop = true; return; }
        }
        if (prefix !== undefined && prefix !== null) {
          if (!prefixMatches(key[0], prefix, collations && collations[0])) {
            if (compareEntry(key, prefix, orders, collations) > 0) { stop = true; return; }
            continue;
          }
        }
        out.push(key);
      }
      visit(u32(pg, 8));
    } else {
      throw new SqliteFormatError(`page ${pageNo}: unexpected index page type 0x${type.toString(16)}`);
    }
  };
  visit(rootPage);
  return { entries: out, pagesRead, visited, skipped };
}

/**
 * Exclusive upper bound for a TEXT prefix, byte-wise over UTF-8: increment the
 * last byte that is not 0xFF and keep the bytes before it. `abc` -> `abd`;
 * `café` (63 61 66 c3 a9) -> `cafê`. When the incremented bytes are not valid
 * UTF-8 on their own (`0x7F` -> `0x80`, `ÿ` c3 bf -> c4 00) the bound is
 * returned as a raw ByteBound so the scan can still compare bytes and stop at
 * the end of the prefix range. Returns undefined only when every byte is 0xFF.
 */
export function prefixUpperBound(prefix) {
  const bytes = Array.from(new TextEncoder().encode(prefix));
  for (let i = bytes.length - 1; i >= 0; i -= 1) {
    if (bytes[i] < 0xff) {
      const out = Uint8Array.from(bytes.slice(0, i + 1));
      out[i] += 1;
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(out);
      } catch {
        return new ByteBound(out);
      }
    }
  }
  return undefined;
}

/**
 * Count pages read to find table rows with rowid in [lower, upper] (inclusive
 * bounds; either may be undefined). Used by plan() to price the rowid path.
 */
function countTablePages(bytes, header, rootPage, lower, upper) {
  let pagesRead = 0;
  let stop = false;
  const visit = (pageNo) => {
    if (stop) return;
    const pg = page(bytes, header, pageNo);
    pagesRead += 1;
    const hdrOffset = pageNo === 1 ? 100 : 0;
    const type = pg[hdrOffset];
    const { cells } = btreeCells(pg, hdrOffset, header, bytes);
    if (type === 0x0d) {
      for (const ptr of cells) {
        const [rowid] = readVarint(pg, ptr);
        const r = Number(rowid);
        if (lower !== undefined && r < lower) continue;
        if (upper !== undefined && r > upper) { stop = true; return; }
      }
    } else if (type === 0x05) {
      for (const ptr of cells) {
        const child = u32(pg, ptr);
        const [key] = readVarint(pg, ptr + 4);
        if (lower !== undefined && Number(key) < lower) continue;
        if (upper !== undefined && Number(key) > upper) { stop = true; return; }
        visit(child);
        if (stop) return;
      }
      visit(u32(pg, hdrOffset + 8));
    } else {
      throw new SqliteFormatError(`page ${pageNo}: unexpected table page type 0x${type.toString(16)}`);
    }
  };
  visit(rootPage);
  return pagesRead;
}

/**
 * Cheap structural statistics for an index B-tree: page counts, height and
 * entries, without decoding full payloads beyond what is needed. Used by the
 * planner's cost model (cached per root page).
 */
function indexStats(bytes, header, rootPage) {
  let pages = 0; let entries = 0; let leafPages = 0; let height = 0; let maxDepth = 0;
  const visit = (pageNo, depth) => {
    const pg = page(bytes, header, pageNo);
    pages += 1;
    maxDepth = Math.max(maxDepth, depth);
    const type = pg[0];
    const { cellCount } = btreeCells(pg, 0, header, bytes);
    if (type === 0x0a) { leafPages += 1; entries += cellCount; }
    else if (type === 0x02) {
      entries += cellCount; // interior keys are entries too
      for (let i = 0; i < cellCount; i += 1) {
        const ptr = u16(pg, 12 + i * 2);
        visit(u32(pg, ptr), depth + 1);
      }
      visit(u32(pg, 8), depth + 1);
    }
  };
  visit(rootPage, 1);
  height = maxDepth;
  const entriesPerLeaf = leafPages > 0 ? Math.max(1, Math.ceil(entries / leafPages)) : Math.max(1, entries);
  return { pages, leafPages, entries, height, entriesPerLeaf };
}

/** Cheap structural stats for a table B-tree (rowid pages, height, rows). */
function tableStats(bytes, header, rootPage) {
  let pages = 0; let entries = 0; let leafPages = 0; let maxDepth = 0;
  const visit = (pageNo, depth) => {
    const pg = page(bytes, header, pageNo);
    pages += 1;
    maxDepth = Math.max(maxDepth, depth);
    const hdrOffset = pageNo === 1 ? 100 : 0;
    const type = pg[hdrOffset];
    const { cellCount } = btreeCells(pg, hdrOffset, header, bytes);
    if (type === 0x0d) { leafPages += 1; entries += cellCount; }
    else if (type === 0x05) {
      for (let i = 0; i < cellCount; i += 1) {
        const ptr = u16(pg, hdrOffset + 12 + i * 2);
        visit(u32(pg, ptr), depth + 1);
      }
      visit(u32(pg, hdrOffset + 8), depth + 1);
    }
  };
  visit(rootPage, 1);
  return { pages, leafPages, entries, height: maxDepth, entriesPerLeaf: leafPages > 0 ? Math.max(1, Math.ceil(entries / leafPages)) : Math.max(1, entries) };
}

/**
 * Build in-memory statistics for an index from the real leaf entries:
 * entry count, distinct leading keys, average entries per distinct key, and a
 * bounded deterministic sample of leading keys (stride through the sorted
 * entries) used as an equi-depth histogram.
 */
function analyzeIndex(bytes, header, ix) {
  const entries = walkIndex(bytes, header, ix.rootPage);
  const keys = entries.map((e) => e[0]);
  const distinctSet = new Set(keys.map((k) => (k instanceof Uint8Array ? `b:${k.length}:${k[0]}` : `${typeof k}:${String(k)}`)));
  const distinct = distinctSet.size;
  const sampleSize = Math.min(keys.length, 128);
  const stride = sampleSize > 0 ? Math.max(1, Math.floor(keys.length / sampleSize)) : 1;
  const sample = [];
  for (let i = 0; i < keys.length && sample.length < sampleSize; i += stride) sample.push(keys[i]);
  // full leading-tuple sample (first `columns.length` values) so a range on a
  // non-leading column can be estimated from real data instead of a rank guess.
  // Stratified: one entry per distinct leading value first (so a rare prefix
  // is always represented), then fill the remaining budget by stride.
  const TUPLE_CAP = 512;
  const keyId = (k) => (k instanceof Uint8Array ? `b:${k.length}:${k[0]}` : `${typeof k}:${String(k)}`);
  const tupleSample = [];
  const seen = new Set();
  for (const e of entries) {
    const id = keyId(e[0]);
    if (seen.has(id)) continue;
    seen.add(id);
    tupleSample.push(e.slice(0, ix.columns.length));
    if (tupleSample.length >= TUPLE_CAP) break;
  }
  // stride across the whole index (ceil, not floor) so the fill is spread out
  // instead of taking the first N entries
  const tStride = Math.max(1, Math.ceil(entries.length / Math.max(1, TUPLE_CAP - tupleSample.length)));
  for (let i = 0; i < entries.length && tupleSample.length < TUPLE_CAP; i += tStride) {
    const t = entries[i].slice(0, ix.columns.length);
    // avoid duplicates by leading tuple identity
    if (tupleSample.length >= TUPLE_CAP) break;
    tupleSample.push(t);
  }
  // per-column equi-depth histograms over the tuple sample: sort that column's
  // values, split into equal-count buckets, keep bounds + count. Deterministic.
  const tupleHistograms = [];
  for (let col = 0; col < ix.columns.length; col += 1) {
    const vals = tupleSample.map((t) => t[col]).filter((v) => v !== undefined);
    const cmp = comparatorFor(ix.collations && ix.collations[col]).compare;
    vals.sort(cmp);
    const nBuckets = Math.min(16, Math.max(1, Math.floor(Math.sqrt(vals.length || 1))));
    const hb = [];
    for (let b = 0; b < nBuckets; b += 1) {
      const start = Math.floor((b * vals.length) / nBuckets);
      const end = Math.floor(((b + 1) * vals.length) / nBuckets);
      if (end <= start) continue;
      hb.push({ lo: vals[start], hi: vals[end - 1], count: end - start });
    }
    // keep the sorted sample values on the histogram so a range fraction can
    // count order statistics exactly; the bucket interpolation above is only
    // the fallback for a range the sample does not cover. Non-enumerable so
    // the public histogram shape (lo/hi/count buckets) is unchanged.
    Object.defineProperty(hb, 'values', { value: vals, enumerable: false });
    tupleHistograms.push(hb);
  }
  const buckets = [];
  const bucketCount = Math.min(16, Math.max(1, Math.floor(Math.sqrt(sample.length || 1))));
  for (let b = 0; b < bucketCount; b += 1) {
    const lo = sample[Math.floor((b * sample.length) / bucketCount)];
    const hi = sample[Math.min(sample.length - 1, Math.floor(((b + 1) * sample.length) / bucketCount) - 1)];
    buckets.push({ lo, hi, count: Math.ceil(entries.length / bucketCount) });
  }
  return {
    entries: entries.length, distinct,
    avgPerKey: distinct > 0 ? entries.length / distinct : 0,
    sample, tupleSample, tupleHistograms, buckets, unique: ix.unique,
  };
}

/**
 * Estimate matched entries from real statistics (sample density), instead of
 * the key-rank guess. Falls back to null when no stats exist.
 */
function estimateMatchedFromStats(hist, constraints, ix, stats) {
  if (!hist || hist.entries === 0) return null;
  const cmp = comparatorFor(ix.collations && ix.collations[0]).compare;
  const hasEq = constraints.eq !== undefined && constraints.eq !== null;
  const hasRange = ['gte', 'gt', 'lt', 'lte'].some((k) => constraints[k] !== undefined && constraints[k] !== null);
  const hasPrefix = constraints.prefix !== undefined && constraints.prefix !== null;
  const scale = (hits) => (hits === 0 ? 0 : Math.max(1, Math.round((hits * hist.entries) / hist.sample.length)));
  if (hasEq) {
    if (hist.unique) return 1;
    const hits = hist.sample.filter((k) => cmp(k, constraints.eq) === 0).length;
    return Math.max(1, scale(hits) || Math.round(hist.avgPerKey));
  }
  if (hasRange || hasPrefix) {
    let lo; let hi;
    if (hasRange) {
      if (constraints.gte !== undefined) lo = constraints.gte;
      if (constraints.gt !== undefined) lo = constraints.gt;
      if (constraints.lt !== undefined) hi = constraints.lt;
      if (constraints.lte !== undefined) hi = constraints.lte;
    } else {
      lo = comparatorFor(ix.collations && ix.collations[0]).fold(constraints.prefix);
      hi = prefixUpperBound(comparatorFor(ix.collations && ix.collations[0]).fold(constraints.prefix));
    }
    const hits = hist.sample.filter((k) => {
      if (lo !== undefined && cmp(k, lo) < 0) return false;
      if (hi !== undefined && cmp(k, hi) >= 0) return false;
      return true;
    }).length;
    return Math.max(1, scale(hits));
  }
  return hist.entries;
}

/** Normalise a key to a 0..1 rank for a rough range selectivity estimate. */
function keyRank(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.max(0, Math.min(1, Math.log10(Math.abs(v) + 1) / 12)) : 0.5;
  if (typeof v === 'string') {
    const b = new TextEncoder().encode(v);
    let r = 0;
    for (let i = 0; i < Math.min(b.length, 8); i += 1) r = r * 256 + b[i];
    return r / 256 ** 8;
  }
  return 0.5;
}

/** Estimate how many index entries satisfy `constraints`, from stats only. */
function estimateMatched(stats, constraints, ix) {
  const hasEq = constraints.eq !== undefined && constraints.eq !== null;
  const hasRange = ['gte', 'gt', 'lt', 'lte'].some((k) => constraints[k] !== undefined && constraints[k] !== null);
  const hasPrefix = constraints.prefix !== undefined && constraints.prefix !== null;
  if (hasEq) {
    if (ix.unique) return 1;
    return stats.entriesPerLeaf; // duplicates cluster in one leaf
  }
  let lo; let hi;
  if (hasRange) {
    if (constraints.gte !== undefined) lo = keyRank(constraints.gte);
    if (constraints.gt !== undefined) lo = keyRank(constraints.gt);
    if (constraints.lt !== undefined) hi = keyRank(constraints.lt);
    if (constraints.lte !== undefined) hi = keyRank(constraints.lte);
  } else if (hasPrefix) {
    lo = keyRank(constraints.prefix);
    const ub = prefixUpperBound(comparatorFor(ix.collations && ix.collations[0]).fold(constraints.prefix));
    hi = ub === undefined ? 1 : (ub instanceof ByteBound ? keyRank(new TextDecoder().decode(ub.bytes)) : keyRank(ub));
  }
  if (lo === undefined && hi === undefined) return stats.entries;
  if (lo === undefined) lo = 0;
  if (hi === undefined) hi = 1;
  const fraction = Math.max(0, Math.min(1, hi - lo));
  return Math.max(1, Math.round(stats.entries * fraction));
}

/** Fraction of the key space covered by the leading-column bounds (0..1). */
function leadingFraction(c) {
  const lo = c.gte ?? c.gt; const hi = c.lt ?? c.lte;
  if (lo === undefined && hi === undefined) return c.prefix ? 0.1 : 1;
  if (lo !== undefined && hi !== undefined) return Math.max(0.01, Math.min(1, Math.abs(keyRank(hi) - keyRank(lo))));
  return 0.25;
}

/** Fraction of the second-column key space covered by a col2 bound object. */
function col2Fraction(c2, order) {
  const lo = c2.gte ?? c.gt; const hi = c2.lt ?? c.lte;
  if (lo !== undefined && hi !== undefined) return Math.max(0.01, Math.min(1, Math.abs(keyRank(hi) - keyRank(lo))));
  if (lo !== undefined || hi !== undefined) return 0.25;
  return c2.prefix ? 0.1 : 1;
}

/** Open a database file buffer: { header, tables }. */
export function openDatabase(bytes) {
  const header = readHeader(bytes);
  if (header.encoding !== 'utf-8') throw new SqliteFormatError(`unsupported text encoding ${header.encoding}`);
  const entries = readSchema(bytes, header);
  const tables = entries.filter((e) => e.type === 'table').map((t) => {
    let shape;
    try {
      shape = tableShape(t);
    } catch (e) {
      if (e instanceof SqlParseError) throw new SqlParseError(`cannot parse SQL for table ${t.name}: ${e.message}`);
      throw e;
    }
    return { ...t, columns: shape.columns, rowidAlias: shape.rowidAlias, withoutRowid: shape.withoutRowid, virtual: shape.virtual, tablePk: shape.tablePk, shape };
  });

  // Secondary indexes: explicit ones carry SQL; automatic ones (UNIQUE
  // constraints, PKs of WITHOUT ROWID tables) have NULL SQL and are matched to
  // the table's constraint order — the same order SQLite names them
  // sqlite_autoindex_<table>_<n>.
  const autoIndexes = tables.map((t) => ({ table: t, cols: t.shape ? uniqueConstraints(t.shape) : [] }));
  const indexEntries = entries.filter((e) => e.type === 'index').map((e) => {
    const table = tables.find((t) => t.name === e.tableName) || null;
    let columns = null; let orders = null; let collations = null; let unique = false; let where = null; let auto = false; let parseError = null;
    if (e.sql === null || e.sql === undefined) {
      auto = true;
      // derive the ordinal from the auto-index name: sqlite_autoindex_<table>_<n>
      const m = /^sqlite_autoindex_(.*)_(\d+)$/.exec(e.name);
      const n = m ? Number(m[2]) : 1;
      const rec = autoIndexes.find((a) => a.table.name === e.tableName);
      if (rec && rec.cols[n - 1]) columns = rec.cols[n - 1].slice();
      if (columns) { orders = columns.map(() => 1); collations = columns.map(() => 'BINARY'); }
      unique = true;
    } else {
      try {
        const parsed = parseCreateIndex(e.sql);
        columns = parsed.columns; orders = parsed.orders; collations = parsed.collations; unique = parsed.unique; where = parsed.where;
      } catch (err) {
        parseError = err.message;
      }
    }
    return { ...e, table: e.tableName, columns, orders, collations, unique, where, auto, parseError, rootPage: e.rootPage };
  });
  const indexesFor = (tableName) => indexEntries.filter((x) => x.table === tableName);
  let statsCache = null; // built by analyze(); in-memory only
  let stat1Cache = null; // read by readSqliteStat1() from a persisted sqlite_stat1 table
  const find = (tableName) => {
    const t = tables.find((x) => x.name === tableName);
    if (!t) throw new SqliteFormatError(`no such table: ${tableName}`);
    return t;
  };
  return {
    header,
    tables,
    /** Column names of `table` (from its CREATE TABLE SQL). */
    columns(tableName) {
      const t = find(tableName);
      if (!t.columns) throw new SqlParseError(`table ${t.name} is a virtual table; columns are not read`);
      return t.columns.slice();
    },
    /** Rows of `table` as plain JS arrays in declared column order. */
    rows(tableName) {
      const t = find(tableName);
      if (t.withoutRowid) {
        // Rows live in the table's own root page as an index B-tree, in PK
        // order. SQLite requires a PRIMARY KEY on WITHOUT ROWID tables; if
        // this reader could not identify it, return the records as stored
        // (key order) instead of guessing a column permutation.
        if (!t.columns) throw new SqliteFormatError(`table ${t.name} is WITHOUT ROWID but its columns could not be parsed`);
        const recs = walkIndex(bytes, header, t.rootPage);
        if (!t.tablePk) return recs;
        const order = indexRecordOrder(t.columns, t.tablePk);
        return recs.map((rec) => order.map((colIdx) => rec[colIdx] ?? null));
      }
      return walkTable(bytes, header, t.rootPage).map((r) => {
        const v = r.values.slice();
        if (t.rowidAlias !== -1) v[t.rowidAlias] = r.rowid;
        return v;
      });
    },
    /** Rows of `table` as objects keyed by column name. */
    records(tableName) {
      const t = find(tableName);
      if (!t.columns) throw new SqlParseError(`table ${t.name} is a virtual table; use rows() or read columns yourself`);
      return this.rows(tableName).map((v) => {
        const o = {};
        for (let i = 0; i < t.columns.length; i += 1) o[t.columns[i]] = v[i] === undefined ? null : v[i];
        return o;
      });
    },
    /**
     * Range / prefix seek over a secondary index. Returns entries in index key
     * order (the order the B-tree stores them) — it walks the whole index and
     * filters, so it is O(entries), not a real B-tree seek.
     *   eq     value (or array) the leading columns must equal
     *   gte    lower bound, inclusive (scalar or array, compared per column)
     *   lt     upper bound, exclusive (scalar or array)
     *   prefix string prefix of the leading TEXT column
     * Bounds honour the index's declared ASC/DESC order.
     */
    seek(indexName, { eq, eqAny, anyOf, gte, gt, lt, lte, prefix, col2, col3 } = {}) {
      // OR of mixed columns on the same index: `(a = 'g3') OR (b = 'k020')`.
      // Each branch is its own constraint object and its own descent; the
      // entries are concatenated and deduped by full entry, the counters sum.
      // (The branches may overlap, so the row count is deduped but the page
      // count is the sum of the descents — recorded in the limits.)
      if (Array.isArray(anyOf) && anyOf.length > 0) {
        const out = []; const seen = new Set();
        let pagesRead = 0; let visited = 0; let skipped = 0;
        for (const br of anyOf) {
          const got = this.seek(indexName, br);
          pagesRead += got.pagesRead; visited += got.visited; skipped += got.skipped;
          for (const r of got) {
            const k = r.map((v) => (v instanceof Uint8Array ? `b:${v.join(',')}` : String(v))).join('\u0000');
            if (seen.has(k)) continue;
            seen.add(k); out.push(r);
          }
        }
        Object.defineProperty(out, 'pagesRead', { value: pagesRead, enumerable: false });
        Object.defineProperty(out, 'visited', { value: visited, enumerable: false });
        Object.defineProperty(out, 'skipped', { value: skipped, enumerable: false });
        return out;
      }
      // OR of equalities on the leading column: one descent per value, the
      // entries concatenated and deduped by full entry (same row cannot be
      // returned twice for two different leading values, but a self-join style
      // duplicate is still removed). Estimates are summed by the caller.
      if (Array.isArray(eqAny) && eqAny.length > 0) {
        // With an `eq` prefix this is `a = v AND (b = v1 OR b = v2)`: each
        // descent fixes the prefix and one OR value on the next column.
        const eqPrefix = eq === undefined || eq === null ? null : (Array.isArray(eq) ? eq : [eq]);
        // No eq prefix but a leading range: the OR values apply to the NEXT
        // column, so each branch is the same leading range plus a col2
        // equality. (Before: `eqOne` became the OR value, which read as a
        // leading equality and returned 0 rows for `a>='g0' AND a<'g3' AND
        // (b='k000' OR b='k012')` — brute force 40.)
        // Nested-array values (`eqAny: [['g3']]`) are leading-column keys
        // and a scalar range then applies to the next column; flat scalar
        // values with a leading range are next-column values.
        const flatVals = eqAny.every((v) => !Array.isArray(v));
        const rangeLead = !eqPrefix && flatVals && (gte !== undefined || gt !== undefined
          || lt !== undefined || lte !== undefined || (prefix !== undefined && prefix !== null));
        const out = []; const seen = new Set();
        let pagesRead = 0; let visited = 0; let skipped = 0;
        for (const e of eqAny) {
          // values are wrapped as an eq array either way: `eqAny: ['g3']`
          // must estimate like `eq: ['g3']`, not like the scalar `eq: 'g3'`
          // (which took a different stat1 branch, 91 vs 90 on comp.db).
          const eqOne = eqPrefix ? [...eqPrefix, e] : (Array.isArray(e) ? e : [e]);
          const cons = rangeLead
            ? { gte, gt, lt, lte, prefix, col2: { gte: e, lte: e }, col3 }
            : { eq: eqOne, gte, gt, lt, lte, prefix, col2, col3 };
          const got = this.seek(indexName, cons);
          pagesRead += got.pagesRead; visited += got.visited; skipped += got.skipped;
          for (const r of got) {
            const k = r.map((v) => (v instanceof Uint8Array ? `b:${v.join(',')}` : String(v))).join('\u0000');
            if (seen.has(k)) continue;
            seen.add(k); out.push(r);
          }
        }
        Object.defineProperty(out, 'pagesRead', { value: pagesRead, enumerable: false });
        Object.defineProperty(out, 'visited', { value: visited, enumerable: false });
        Object.defineProperty(out, 'skipped', { value: skipped, enumerable: false });
        return out;
      }
      const ix = indexEntries.find((x) => x.name === indexName);
      if (!ix) throw new SqliteFormatError(`no such index: ${indexName}`);
      if (!ix.rootPage) throw new SqliteFormatError(`index ${indexName} has no root page`);
      const orders = ix.orders || (ix.columns ? ix.columns.map(() => 1) : null);
      const collations = ix.collations || (ix.columns ? ix.columns.map(() => 'BINARY') : null);
      if (!ix.columns || !orders) throw new SqliteFormatError(`index ${indexName} has no parsed columns`);
      if (prefix !== undefined && prefix !== null) {
        if (typeof prefix !== 'string') throw new SqliteFormatError('prefix must be a string');
        if (orders[0] === -1) throw new SqliteFormatError('prefix seek needs an ASC leading column');
        const info = comparatorFor(collations[0]);
        if (!info.prefixSafe) {
          throw new SqliteFormatError(`prefix seek needs a byte-prefix-safe collation on the leading column (${info.name} is not; prefix-safe: ${prefixSafeCollations().join(', ')})`);
        }
      }
      // Bounds may be scalars (on the leading column) or arrays (per column).
      // `eq` plus a scalar range means: fix the eq columns, then range on the
      // next column — `eq: ['p'], gte: 'q'` -> lower bound ['p', 'q'].
      const eqArr = eq === undefined || eq === null ? null : (Array.isArray(eq) ? eq : [eq]);
      const withPrefix = (b) => {
        if (b === undefined || b === null) return b;
        if (eqArr && !Array.isArray(b) && eqArr.length >= 1) return [...eqArr, b];
        return b;
      };
      let lower; let upper;
      if (gte !== undefined && gte !== null) lower = withPrefix(gte);
      else if (gt !== undefined && gt !== null) lower = withPrefix(gt);
      else if (eqArr) lower = eqArr;
      else if (prefix !== undefined && prefix !== null) lower = comparatorFor(collations[0]).fold(prefix);
      if (lt !== undefined && lt !== null) upper = withPrefix(lt);
      else if (lte !== undefined && lte !== null) upper = withPrefix(lte);
      else if (prefix !== undefined && prefix !== null) {
        const fold = (v) => comparatorFor(collations[0]).fold(v);
        const ub = prefixUpperBound(fold(prefix));
        upper = eqArr && eqArr.length >= 1 ? (ub === undefined ? undefined : [...eqArr, ub]) : ub;
      }

      // col2 bound into the descent: for a leading-column range (not an eq
      // array) the lower bound is the lexicographic pair [leadLower, col2Lower]
      // so the scan starts at the first entry with b >= col2.gte and skips the
      // earlier b's of the leading column; the col2 upper stays a filter because
      // b resets for the next leading value.
      let scanLower = lower;
      if (col2 && col2 !== null && !eqArr && Array.isArray(lower) === false && lower !== undefined
          && (col2.gte !== undefined || col2.gt !== undefined)) {
        scanLower = [lower, col2.gte ?? col2.gt];
      }
      let col3Upper = null;
      let col3Lower = null;
      if (col3 && col3 !== null && ix.columns.length >= 3) {
        const o3 = { order: orders[2] ?? 1, collation: collations[2] ?? 'BINARY' };
        if (col3.lt !== undefined) col3Upper = { value: col3.lt, inclusive: false, ...o3 };
        else if (col3.lte !== undefined) col3Upper = { value: col3.lte, inclusive: true, ...o3 };
        if (col3.gte !== undefined) col3Lower = { value: col3.gte, inclusive: true, ...o3 };
        else if (col3.gt !== undefined) col3Lower = { value: col3.gt, inclusive: false, ...o3 };
      }
      // col3 lower into the descent: when the leading column is an eq array
      // (col0 fixed) and col1 has a bound, the scan can start at
      // [col0, col1Lower, col3Lower] instead of the first col2 of that col1.
      if (col3Lower && eqArr && eqArr.length >= 1 && scanLower !== undefined) {
        const base = Array.isArray(scanLower) ? scanLower.slice() : [scanLower];
        if (base.length >= 2) scanLower = [...base.slice(0, 2), col3Lower.value];
      }
      // col3 upper into the descent: with eq on col0 and a bound on col1 the
      // upper key [col0, col1Upper] is extended to [col0, col1Upper, col3Upper].
      // Every entry with col1 strictly below col1Upper compares smaller than
      // that key, so the scan can stop there instead of walking the tail of
      // each (col0, col1) group. The bound is inclusive only when both the col1
      // and col3 bounds include their endpoints.
      let scanUpper = upper;
      let scanUpperExclusive = upper === undefined ? true : !(lte !== undefined && lte !== null);
      if (col3Upper && eqArr && eqArr.length >= 1 && upper !== undefined) {
        const base = Array.isArray(upper) ? upper.slice() : [upper];
        if (base.length === 2) {
          scanUpper = [...base, col3Upper.value];
          const col1Incl = lte !== undefined && lte !== null;
          scanUpperExclusive = !(col1Incl && col3Upper.inclusive);
        }
      }
      let col2Upper = null;
      if (col2 && col2 !== null && ix.columns.length >= 2) {
        if (col2.lt !== undefined) col2Upper = { value: col2.lt, inclusive: false, order: orders[1] ?? 1, collation: collations[1] ?? 'BINARY' };
        else if (col2.lte !== undefined) col2Upper = { value: col2.lte, inclusive: true, order: orders[1] ?? 1, collation: collations[1] ?? 'BINARY' };
      }
      const inclusiveUpper = lte !== undefined && lte !== null;
      const scan = scanIndex(bytes, header, ix.rootPage, scanLower, scanUpper, prefix ?? null, orders, scanUpperExclusive, collations, col2Upper, col3Upper);
      let entries = scan.entries;
      // gt excludes the bound itself; eq keeps only exact leading-column matches
      if (gt !== undefined && gt !== null) {
        const bound = withPrefix(gt);
        entries = entries.filter((e) => compareEntry(e, bound, orders, collations) > 0);
      }
      if (eqArr) entries = entries.filter((e) => compareEntry(e, eqArr, orders, collations) === 0);
      // a scalar upper/lower bound on the next column after an eq prefix is
      // exact in scanIndex, EXCEPT when a col3 upper bound extended the scan
      // key to [col0, col1Upper, col3Upper]: entries with col1 == col1Upper
      // and col3 below col3Upper then compare smaller than the key and were
      // included (found by fuzzing comp3: lt k042 + col3 lt v36 returned 140
      // where 120 match). Post-filter col1 against the scalar bounds when
      // there is an eq prefix, using the index order/collation.
      if (eqArr && (gt !== undefined || lt !== undefined || lte !== undefined)) {
        const o1 = [orders[eqArr.length] ?? 1];
        const c1 = [collations[eqArr.length] ?? 'BINARY'];
        const gtB = gt !== undefined ? withPrefix(gt) : null;
        const ltB = lt !== undefined ? withPrefix(lt) : null;
        const lteB = lte !== undefined ? withPrefix(lte) : null;
        entries = entries.filter((e) => {
          const v = [e[eqArr.length]];
          if (gtB !== null && compareEntry(v, [gtB[eqArr.length]], o1, c1) <= 0) return false;
          if (ltB !== null && compareEntry(v, [ltB[eqArr.length]], o1, c1) >= 0) return false;
          if (lteB !== null && compareEntry(v, [lteB[eqArr.length]], o1, c1) > 0) return false;
          return true;
        });
      }
      // a bound on the second column when the leading column is a range (or eq):
      // col2 = { gte, gt, lt, lte, prefix } applies to entry[1]
      if (col3 !== undefined && col3 !== null) {
        if (ix.columns.length < 3) throw new SqliteFormatError(`index ${indexName} has no third column for col3 bounds`);
        const c3Orders = [orders[2] ?? 1]; const c3Coll = [collations[2] ?? 'BINARY'];
        const c3Lower = col3.gte ?? col3.gt ?? null; const c3Upper = col3.lt ?? col3.lte ?? null;
        entries = entries.filter((e) => {
          const v = e[2];
          if (c3Lower !== null && compareEntry([v], c3Lower, c3Orders, c3Coll) < 0) return false;
          if (c3Lower !== null && col3.gt !== undefined && compareEntry([v], c3Lower, c3Orders, c3Coll) === 0) return false;
          if (c3Upper !== null && col3.lte !== undefined && compareEntry([v], c3Upper, c3Orders, c3Coll) > 0) return false;
          if (c3Upper !== null && col3.lt !== undefined && compareEntry([v], c3Upper, c3Orders, c3Coll) >= 0) return false;
          if (col3.prefix !== undefined && col3.prefix !== null && !prefixMatches(v, col3.prefix, c3Coll[0])) return false;
          return true;
        });
      }
      if (col2 !== undefined && col2 !== null) {
        if (ix.columns.length < 2) throw new SqliteFormatError(`index ${indexName} has no second column for col2 bounds`);
        const c2Orders = [orders[1] ?? 1];
        const c2Coll = [collations[1] ?? 'BINARY'];
        const c2Lower = col2.gte ?? col2.gt ?? null;
        const c2Upper = col2.lt ?? col2.lte ?? null;
        entries = entries.filter((e) => {
          const v = e[1];
          if (c2Lower !== null && compareEntry([v], c2Lower, c2Orders, c2Coll) < 0) return false;
          if (c2Lower !== null && col2.gt !== undefined && compareEntry([v], c2Lower, c2Orders, c2Coll) === 0) return false;
          if (c2Upper !== null && col2.lte !== undefined && compareEntry([v], c2Upper, c2Orders, c2Coll) > 0) return false;
          if (c2Upper !== null && col2.lt !== undefined && compareEntry([v], c2Upper, c2Orders, c2Coll) >= 0) return false;
          if (col2.prefix !== undefined && col2.prefix !== null) {
            if (!prefixMatches(v, col2.prefix, c2Coll[0])) return false;
          }
          return true;
        });
      }
      Object.defineProperty(entries, 'pagesRead', { value: scan.pagesRead, enumerable: false });
      Object.defineProperty(entries, 'visited', { value: scan.visited, enumerable: false });
      Object.defineProperty(entries, 'skipped', { value: scan.skipped, enumerable: false });
      return entries;
    },
    /**
     * Read the persisted `sqlite_stat1` table (written by SQLite's ANALYZE):
     * rows are { tbl, idx, stat } where stat is a space-separated list whose
     * first value is the row count and the second is the average number of
     * rows per distinct key (the rest are per-column prefix averages).
     * Returns a Map indexName -> { tbl, stat: string, rows, avgPerKey, raw }.
     */
    readSqliteStat1() {
      const t = tables.find((x) => x.name === 'sqlite_stat1');
      if (!t) return null;
      const rows = walkTable(bytes, header, t.rootPage).map((r) => r.values);
      const map = new Map();
      for (const [tbl, idx, stat] of rows) {
        if (typeof idx !== 'string' || typeof stat !== 'string') continue;
        const parts = stat.trim().split(/\s+/).map(Number);
        map.set(idx, { tbl, stat, rows: parts[0] || 0, avgPerKey: parts[1] || 0, prefixAvgs: parts.slice(1), raw: parts });
      }
      stat1Cache = map;
      return map;
    },
    /**
     * Build statistics from the real page structure (a full scan): per table
     * row count, per index entry count, distinct leading keys, average rows
     * per distinct key, and a bounded deterministic key sample (equi-depth
     * histogram). Stored in memory only; no ANALYZE persistence.
     */
    analyze() {
      const out = { tables: {}, indexes: {}, builtAt: 'in-memory' };
      for (const t of tables) {
        if (t.virtual) continue;
        try {
          const ts = tableStats(bytes, header, t.rootPage);
          out.tables[t.name] = { rows: ts.entries, pages: ts.pages, height: ts.height };
        } catch { /* unreadable table */ }
      }
      for (const ix of indexEntries) {
        if (!ix.columns || !ix.columns.length || !ix.rootPage || ix.where) continue;
        try {
          const st = indexStats(bytes, header, ix.rootPage);
          const hist = analyzeIndex(bytes, header, ix);
          const entriesKeys = walkIndex(bytes, header, ix.rootPage).map((e) => e.slice(0, ix.columns.length));
          // per-prefix distinct counts: how many distinct tuples of the first k columns
          const prefixDistinct = [];
          for (let k = 1; k <= ix.columns.length; k += 1) {
            const set = new Set(entriesKeys.map((r) => r.slice(0, k).join('\u0000')));
            prefixDistinct.push(set.size);
          }
          out.indexes[ix.name] = { table: ix.table, entries: hist.entries, distinct: hist.distinct, avgPerKey: hist.avgPerKey, height: st.height, entriesPerLeaf: st.entriesPerLeaf, buckets: hist.buckets, sample: hist.sample, tupleSample: hist.tupleSample, tupleHistograms: hist.tupleHistograms, unique: hist.unique, columns: ix.columns.slice(), prefixDistinct };
        } catch { /* unreadable index */ }
      }
      statsCache = out;
      return out;
    },
    /** Statistics built by analyze(), or null if analyze() has not been called. */
    stats() {
      return statsCache;
    },
    /**
     * Rank the access paths for a table given the same constraint object seek()
     * takes ({ eq, gte, gt, lt, lte, prefix } on the leading column).
     * Uses a cost model: per-index entry count + B-tree height + entries per
     * leaf give `estimatedPagesRead = height + ceil(matched / entriesPerLeaf)`.
     * The real descent is also run as a cross-check and reported as
     * `measuredPagesRead` (pass { measured: true } to sort by measurement).
     */
    plan(tableName, constraints = {}, options = {}) {
      const t = find(tableName);
      const cands = [];
      const deadEnds = [];
      // OR across DIFFERENT indexes: `anyOf` branches are normally served by
      // one index (slice 35), but `(name='apple') OR (sku='B2')` has each
      // branch on its own index. Applying both branches to every index reads
      // the OR value as that index's leading column and returns one branch
      // only (probe on indexes.db: 12 of 16 cases wrong, 16 rows returned
      // where brute force says 28). When the branches pick different indexes,
      // run each branch on its own index and union the rowids instead.
      let crossIndex = null;
      if (Array.isArray(constraints.anyOf) && constraints.anyOf.length > 1) {
        const picks = [];
        for (const br of constraints.anyOf) {
          const sub = this.plan(tableName, br);
          // a branch may be a plain index equality/range OR a rowid equality
          // (`eq: 1` is the rowid alias, not an index column) — a rowid branch
          // mixed with an index branch is still a union, and the gate used to
          // reject it (probe: `rowid=1 OR sku='B2'` returned 1 row vs brute 2).
          // a dead branch (no rows at all) is still a branch: it contributes
          // 0 rows, but it must not cancel the union (probe: a 4-branch anyOf
          // with a 'NOPE' branch returned 1 row where brute force says 2-3;
          // 36 of 100 dead-branch cases wrong). Prefer a live candidate; fall
          // back to the dead-end candidate so its index is still a pick.
          const best = sub.find((c) => (c.kind === 'index' || c.kind === 'rowid') && !c.deadEnd)
            || sub.find((c) => c.kind === 'index' || c.kind === 'rowid');
          if (!best) { picks.length = 0; break; }
          picks.push({ ix: best.name, kind: best.kind, br, est: best.estimatedMatched, estPages: best.estimatedPagesRead });
        }
        if (picks.length === constraints.anyOf.length && new Set(picks.map((p) => p.ix)).size > 1) crossIndex = picks;
      }
      if (crossIndex) {
        const out = new Set(); let pagesRead = 0; let visited = 0; let skipped = 0;
        let estMatched = 0; let estPages = 0; const parts = [];
        for (const pk of crossIndex) {
          if (pk.kind === 'rowid') {
            // a rowid branch: the row exists or it does not (the table scan
            // is the honest check; the single-row candidate assumes 1).
            const exists = this.rowids(tableName).includes(pk.br.eq);
            const got = exists ? 1 : 0;
            const rp = exists ? countTablePages(bytes, header, t.rootPage, pk.br.eq, pk.br.eq) : 0;
            pagesRead += rp; visited += exists ? 1 : 0;
            estMatched += pk.est; estPages += pk.estPages;
            parts.push({ index: 'rowid', matched: got, estimatedMatched: pk.est });
            if (exists) out.add(String(pk.br.eq));
            continue;
          }
          const got = this.seek(pk.ix, pk.br);
          pagesRead += got.pagesRead; visited += got.visited; skipped += got.skipped;
          estMatched += pk.est; estPages += pk.estPages;
          parts.push({ index: pk.ix, matched: got.length, estimatedMatched: pk.est });
          for (const r of got) {
            // Dedupe by ROW IDENTITY, not the whole entry: a WITHOUT ROWID
            // index entry is [index cols..., PK cols...], so the same row
            // looks different on two indexes. Its identity is the trailing
            // PK columns (`tablePk.length` of them). Probe: `a='apple' OR
            // b='x1'` on wr2.db returned 2 rows where brute force says 1 —
            // 16 of 58 WITHOUT ROWID cases wrong.
            const pkLen = t.withoutRowid && Array.isArray(t.tablePk) ? t.tablePk.length : 0;
            const idVals = t.withoutRowid
              ? (pkLen > 0 ? r.slice(r.length - pkLen) : r)
              : [r[r.length - 1]];
            const key = idVals.map((v) => (v instanceof Uint8Array ? `b:${v.join(',')}` : String(v))).join('\u0000');
            out.add(key);
          }
        }
        const matched = out.size;
        const firstIx = crossIndex.find((p) => p.kind === 'index');
        const stats = firstIx
          ? indexStats(bytes, header, (indexesFor(tableName).find((x) => x.name === firstIx.ix)).rootPage)
          : tableStats(bytes, header, t.rootPage);
        cands.push({
          kind: 'union', name: crossIndex.map((p) => p.ix).join(' + '),
          columns: crossIndex.flatMap((p) => {
            if (p.kind === 'rowid') return [t.columns[t.rowidAlias]];
            const ix = indexEntries.find((x) => x.name === p.ix); return ix.columns.slice();
          }),
          estimatedPagesRead: estPages, estimatedMatched: estMatched, estimateSource: 'stats',
          measuredPagesRead: pagesRead, matched, branches: parts,
          stats: { entries: stats.entries, height: stats.height, entriesPerLeaf: stats.entriesPerLeaf },
        });
      }
      for (const ix of indexesFor(tableName)) {
        if (crossIndex) continue;
        if (!ix.columns || ix.columns.length === 0) continue;
        if (!ix.orders || ix.orders.length === 0) continue;
        if (ix.where) continue; // partial index: cannot be used without a predicate check
        if (constraints.prefix !== undefined && constraints.prefix !== null) {
          if (ix.orders[0] === -1) continue;
          if (!comparatorFor(ix.collations && ix.collations[0]).prefixSafe) continue;
        }
        if (constraints.eq === undefined && constraints.eqAny === undefined && constraints.anyOf === undefined && constraints.gte === undefined && constraints.gt === undefined
            && constraints.lt === undefined && constraints.lte === undefined && (constraints.prefix === undefined || constraints.prefix === null)
            && constraints.col2 === undefined && constraints.col3 === undefined) continue;
        if (constraints.col2 !== undefined && ix.columns.length < 2) continue;
        if (constraints.col3 !== undefined && ix.columns.length < 3) continue;
        try {
          const got = this.seek(ix.name, constraints);
          // A descent that returns 0 rows is still a usable plan: the index can
          // serve the bounds and the answer is genuinely empty. It used to be
          // dropped silently, so a truly empty intersection never reached the
          // histogram-chain fallback and plan() returned no candidate at all.
          // Keep it out of the ranked list (a 0-row index must not displace a
          // real candidate), but remember it and surface it when nothing else
          // survives — see `deadEnds` below.
          const deadEnd = got.length === 0;
          const stats = indexStats(bytes, header, ix.rootPage);
          const hist = statsCache && statsCache.indexes[ix.name] ? statsCache.indexes[ix.name] : null;
          const fromStats = hist ? estimateMatchedFromStats(hist, constraints, ix, stats) : null;
          // sqlite_stat1 gives a table-wide average rows-per-key; it is only a
          // useful match estimate for an equality on a non-unique index.
          const stat1 = stat1Cache && stat1Cache.get(ix.name) ? stat1Cache.get(ix.name) : null;
          const hasEqOnly = constraints.eq !== undefined && constraints.eq !== null
            && constraints.gte === undefined && constraints.gt === undefined && constraints.lt === undefined && constraints.lte === undefined
            && (constraints.prefix === undefined || constraints.prefix === null);
          // multi-column equality: the leading k columns are fixed, so the
          // estimate is entries / distinct(prefix k) from analyze() stats.
          const eqCols = Array.isArray(constraints.eq) ? constraints.eq.length : 1;
          const eqIsArray = Array.isArray(constraints.eq);
          let estMatched; let source;
          // sqlite_stat1 stores cumulative averages per prefix: stat = rows avg1 avg2 ...
          // For an eq prefix of k columns, avg_k is the average rows per distinct
          // k-prefix — use it when the database has stat1 (more accurate than a
          // key-rank guess, and it is the persisted ANALYZE result).
          // Is the persisted stat1 row still describing the data on disk? The
          // file carries no timestamp, so compare the row's table count with the
          // analyze() sample's entry count: a stale ANALYZE (rows inserted
          // since) disagrees, and trusting it can pick the wrong index
          // (staleflip.db: stat1 says 1000 rows / 10 per key, the sample sees
          // 40,000 / 400, truth 39,010 matches). Surface the disagreement on
          // the candidate and fall back to the sample estimate when stale.
          const stat1Info = stat1 && hist ? {
            rows: stat1.rows, avgPerKey: stat1.avgPerKey,
            sampleEntries: stats.entries, sampleAvgPerKey: stats.entries > 0 ? stats.entries / (hist.distinct || 1) : 0,
            stale: Math.abs(stat1.rows - stats.entries) > Math.max(1, Math.round(0.1 * stats.entries)),
          } : undefined;
          const stat1Fresh = stat1 && (!stat1Info || !stat1Info.stale);
          const stat1Prefix = stat1Fresh && eqIsArray ? stat1.prefixAvgs[eqCols - 1] : undefined;
          if (stat1Prefix !== undefined && stat1Prefix > 0 && eqIsArray && hasEqOnly) {
            estMatched = Math.max(1, Math.round(stat1Prefix)); source = 'sqlite_stat1';
          } else if (hasEqOnly && eqIsArray && hist && hist.prefixDistinct && hist.prefixDistinct[eqCols - 1] > 0) {
            estMatched = Math.max(1, Math.round(stats.entries / hist.prefixDistinct[eqCols - 1]));
            source = 'stats';
          } else if (!hasEqOnly && !eqIsArray && constraints.col2 && hist && hist.tupleSample && hist.tupleSample.length > 0) {
            // leading-column range × second-column bound: count the sample
            // tuples that satisfy both bounds and scale to entries (real data,
            // not a key-rank product)
            const cmp0 = comparatorFor(ix.collations && ix.collations[0]).compare;
            const cmp1 = comparatorFor(ix.collations && ix.collations[1]).compare;
            const leadLo = constraints.gte ?? constraints.gt; const leadHi = constraints.lt ?? constraints.lte;
            const hits = hist.tupleSample.filter((t) => {
              if (leadLo !== undefined && cmp0(t[0], leadLo) < 0) return false;
              if (leadHi !== undefined && cmp0(t[0], leadHi) >= 0) return false;
              const b = t[1];
              if (constraints.col2.gte !== undefined && cmp1(b, constraints.col2.gte) < 0) return false;
              if (constraints.col2.gt !== undefined && cmp1(b, constraints.col2.gt) <= 0) return false;
              if (constraints.col2.lt !== undefined && cmp1(b, constraints.col2.lt) >= 0) return false;
              if (constraints.col2.lte !== undefined && cmp1(b, constraints.col2.lte) > 0) return false;
              if (constraints.col2.prefix !== undefined && !(typeof b === 'string' && b.startsWith(constraints.col2.prefix))) return false;
              return true;
            }).length;
            estMatched = hits === 0 ? 1 : Math.max(1, Math.round((hits * stats.entries) / hist.tupleSample.length));
            source = 'stats';
          } else if (eqIsArray && constraints.col3 && hist && hist.tupleHistograms && hist.tupleHistograms.length >= 3) {
            // three-column: eq on col0, range/prefix on col1, bound on col2.
            // Count the sample tuples that satisfy all three predicates and
            // scale by entries/sample — a direct measurement of the joint
            // distribution. The per-column histogram chain (f1 × f2 × group)
            // assumes independence and over-estimates when the columns are
            // correlated, so it is only the fallback when the sample has no
            // matching tuple at all.
            const cmpEq = comparatorFor(ix.collations && ix.collations[0]).compare;
            const cmp1 = comparatorFor(ix.collations && ix.collations[1]).compare;
            const cmp2 = comparatorFor(ix.collations && ix.collations[2]).compare;
            const bLo = constraints.gte ?? constraints.gt;
            const bHi = constraints.lt ?? constraints.lte;
            const bLoIncl = constraints.gte !== undefined || constraints.gt === undefined;
            const bHiIncl = constraints.lte !== undefined || constraints.lt === undefined;
            const c3 = constraints.col3;
            const cLo = c3.gte ?? c3.gt ?? undefined;
            const cHi = c3.lt ?? c3.lte ?? undefined;
            const cLoIncl = c3.gte !== undefined || c3.gt === undefined;
            const cHiIncl = c3.lte !== undefined || c3.lt === undefined;
            const inRange = (cmp, v, lo, hi, loIncl, hiIncl) => {
              if (lo !== undefined) { const d = cmp(v, lo); if (d < 0 || (d === 0 && !loIncl)) return false; }
              if (hi !== undefined) { const d = cmp(v, hi); if (d > 0 || (d === 0 && !hiIncl)) return false; }
              return true;
            };
            const groupHits = hist.tupleSample.filter((t) => {
              if (cmpEq(t[0], constraints.eq[0]) !== 0) return false;
              for (let i = 1; i < eqCols; i += 1) if (comparatorFor(ix.collations && ix.collations[i]).compare(t[i], constraints.eq[i]) !== 0) return false;
              return true;
            }).length;
            const jointHits = hist.tupleSample.filter((t) => {
              if (cmpEq(t[0], constraints.eq[0]) !== 0) return false;
              for (let i = 1; i < eqCols; i += 1) if (comparatorFor(ix.collations && ix.collations[i]).compare(t[i], constraints.eq[i]) !== 0) return false;
              if (!inRange(cmp1, t[1], bLo, bHi, bLoIncl, bHiIncl)) return false;
              if (c3.prefix !== undefined && c3.prefix !== null && !(typeof t[2] === 'string' && t[2].startsWith(c3.prefix))) return false;
              return inRange(cmp2, t[2], cLo, cHi, cLoIncl, cHiIncl);
            }).length;
            if (jointHits > 0) {
              estMatched = Math.max(1, Math.round((jointHits * stats.entries) / hist.tupleSample.length));
              source = 'stats';
            } else {
              const f1 = histogramRangeFraction(hist.tupleHistograms[1], bLo, bHi, { loInclusive: bLoIncl, hiInclusive: bHiIncl, cmp: cmp1, total: hist.tupleSample.length });
              const f2 = histogramRangeFraction(hist.tupleHistograms[2], cLo, cHi, { loInclusive: cLoIncl, hiInclusive: cHiIncl, cmp: cmp2, total: hist.tupleSample.length });
              if (groupHits > 0) {
                // the leading value IS in the sample: the joint sample count is
                // the measurement, so trust it even when it is zero (a
                // near-empty intersection under an anti-correlated trio). The
                // histogram product below assumes col1 and col3 are independent
                // inside the group and over-estimated 93 vs 5 real on comp5.db.
                estMatched = Math.max(1, Math.round((jointHits * stats.entries) / hist.tupleSample.length));
                source = 'stats';
              } else if (f1 !== null && f2 !== null) {
                // no sample tuple satisfies all three predicates (the leading
                // value may not be in the sample at all): keep the leading
                // column's average group size and take BOTH sub-column
                // fractions from their own histograms, including column 3.
                // The key-rank product below never consults the column-3
                // distribution, so a bound on col2 fell back to a uniform
                // guess; the histogram is a measurement of the sample.
                const leadDistinct = hist.prefixDistinct && hist.prefixDistinct[0] > 0 ? hist.prefixDistinct[0] : 0;
                const perLeading = leadDistinct > 0 ? stats.entries / leadDistinct : stats.entries;
                estMatched = Math.max(1, Math.round(perLeading * f1 * f2));
                source = 'stats';
              } else {
                estMatched = Math.max(1, Math.round(stats.entries * leadingFraction(constraints) * col2Fraction(constraints.col3, ix.orders[2] ?? 1)));
                source = 'stats';
              }
            }
          } else if (!hasEqOnly && eqIsArray && hist && hist.tupleSample && hist.tupleSample.length > 0) {
            // eq on the leading k columns + a range/prefix on the next column:
            // sample matches for the eq prefix, then the next column's
            // equi-depth histogram for the range fraction (bucket counts), so a
            // range the sample happened to miss still gets a fraction from the
            // bucket distribution.
            const cmpEq = comparatorFor(ix.collations && ix.collations[0]).compare;
            const groupHits = hist.tupleSample.filter((t) => {
              if (cmpEq(t[0], constraints.eq[0]) !== 0) return false;
              for (let i = 1; i < eqCols; i += 1) if (comparatorFor(ix.collations && ix.collations[i]).compare(t[i], constraints.eq[i]) !== 0) return false;
              return true;
            }).length;
            const cmpNext = comparatorFor(ix.collations && ix.collations[eqCols]).compare;
            const lo = constraints.gte ?? constraints.gt;
            const hi = constraints.lt ?? constraints.lte;
            const hNext = hist.tupleHistograms ? hist.tupleHistograms[eqCols] : null;
            let frac;
            if (constraints.prefix !== undefined && constraints.prefix !== null) {
              const ub = prefixUpperBound(constraints.prefix);
              frac = histogramRangeFraction(hNext, constraints.prefix, ub === undefined ? undefined : (ub instanceof ByteBound ? undefined : ub), { cmp: cmpNext, total: hist.tupleSample.length });
              if (frac === null) frac = 0.1;
            } else if (lo !== undefined || hi !== undefined) {
              frac = histogramRangeFraction(hNext, lo, hi, { loInclusive: constraints.gte !== undefined || constraints.gt === undefined, hiInclusive: constraints.lte !== undefined, cmp: cmpNext, total: hist.tupleSample.length });
              if (frac === null) frac = 0.25;
            } else frac = 1;
            const groupScaled = groupHits * (stats.entries / hist.tupleSample.length);
            estMatched = Math.max(1, Math.round(groupScaled * frac));
            source = 'stats';
          } else if (!hasEqOnly && !eqIsArray && constraints.col2 && hist && hist.tupleHistograms) {
            // leading range + col2 bound: leading-column histogram fraction ×
            // the col2 histogram fraction × entries
            const cmp0 = comparatorFor(ix.collations && ix.collations[0]).compare;
            const cmp1 = comparatorFor(ix.collations && ix.collations[1]).compare;
            const leadLo = constraints.gte ?? constraints.gt; const leadHi = constraints.lt ?? constraints.lte;
            const f0 = histogramRangeFraction(hist.tupleHistograms[0], leadLo, leadHi, { loInclusive: constraints.gte !== undefined || constraints.gt === undefined, hiInclusive: constraints.lte !== undefined, cmp: cmp0, total: hist.tupleSample.length });
            const f1 = histogramRangeFraction(hist.tupleHistograms[1], constraints.col2.gte ?? constraints.col2.gt ?? undefined, constraints.col2.lt ?? constraints.col2.lte ?? undefined, { loInclusive: constraints.col2.gte !== undefined || constraints.col2.gt === undefined, hiInclusive: constraints.col2.lte !== undefined, cmp: cmp1, total: hist.tupleSample.length });
            if (f0 !== null && f1 !== null) {
              estMatched = Math.max(1, Math.round(stats.entries * f0 * f1));
              source = 'stats';
            } else {
              const lead = leadingFraction(constraints);
              const second = col2Fraction(constraints.col2, ix.orders[1] ?? 1);
              estMatched = Math.max(1, Math.round(stats.entries * lead * second));
              source = 'stats';
            }
          } else if (!hasEqOnly && !eqIsArray && constraints.col2) {
            // fallback without a tuple sample: key-rank product
            const lead = leadingFraction(constraints);
            const second = col2Fraction(constraints.col2, ix.orders[1] ?? 1);
            estMatched = Math.max(1, Math.round(stats.entries * lead * second));
            source = 'stats';
          } else if (!hasEqOnly && eqIsArray && hist && hist.prefixDistinct && hist.prefixDistinct[eqCols - 1] > 0) {
            // eq on the leading k columns plus a range/prefix on the next:
            // entries / distinct(prefix k) × the range fraction of the next column
            const perPrefix = stats.entries / hist.prefixDistinct[eqCols - 1];
            const lo = constraints.gte ?? constraints.gt;
            const hi = constraints.lt ?? constraints.lte;
            let frac = 0.5;
            if (lo !== undefined && hi !== undefined) {
              const d = Math.abs(keyRank(hi) - keyRank(lo));
              frac = Math.min(1, Math.max(0.01, d));
            } else if (lo !== undefined || hi !== undefined) frac = 0.25;
            estMatched = Math.max(1, Math.round(perPrefix * frac));
            source = 'stats';
          } else if (stat1Fresh && hasEqOnly && !ix.unique && eqCols === 1) {
            estMatched = Math.max(1, Math.round(stat1.avgPerKey));
            source = 'sqlite_stat1';
          } else if (fromStats !== null) {
            estMatched = fromStats; source = 'stats';
          } else {
            estMatched = estimateMatched(stats, constraints, ix); source = 'key-rank';
          }
          if (Array.isArray(constraints.anyOf) && constraints.anyOf.length > 0) {
            // mixed-column OR: sum the branch estimates (the branches may
            // overlap, so this is an upper bound unless they are disjoint —
            // the recorded limits say so).
            let sum = 0;
            for (const br of constraints.anyOf) {
              const sub = this.plan(tableName, br)[0];
              if (sub && sub.kind === 'index' && sub.name === ix.name) sum += sub.estimatedMatched;
            }
            estMatched = sum;
            source = 'stats';
          }
          if (Array.isArray(constraints.eqAny) && constraints.eqAny.length > 0) {
            // OR of equalities: the estimate is the sum of the per-value
            // estimates (each value is a separate descent; the rows are
            // deduped by seek, the estimates add up linearly).
            const eqPrefix = constraints.eq === undefined || constraints.eq === null ? null
              : (Array.isArray(constraints.eq) ? constraints.eq : [constraints.eq]);
            // no eq prefix but a leading range: the OR values are col2
            // equalities under that same range, so each branch is the range
            // plus `col2: {gte: v, lte: v}` (the shape the descent serves).
            const flatVals = constraints.eqAny.every((v) => !Array.isArray(v));
            const rangeLead = !eqPrefix && flatVals && (constraints.gte !== undefined || constraints.gt !== undefined
              || constraints.lt !== undefined || constraints.lte !== undefined
              || (constraints.prefix !== undefined && constraints.prefix !== null));
            let sum = 0; const seenVals = new Set();
            for (const e of constraints.eqAny) {
              // a duplicated OR value is the same descent, so it must not
              // add its estimate twice (rows are deduped by seek).
              const vk = JSON.stringify(Array.isArray(e) ? e : [e]);
              if (seenVals.has(vk)) continue;
              seenVals.add(vk);
              const eqOne = eqPrefix ? [...eqPrefix, e] : (Array.isArray(e) ? e : [e]);
              const branch = rangeLead
                ? { ...constraints, eqAny: undefined, col2: { gte: e, lte: e } }
                : { ...constraints, eqAny: undefined, eq: eqOne };
              const sub = this.plan(tableName, branch)[0];
              if (sub && sub.kind === 'index' && sub.name === ix.name) sum += sub.estimatedMatched;
            }
            estMatched = sum;
            source = 'stats';
          }
          const estimatedPagesRead = (stats.height - 1) + Math.max(1, Math.ceil(estMatched / stats.entriesPerLeaf));
          const cand = {
            kind: 'index', name: ix.name, columns: ix.columns.slice(),
            estimatedPagesRead, estimatedMatched: estMatched, estimateSource: source,
            measuredPagesRead: got.pagesRead, matched: got.length,
            stats: { entries: stats.entries, height: stats.height, entriesPerLeaf: stats.entriesPerLeaf },
            stat1: stat1Info,
          };
          if (deadEnd) {
            // the descent itself measured 0 rows: that is the answer, so the
            // estimate is 0 too (slice 32 left the histogram chain's number
            // standing — comp6 said 2 where the truth is 0). Keep the chain's
            // figure as `chainEstimate` so the gap stays visible.
            cand.deadEnd = true;
            cand.chainEstimate = estMatched;
            cand.estimatedMatched = 0;
            cand.estimatedPagesRead = (stats.height - 1) + 1;
            deadEnds.push(cand);
          } else cands.push(cand);
        } catch { /* cannot serve these constraints */ }
      }
      if (t.rowidAlias !== -1 && typeof constraints.eq === 'number') {
        const pages = countTablePages(bytes, header, t.rootPage, constraints.eq, constraints.eq);
        const ts = tableStats(bytes, header, t.rootPage);
        cands.push({
          kind: 'rowid', name: 'rowid', columns: [t.columns[t.rowidAlias]],
          // a rowid equality reads one root-to-leaf path: the table B-tree height
          estimatedPagesRead: ts.height, estimatedMatched: 1, measuredPagesRead: pages, matched: 1,
          stats: { entries: ts.entries, height: ts.height, entriesPerLeaf: ts.entriesPerLeaf },
        });
      }
      const key = options.measured ? (c) => c.measuredPagesRead : (c) => c.estimatedPagesRead;
      cands.sort((a, b) => key(a) - key(b) || b.matched - a.matched || String(a.name).localeCompare(String(b.name)));
      if (cands.length === 0 && deadEnds.length > 0) {
        // every index descent returned 0 rows: an empty intersection is a plan,
        // not a missing plan. Rank the dead ends and return the best one; its
        // estimate is whatever the stats chain produced (the recorded gap) and
        // `matched: 0` plus `deadEnd: true` is the measurement.
        deadEnds.sort((a, b) => key(a) - key(b) || String(a.name).localeCompare(String(b.name)));
        return deadEnds;
      }
      return cands;
    },
    /** Alias for plan(). */
    chooseIndex(tableName, constraints = {}) {
      return this.plan(tableName, constraints);
    },
    /**
     * Secondary indexes of `table` (or all): name, table, root page, columns,
     * unique, partial WHERE text, and `auto` for SQLite's automatic indexes.
     */
    indexes(tableName) {
      if (tableName === undefined) return indexEntries.map(({ name, table, rootPage, columns, orders, collations, unique, where, auto }) => ({ name, table, rootPage, columns, orders, collations, unique, where, auto }));
      find(tableName);
      return indexesFor(tableName).map(({ name, table, rootPage, columns, orders, collations, unique, where, auto }) => ({ name, table, rootPage, columns, orders, collations, unique, where, auto }));
    },
    /**
     * Raw index entries of `indexName` in key order. Each is an array of
     * values: the indexed columns, then the row's rowid (rowid tables) or the
     * remaining PK columns (WITHOUT ROWID tables).
     */
    indexEntries(indexName) {
      const ix = indexEntries.find((x) => x.name === indexName);
      if (!ix) throw new SqliteFormatError(`no such index: ${indexName}`);
      if (!ix.rootPage) throw new SqliteFormatError(`index ${indexName} has no root page`);
      return walkIndex(bytes, header, ix.rootPage);
    },
    /** Rowids of `table` in order (throws for WITHOUT ROWID tables). */
    rowids(tableName) {
      const t = find(tableName);
      if (t.withoutRowid) throw new SqliteFormatError(`table ${t.name} is WITHOUT ROWID: no rowids`);
      return walkTable(bytes, header, t.rootPage).map((r) => r.rowid);
    },
  };
}

/** Kept for callers of slice 1: 0-based index of an INTEGER PRIMARY KEY alias, or -1. */
export function rowidAliasColumn(sql) {
  try { return parseCreateTable(sql).rowidAlias; } catch { return -1; }
}
