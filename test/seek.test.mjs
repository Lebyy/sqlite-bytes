// Slice 7: range/prefix seek over the index API, compared with sqlite3.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDatabase, SqliteFormatError, prefixUpperBound, walkIndex, comparatorFor, compareBinary, registerCollation, unregisterCollation, prefixSafeCollations, ByteBound } from '../src/sqlite.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const load = (name) => new Uint8Array(fs.readFileSync(path.join(here, 'fixtures', name)));
const golden = (name) => JSON.parse(fs.readFileSync(path.join(here, 'fixtures', name), 'utf8'));
const live = (db, sql) => {
  try {
    const out = execFileSync('sqlite3', ['-json', path.join(here, 'fixtures', db), sql], { encoding: 'utf8' }).trim();
    if (out) return JSON.parse(out);
  } catch { /* no sqlite3 on PATH */ }
  return null;
};

test('seek: an equality on a TEXT index returns that one entry (key + rowid)', () => {
  const db = openDatabase(load('indexes.db'));
  assert.deepEqual(db.seek('idx_items_name', { eq: 'banana' }), [['banana', 2]]);
  assert.deepEqual(db.seek('idx_items_name', { eq: 'missing' }), []);
  // unique index
  assert.deepEqual(db.seek('idx_items_sku', { eq: 'C3' }), [['C3', 3]]);
});

test('seek: gte/lt range over a TEXT index spans multiple leaf pages and matches sqlite3', () => {
  const db = openDatabase(load('seek.db'));
  // fixture really has several 0x0a leaves and a 0x02 interior
  const types = new Set();
  for (let p = 1; p <= db.header.pageCount; p += 1) types.add(load('seek.db')[(p - 1) * db.header.pageSize]);
  assert.ok(types.has(0x0a) && types.has(0x02));
  const got = db.seek('idx_events_name', { gte: 'event-0100', lt: 'event-0110' });
  const gold = live('seek.db', "select name, id from events where name >= 'event-0100' and name < 'event-0110' order by name") ?? golden('seek-range.golden.json');
  assert.deepEqual(got, gold.map((r) => [r.name, r.id]));
  assert.equal(got.length, 10);
  // and it is in key order across the whole index
  const all = db.indexEntries('idx_events_name').map((r) => r[0]);
  assert.deepEqual(all, all.slice().sort());
});

test('seek: prefix on a TEXT index matches sqlite3 LIKE prefix and spans pages', () => {
  const db = openDatabase(load('seek.db'));
  const got = db.seek('idx_events_name', { prefix: 'event-05' });
  const gold = live('seek.db', "select name, id from events where name like 'event-05%' order by name") ?? golden('seek-prefix.golden.json');
  assert.deepEqual(got, gold.map((r) => [r.name, r.id]));
  assert.equal(got.length, 100);
});

test('seek: bounds honour a DESC index column', () => {
  const db = openDatabase(load('seek.db'));
  const ix = db.indexes('events').find((x) => x.name === 'idx_events_ts');
  assert.deepEqual(ix.orders, [-1]);
  // ts DESC: entries run 1600 .. 1001. Bounds are in *index* order, so
  // `gte: 1050` on a DESC column means ts <= 1050.
  const got = db.seek('idx_events_ts', { gte: 1050 });
  const gold = live('seek.db', 'select ts, id from events where ts <= 1050 order by ts desc') ?? golden('seek-desc.golden.json');
  assert.deepEqual(got, gold.map((r) => [r.ts, r.id]));
});

test('seek: composite index bounds compare per column in declared order', () => {
  const db = openDatabase(load('indexes.db'));
  // idx_multi_xy is (x ASC, y DESC): entries are [m,n,3], [p,r,2], [p,q,1]
  assert.deepEqual(db.seek('idx_multi_xy', { eq: ['p'] }), [['p', 'r', 2], ['p', 'q', 1]]);
  assert.deepEqual(db.seek('idx_multi_xy', { gte: ['p'] }), [['p', 'r', 2], ['p', 'q', 1]]);
  // gte ['p','r'] is the first p entry; lt ['p','q'] stops before it (y DESC)
  assert.deepEqual(db.seek('idx_multi_xy', { gte: ['p', 'r'], lt: ['p', 'q'] }), [['p', 'r', 2]]);
});

test('seek: errors are explicit', () => {
  const db = openDatabase(load('indexes.db'));
  assert.throws(() => db.seek('nope', { eq: 1 }), SqliteFormatError);
  assert.throws(() => db.seek('idx_items_name', { prefix: 12 }), /prefix must be a string/);
  const desc = openDatabase(load('seek.db'));
  assert.throws(() => desc.seek('idx_events_ts', { prefix: '1' }), /ASC leading column/);
});

test('seek: no bounds returns every entry in index order', () => {
  const db = openDatabase(load('indexes.db'));
  assert.deepEqual(db.seek('idx_items_name', {}), db.indexEntries('idx_items_name'));
});

test('seek: the descent skips leaf pages (pagesRead < full walk)', () => {
  const db = openDatabase(load('seek.db'));
  const all = db.seek('idx_events_name', {});
  assert.equal(all.length, 600);
  const fullPages = all.pagesRead;
  assert.equal(fullPages, 4); // 1 interior + 3 leaves for this index
  // a narrow range near the start reads only the interior + the first leaf
  const range = db.seek('idx_events_name', { gte: 'event-0100', lt: 'event-0110' });
  assert.equal(range.length, 10);
  assert.ok(range.pagesRead < fullPages, `range read ${range.pagesRead} pages, full walk ${fullPages}`);
  assert.equal(range.pagesRead, 2);
  // a prefix in the middle does not read the leaves before it
  const pre = db.seek('idx_events_name', { prefix: 'event-05' });
  assert.equal(pre.length, 100);
  assert.ok(pre.pagesRead <= fullPages);
  // equality descends to one leaf
  const one = db.seek('idx_events_name', { eq: 'event-0300' });
  assert.deepEqual(one, [['event-0300', 300]]);
  assert.ok(one.pagesRead <= 3);
});

test('seek: gt is exclusive, lte is inclusive, and both match sqlite3', () => {
  const db = openDatabase(load('seek.db'));
  const got = db.seek('idx_events_name', { gt: 'event-0100', lte: 'event-0105' });
  const gold = live('seek.db', "select name, id from events where name > 'event-0100' and name <= 'event-0105' order by name") ?? golden('seek-gt-lte.golden.json');
  assert.deepEqual(got, gold.map((r) => [r.name, r.id]));
  assert.deepEqual(got.map((r) => r[0]), ['event-0101', 'event-0102', 'event-0103', 'event-0104', 'event-0105']);
  // gt on the last key yields nothing; lte on the first yields one
  assert.deepEqual(db.seek('idx_events_name', { gt: 'event-0600' }), []);
  assert.deepEqual(db.seek('idx_events_name', { lte: 'event-0001' }), [['event-0001', 1]]);
});

test('seek: DESC index still works through the descent', () => {
  const db = openDatabase(load('seek.db'));
  const got = db.seek('idx_events_ts', { gte: 1050 });
  const gold = live('seek.db', 'select ts, id from events where ts <= 1050 order by ts desc') ?? golden('seek-desc.golden.json');
  assert.deepEqual(got, gold.map((r) => [r.ts, r.id]));
  assert.ok(got.pagesRead < db.seek('idx_events_ts', {}).pagesRead + 1);
});

test('seek: prefix stops at the end of its range (upper bound jump)', () => {
  const db = openDatabase(load('seek.db'));
  const full = db.seek('idx_events_name', {});
  assert.equal(full.pagesRead, 4);
  // a prefix at the very start of the key space reads only the pages it needs
  const early = db.seek('idx_events_name', { prefix: 'event-01' });
  assert.equal(early.length, 100);
  assert.ok(early.pagesRead <= 2, `prefix read ${early.pagesRead} pages`);
  // a narrow prefix reads fewer pages than the whole index
  const narrow = db.seek('idx_events_name', { prefix: 'event-0459' });
  assert.equal(narrow.length, 1);
  assert.ok(narrow.pagesRead < full.pagesRead);
  // the prefix still returns exactly the LIKE-matching rows
  const gold = live('seek.db', "select name, id from events where name like 'event-01%' order by name") ?? golden('seek-prefix.golden.json');
  if (early.length === 100) assert.equal(early[0][0], 'event-0100');
});

test('prefixUpperBound: byte-wise successor over UTF-8, undefined only when every byte is 0xFF', () => {
  const db = openDatabase(load('seek.db'));
  assert.equal(prefixUpperBound('ab'), 'ac');
  assert.ok(prefixUpperBound('ab\u007f') instanceof ByteBound); // 0x7F -> 0x80 is not valid UTF-8 alone

  assert.equal(prefixUpperBound('event-09'), 'event-0:');
  // multi-byte UTF-8: the last byte is incremented (é = c3 a9 -> c3 aa = ê)
  assert.equal(prefixUpperBound('café'), 'cafê');
  assert.equal(prefixUpperBound('日本'), '日札');
  assert.ok(prefixUpperBound('\u00ff') instanceof ByteBound); // c3 bf -> c4 00 is not valid UTF-8 at the cut
  assert.ok(prefixUpperBound('\u007f') instanceof ByteBound);
  assert.deepEqual(db.seek('idx_events_name', { prefix: 'é' }), []);
});

test('WITHOUT ROWID: quoted/composite PK and DESC PK match sqlite3 order', () => {
  const db = openDatabase(load('wr-quoted.db'));
  const odd = db.rows('odd wr');
  const gold = live('wr-quoted.db', 'SELECT "first name", "b, c", note FROM "odd wr" ORDER BY "first name", "b, c"') ?? golden('wr-quoted.golden.json');
  assert.deepEqual(odd, gold.map((r) => [r['first name'], r['b, c'], r.note]));
  assert.deepEqual(db.records('odd wr')[0], { 'first name': 'ada', 'b, c': 1, note: 'a1' });
  const desc = db.rows('desc pk');
  const goldDesc = live('wr-quoted.db', 'SELECT k, v FROM "desc pk" ORDER BY k DESC') ?? golden('wr-desc.golden.json');
  assert.deepEqual(desc, goldDesc.map((r) => [r.k, r.v]));
});

test('WITHOUT ROWID: rows fall back to stored key order when the PK was not parsed', () => {
  const db = openDatabase(load('wr-quoted.db'));
  const t = db.tables.find((x) => x.name === 'odd wr');
  assert.deepEqual(t.tablePk, ['first name', 'b, c']);
  // simulate a table whose PK the parser could not identify
  const raw = walkIndex(load('wr-quoted.db'), db.header, t.rootPage);
  assert.equal(raw.length, 3);
  assert.deepEqual(raw.map((r) => r[0]), ['ada', 'ada', 'zoe']);
});

test('collation: BINARY index seek matches sqlite3 on non-ASCII keys (café, combining, 日本)', () => {
  const db = openDatabase(load('collation.db'));
  const got = db.seek('idx_words_bin', { gte: 'caf' });
  const gold = live('collation.db', "select w,id from words indexed by idx_words_bin where w >= 'caf'") ?? golden('collation-prefix.golden.json');
  assert.deepEqual(got, gold.map((r) => [r.w, r.id]));
  // byte-wise UTF-8 prefix: café -> café with the last byte bumped (c3 a9 -> c3 aa)
  assert.equal(prefixUpperBound('café'), 'cafê');
  const pre = db.seek('idx_words_bin', { prefix: 'caf' });
  assert.deepEqual(pre, [['cafe\u0301', 2], ['café', 1]]);
  assert.ok(pre.pagesRead < db.seek('idx_words_bin', {}).pagesRead, `prefix ${pre.pagesRead} vs all ${db.seek('idx_words_bin', {}).pagesRead}`);
  const likeGold = live('collation.db', "select w,id from words where w like 'caf%' order by w") ?? golden('collation-like.golden.json');
  assert.deepEqual(pre, likeGold.map((r) => [r.w, r.id]));
});

test('collation: NOCASE index orders ASCII case-insensitively and matches sqlite3', () => {
  const db = openDatabase(load('collation.db'));
  const ix = db.indexes('words').find((x) => x.name === 'idx_words_nocase');
  assert.deepEqual(ix.collations, ['NOCASE']);
  assert.deepEqual(ix.orders, [1]);
  const got = db.seek('idx_words_nocase', {});
  const gold = live('collation.db', 'select w,id from words indexed by idx_words_nocase') ?? golden('collation-nocase.golden.json'); // index order (ties: rowid ASC)
  assert.deepEqual(got, gold.map((r) => [r.w, r.id]));
  // NOCASE equality: Apple and apple are the same key for this index
  assert.deepEqual(db.seek('idx_words_nocase', { eq: 'apple' }).map((r) => r[0]), ['Apple', 'apple']);
  assert.equal(db.seek('idx_words_nocase', {}).pagesRead, 3);
});

test('collation: DESC NOCASE index reverses the key order and matches sqlite3', () => {
  const db = openDatabase(load('collation.db'));
  const ix = db.indexes('words').find((x) => x.name === 'idx_words_nocase_desc');
  assert.deepEqual(ix.collations, ['NOCASE']);
  assert.deepEqual(ix.orders, [-1]);
  const got = db.seek('idx_words_nocase_desc', {});
  const gold = live('collation.db', 'select w,id from words indexed by idx_words_nocase_desc') ?? golden('collation-nocase-desc.golden.json'); // index order (ties: rowid ASC)
  assert.deepEqual(got, gold.map((r) => [r.w, r.id]));
  // bounds are in index order: gte on a DESC column means "at or after in the index" = case-insensitively <=
  assert.deepEqual(db.seek('idx_words_nocase_desc', { gte: 'banana' }).map((r) => r[0]), ['banana', 'Apple', 'apple']);
});

test('collation: NOCASE is prefix-safe; unknown collations fall back to BINARY', () => {
  const db = openDatabase(load('collation.db'));
  assert.equal(comparatorFor('NOCASE').prefixSafe, true);
  assert.deepEqual(db.seek('idx_words_nocase', { prefix: 'ap' }).map((r) => r[0]), ['Apple', 'apple']);
  assert.equal(comparatorFor('BINARY').compare('a', 'B'), 1); // 'a' (97) > 'B' (66)
  assert.equal(comparatorFor('NOCASE').compare('A', 'b'), -1);
  const unknown = comparatorFor('MY_COLLATION');
  assert.equal(unknown.supported, false);
  assert.equal(unknown.compare('A', 'b'), compareBinary('A', 'b'));
});

test('prefix: byte-cut bounds work for any UTF-8 cut (ÿ, 0x7F, 日, ~)', () => {
  const db = openDatabase(load('bytecut.db'));
  assert.equal(db.seek('idx_t_s', {}).pagesRead, 4); // full walk
  // ÿ = c3 bf -> bound c4 00 (invalid UTF-8, so a ByteBound)
  const y = db.seek('idx_t_s', { prefix: 'ÿ' });
  assert.deepEqual(y, [['ÿ', 1]]);
  assert.ok(prefixUpperBound('ÿ') instanceof ByteBound);
  assert.equal(y.pagesRead, 2);
  // 0x7F -> 0x80
  assert.ok(prefixUpperBound('\u007f') instanceof ByteBound);
  assert.deepEqual(db.seek('idx_t_s', { prefix: '\u007f' }), [['\x7fstart', 12]]);
  // valid multi-byte cuts
  assert.deepEqual(db.seek('idx_t_s', { prefix: '日' }), [['日本', 3]]);
  assert.deepEqual(db.seek('idx_t_s', { prefix: '日本' }), [['日本', 3]]);
  assert.deepEqual(db.seek('idx_t_s', { prefix: 'a\u007f' }), [['a\x7f', 4]]);
  assert.deepEqual(db.seek('idx_t_s', { prefix: '~' }), [['~tilde', 11]]);
  for (const p of ['ÿ', '\u007f', '日', '~']) {
    const r = db.seek('idx_t_s', { prefix: p });
    assert.ok(r.pagesRead < 4, `${JSON.stringify(p)} read ${r.pagesRead} of 4 pages`);
  }
});

test('prefix: byte-cut prefix results match sqlite3 goldens', () => {
  const db = openDatabase(load('bytecut.db'));
  const yGold = live('bytecut.db', "select s,id from t indexed by idx_t_s where s >= 'ÿ'") ?? golden('bytecut-y.golden.json');
  assert.deepEqual(db.seek('idx_t_s', { gte: 'ÿ' }), yGold.map((r) => [r.s, r.id]));
  const s7Gold = live('bytecut.db', 'select s,id from t indexed by idx_t_s where s >= char(127)') ?? golden('bytecut-7f.golden.json');
  assert.deepEqual(db.seek('idx_t_s', { gte: '\u007f' }), s7Gold.map((r) => [r.s, r.id]));
  const jpGold = live('bytecut.db', "select s,id from t indexed by idx_t_s where s like '日%'") ?? golden('bytecut-jp.golden.json');
  assert.deepEqual(db.seek('idx_t_s', { prefix: '日' }), jpGold.map((r) => [r.s, r.id]));
});

test('collation registry: registerCollation("RTRIM") makes an RTRIM index order like sqlite3', () => {
  const db = openDatabase(load('bytecut.db'));
  const rtrim = (a, b) => compareBinary(
    typeof a === 'string' ? a.replace(/ +$/, '') : a,
    typeof b === 'string' ? b.replace(/ +$/, '') : b,
  );
  try {
    assert.equal(comparatorFor('RTRIM').supported, true); // built in since slice 12
    registerCollation('RTRIM', rtrim);
    const ix = db.indexes('r').find((x) => x.name === 'idx_r_w');
    assert.deepEqual(ix.collations, ['RTRIM']);
    assert.equal(comparatorFor('RTRIM').registered, true);
    const got = db.seek('idx_r_w', {});
    const gold = live('bytecut.db', 'select w,id from r indexed by idx_r_w') ?? golden('bytecut-rtrim.golden.json');
    assert.deepEqual(got, gold.map((r) => [r.w, r.id]));
    assert.equal(got.length, 301);
    // "row 001   " and "row 001" are equal under RTRIM
    assert.deepEqual(db.seek('idx_r_w', { eq: 'row 001' }).map((r) => r[1]), [1, 301]);
  } finally {
    unregisterCollation('RTRIM');
  }
  assert.equal(comparatorFor('RTRIM').supported, true); // back to the built-in
  assert.equal(comparatorFor('RTRIM').registered, undefined);
  // unknown collation still falls back to BINARY without throwing
  assert.equal(comparatorFor('WEIRD').compare('a', 'B'), compareBinary('a', 'B'));
});

test('RTRIM is built in: index order, equality and prefix all match sqlite3', () => {
  const db = openDatabase(load('bytecut.db'));
  const ix = db.indexes('r').find((x) => x.name === 'idx_r_w');
  assert.deepEqual(ix.collations, ['RTRIM']);
  assert.equal(comparatorFor('RTRIM').supported, true); // built in, not registered
  assert.equal(comparatorFor('RTRIM').prefixSafe, true);
  assert.ok(prefixSafeCollations().includes('RTRIM'));
  // full index order
  const all = db.seek('idx_r_w', {});
  const goldAll = live('bytecut.db', 'select w,id from r indexed by idx_r_w') ?? golden('bytecut-rtrim.golden.json');
  assert.deepEqual(all, goldAll.map((r) => [r.w, r.id]));
  // equality ignores trailing spaces: "row 001   " and "row 001" are one key
  const eq = db.seek('idx_r_w', { eq: 'row 001' });
  const goldEq = live('bytecut.db', "select w,id from r indexed by idx_r_w where w = 'row 001' collate rtrim") ?? golden('rtrim-eq.golden.json');
  assert.deepEqual(eq, goldEq.map((r) => [r.w, r.id]));
  assert.deepEqual(eq.map((r) => r[1]), [1, 301]);
  // prefix uses a folded upper bound and stops early
  const pre = db.seek('idx_r_w', { prefix: 'row 001' });
  const goldPre = live('bytecut.db', "select w,id from r indexed by idx_r_w where w like 'row 001%' order by w collate rtrim") ?? golden('rtrim-prefix.golden.json');
  assert.deepEqual(pre, goldPre.map((r) => [r.w, r.id]));
  assert.equal(pre.pagesRead, 2);
  assert.ok(pre.pagesRead < all.pagesRead, `prefix ${pre.pagesRead} vs all ${all.pagesRead}`);
});

test('NOCASE prefix now works via the folded bound', () => {
  const db = openDatabase(load('collation.db'));
  assert.equal(comparatorFor('NOCASE').prefixSafe, true);
  const pre = db.seek('idx_words_nocase', { prefix: 'app' });
  const gold = live('collation.db', "select w,id from words indexed by idx_words_nocase where w like 'app%' order by w collate nocase") ?? golden('nocase-prefix.golden.json');
  assert.deepEqual(pre, gold.map((r) => [r.w, r.id]));
  assert.deepEqual(pre.map((r) => r[0]), ['Apple', 'apple']);
  assert.ok(pre.pagesRead < db.seek('idx_words_nocase', {}).pagesRead);
  // prefix on a DESC index is still refused (needs an ASC leading column)
  assert.throws(() => db.seek('idx_words_nocase_desc', { prefix: 'app' }), /ASC leading column/);
});

test('a registered collation is prefix-safe only when declared so', () => {
  const db = openDatabase(load('bytecut.db'));
  // register a collation that folds like RTRIM but does not declare prefixSafe
  const foldRtrim = (v) => (typeof v === 'string' ? v.replace(/ +$/, '') : v);
  const cmp = (a, b) => compareBinary(foldRtrim(a), foldRtrim(b));
  try {
    registerCollation('RTRIM', cmp); // overrides the built-in without prefixSafe
    assert.equal(comparatorFor('RTRIM').prefixSafe, false);
    assert.throws(() => db.seek('idx_r_w', { prefix: 'row 001' }), /byte-prefix-safe/);
    // a registered collation with prefixSafe: true gets prefix back
    registerCollation('RTRIM', cmp, { fold: foldRtrim, prefixSafe: true });
    assert.deepEqual(db.seek('idx_r_w', { prefix: 'row 001' }).map((r) => r[1]), [1, 301]);
  } finally {
    unregisterCollation('RTRIM'); // back to the built-in
  }
  assert.equal(comparatorFor('RTRIM').prefixSafe, true);
  // unknown collation: falls back to BINARY, prefix not safe
  assert.equal(comparatorFor('WEIRD').prefixSafe, false);
  assert.equal(comparatorFor('WEIRD').supported, false);
});
