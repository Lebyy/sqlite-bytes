// Slice 13: index-selection planner (db.plan / db.chooseIndex) vs sqlite3 EXPLAIN QUERY PLAN.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDatabase, compareBinary } from '../src/sqlite.mjs';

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

/** sqlite3's chosen access path for a WHERE clause: the index name, "rowid", or null for SCAN. */
const eqp = (db, sql) => {
  try {
    const out = execFileSync('sqlite3', [path.join(here, 'fixtures', db), `explain query plan ${sql}`], { encoding: 'utf8' }).trim();
    const lines = out.split('\n').filter((l) => /SEARCH|SCAN/.test(l));
    const last = lines[lines.length - 1] || '';
    if (/USING INTEGER PRIMARY KEY/.test(last)) return 'rowid';
    const m = /USING (?:COVERING )?INDEX (\S+)/.exec(last);
    if (m) return m[1];
    return null; // full table SCAN
  } catch { return undefined; } // no sqlite3 on PATH
};

test('plan: equality picks the matching index and prices it with a real descent', () => {
  const db = openDatabase(load('indexes.db'));
  const plan = db.plan('items', { eq: 'banana' });
  assert.equal(plan[0].kind, 'index');
  assert.equal(plan[0].name, 'idx_items_name');
  assert.equal(plan[0].matched, 1);
  assert.ok(plan[0].measuredPagesRead >= 1);
  assert.ok(plan[0].estimatedPagesRead >= 1);
  assert.ok(plan[0].stats.entries >= 1);
  // an index whose leading column does not match is dropped entirely
  assert.deepEqual(plan.map((c) => c.name), ['idx_items_name']);
  // unique index equality
  assert.equal(db.chooseIndex('items', { eq: 'C3' })[0].name, 'idx_items_sku');
});

test('plan: ranges and prefixes rank by measured pagesRead', () => {
  const db = openDatabase(load('indexes.db'));
  const p = db.plan('items', { gte: 'a', lt: 'c' });
  assert.equal(p[0].name, 'idx_items_name');
  assert.equal(p[0].matched, 3);
  const wk = openDatabase(load('seek.db'));
  const pre = wk.plan('events', { prefix: 'event-01' });
  assert.equal(pre[0].name, 'idx_events_name');
  assert.equal(pre[0].matched, 100);
  assert.equal(pre[0].measuredPagesRead, 2);
  assert.equal(pre[0].estimatedPagesRead, 2);
  // multi-column index serves the leading column
  const idx = openDatabase(load('indexes.db'));
  assert.equal(idx.plan('multi', { eq: 'p' })[0].name, 'idx_multi_xy');
});

test('plan: prefix is not offered to a DESC or non-prefix-safe index', () => {
  const db = openDatabase(load('collation.db'));
  const p = db.plan('words', { prefix: 'app' });
  assert.equal(p[0].name, 'idx_words_nocase'); // NOCASE is prefix-safe (ASC)
  assert.ok(!p.some((c) => c.name === 'idx_words_nocase_desc'));
});

test('plan: numeric rowid equality is a candidate when the table has an INTEGER PRIMARY KEY', () => {
  const db = openDatabase(load('indexes.db'));
  const p = db.plan('items', { eq: 2 });
  assert.equal(p[0].kind, 'rowid');
  assert.equal(p[0].measuredPagesRead, 1);
  assert.equal(p[0].estimatedPagesRead, 1);
  assert.equal(p[0].matched, 1);
  // a table without a rowid alias offers no rowid path (dup: UNIQUE(a,b), no INTEGER PK)
  const other = openDatabase(load('indexes.db'));
  assert.ok(!other.plan('dup', { eq: 2 }).some((c) => c.kind === 'rowid'));
});

test('plan: partial indexes are skipped (no predicate is known to hold)', () => {
  const db = openDatabase(load('indexes.db'));
  const p = db.plan('items', { gte: 'a', lt: 'c' });
  assert.ok(!p.some((c) => c.name === 'idx_partial'));
});

test('plan: sqlite3 EXPLAIN QUERY PLAN agreement, with disagreements recorded not tuned', () => {
  const cases = [
    { db: 'indexes.db', table: 'items', sql: "select * from items where name = 'banana'", c: { eq: 'banana' }, expect: 'idx_items_name' },
    { db: 'indexes.db', table: 'items', sql: "select * from items where sku = 'C3'", c: { eq: 'C3' }, expect: 'idx_items_sku' },
    { db: 'indexes.db', table: 'items', sql: "select * from items where name >= 'a' and name < 'c'", c: { gte: 'a', lt: 'c' }, expect: 'idx_items_name' },
    { db: 'indexes.db', table: 'items', sql: 'select * from items where id = 2', c: { eq: 2 }, expect: 'rowid' },
    { db: 'indexes.db', table: 'multi', sql: "select * from multi where x = 'p'", c: { eq: 'p' }, expect: 'idx_multi_xy' },
    { db: 'seek.db', table: 'events', sql: 'select * from events where ts >= 1500', c: { gte: 1500 }, expect: 'idx_events_ts' },
    { db: 'collation.db', table: 'words', sql: "select * from words where w = 'apple' collate nocase", c: { eq: 'apple' }, expect: 'idx_words_nocase_desc' },
    { db: 'collation.db', table: 'words', sql: "select * from words where w >= 'caf' collate binary", c: { gte: 'caf' }, expect: 'idx_words_bin' },
    { db: 'bytecut.db', table: 'r', sql: "select * from r where w = 'row 001' collate rtrim", c: { eq: 'row 001' }, expect: 'idx_r_w' },
    { db: 'bytecut.db', table: 't', sql: "select * from t where s = 'ÿ'", c: { eq: 'ÿ' }, expect: 'idx_t_s' },
    // known disagreements: sqlite3 prints SCAN for LIKE searches; our constraint object is a
  // prefix constraint, so we offer the index. Neither is wrong — the constraint is stronger.
    { db: 'seek.db', table: 'events', sql: "select * from events where name like 'event-01%'", c: { prefix: 'event-01' }, expect: 'SCAN' },
    { db: 'collation.db', table: 'words', sql: "select * from words where w = 'APPLE' collate nocase", c: { eq: 'APPLE' }, expect: 'idx_words_nocase_desc' },
  ];
  const dbCache = new Map();
  const open = (f) => { if (!dbCache.has(f)) dbCache.set(f, openDatabase(load(f))); return dbCache.get(f); };
  const disagreements = [];
  for (const k of cases) {
    const db = open(k.db);
    const plan = db.plan(k.table, k.c);
    const chosen = plan.length > 0 ? plan[0].name : null;
    const sqlite = eqp(k.db, k.sql);
    if (sqlite === undefined) continue; // no CLI
    const expect = k.expect === 'SCAN' ? null : k.expect;
    if (chosen !== expect) disagreements.push(`${k.db} ${k.sql}: plan=${chosen} sqlite=${sqlite}`);
    // our choice is always a candidate sqlite3 could use; when sqlite3 picks an index, the
    // leading column and collation must match (we do not tune to match the tie-break)
    if (sqlite && chosen && sqlite !== chosen) {
      const a = db.indexes(k.table).find((i) => i.name === sqlite);
      const b = db.indexes(k.table).find((i) => i.name === chosen);
      if (a && b) assert.deepEqual(a.columns, b.columns, `${k.sql}: different leading columns ${chosen} vs ${sqlite}`);
    }
  }
  // Disagreements are recorded, not tuned away:
  //  - NOCASE equality: sqlite3 prefers the DESC index, we break the tie by name;
  //  - LIKE is a SCAN for sqlite3; our `prefix` constraint is stronger and offers the index.
  assert.deepEqual(disagreements.sort(), [
    "collation.db select * from words where w = 'apple' collate nocase: plan=idx_words_nocase sqlite=idx_words_nocase_desc",
    "collation.db select * from words where w = 'APPLE' collate nocase: plan=idx_words_nocase sqlite=idx_words_nocase_desc",
    "seek.db select * from events where name like 'event-01%': plan=idx_events_name sqlite=null",
  ].sort());
});

test('cost model: estimatedPagesRead from stats vs measuredPagesRead, disagreements recorded', () => {
  const cases = [
    { db: 'indexes.db', table: 'items', c: { eq: 'banana' } },
    { db: 'indexes.db', table: 'items', c: { gte: 'a', lt: 'c' } },
    { db: 'indexes.db', table: 'items', c: { eq: 'C3' } },
    { db: 'indexes.db', table: 'multi', c: { eq: 'p' } },
    { db: 'indexes.db', table: 'items', c: { eq: 2 } },
    { db: 'seek.db', table: 'events', c: { prefix: 'event-01' } },
    { db: 'seek.db', table: 'events', c: { gte: 'event-0500', lt: 'event-0510' } },
    { db: 'collation.db', table: 'words', c: { eq: 'APPLE' } },
    { db: 'bytecut.db', table: 't', c: { prefix: '日' } },
  ];
  const mismatches = [];
  for (const k of cases) {
    const db = openDatabase(load(k.db));
    for (const cand of db.plan(k.table, k.c)) {
      assert.ok(cand.estimatedPagesRead >= 1, `${k.db} ${cand.name}: estimate must be >= 1`);
      assert.ok(cand.measuredPagesRead >= 1);
      assert.ok(cand.stats && typeof cand.stats.entries === 'number');
      if (cand.estimatedPagesRead !== cand.measuredPagesRead) {
        mismatches.push(`${k.db} ${cand.name} ${JSON.stringify(k.c)}: est=${cand.estimatedPagesRead} meas=${cand.measuredPagesRead} estMatched=${cand.estimatedMatched} matched=${cand.matched}`);
      }
    }
  }
  // Recorded, not tuned: the key-rank selectivity heuristic guesses the match count
  // from the key's position in the key space; for a DESC index it does not flip the
  // rank, so the estimate (2) and the measured descent (3) disagree by one page.
  assert.deepEqual(mismatches, [
    'collation.db idx_words_nocase {"eq":"APPLE"}: est=2 meas=3 estMatched=204 matched=2',
  ]);
});

test('cost model: { measured: true } sorts by the measured descent', () => {
  const db = openDatabase(load('collation.db'));
  const est = db.plan('words', { eq: 'APPLE' });
  const meas = db.plan('words', { eq: 'APPLE' }, { measured: true });
  assert.ok(est.length >= 2 && meas.length === est.length);
  for (let i = 1; i < meas.length; i += 1) assert.ok(meas[i - 1].measuredPagesRead <= meas[i].measuredPagesRead);
  // every candidate carries both numbers
  for (const c of est) assert.ok('estimatedPagesRead' in c && 'measuredPagesRead' in c);
});

test('analyze(): builds in-memory stats from the real page structure', () => {
  const db = openDatabase(load('collation.db'));
  assert.equal(db.stats(), null); // nothing until analyze()
  const st = db.analyze();
  assert.deepEqual(Object.keys(st.tables).sort(), ['words']);
  assert.equal(st.tables.words.rows, 408);
  assert.ok(st.tables.words.height >= 1);
  const ix = st.indexes.idx_words_bin;
  assert.equal(ix.entries, 408);
  assert.equal(ix.distinct, 408); // all leading keys distinct
  assert.equal(ix.avgPerKey, 1);
  assert.ok(ix.buckets.length >= 1 && ix.buckets.length <= 16);
  assert.ok(ix.sample.length <= 128 && ix.sample.length > 0);
  // deterministic: a second analyze gives the same sample and buckets
  const again = db.analyze();
  assert.deepEqual(again.indexes.idx_words_bin.sample, ix.sample);
  assert.deepEqual(again.indexes.idx_words_bin.buckets, ix.buckets);
  assert.equal(db.stats().tables.words.rows, 408);
});

test('analyze(): distinct/avgPerKey count duplicates; partial indexes are skipped', () => {
  const db = openDatabase(load('bytecut.db'));
  const st = db.analyze();
  const rtrim = st.indexes.idx_r_w;
  // 300 rows "row NNN   " + "row 001" -> under RTRIM the sample sees trailing spaces;
  // raw distinct keys are all distinct (the index stores the raw text)
  assert.equal(rtrim.entries, 301);
  assert.ok(rtrim.avgPerKey >= 1);
  const idx = openDatabase(load('indexes.db'));
  const st2 = idx.analyze();
  assert.ok(!st2.indexes.idx_partial, 'partial index has no stats (skipped like in plan)');
  assert.equal(st2.indexes.idx_items_name.entries, 4);
  assert.equal(st2.indexes.idx_items_sku.distinct, 4);
});

test('plan(): statistics improve estimatedMatched over the key-rank guess', () => {
  const db = openDatabase(load('collation.db'));
  const before = db.plan('words', { eq: 'APPLE' }).find((c) => c.name === 'idx_words_nocase');
  assert.equal(before.estimateSource, 'key-rank');
  assert.equal(before.estimatedMatched, 204); // the recorded overestimate
  db.analyze();
  const after = db.plan('words', { eq: 'APPLE' }).find((c) => c.name === 'idx_words_nocase');
  assert.equal(after.estimateSource, 'stats');
  assert.ok(after.estimatedMatched < before.estimatedMatched, `stats estimate ${after.estimatedMatched} vs key-rank ${before.estimatedMatched}`);
  assert.ok(after.estimatedMatched >= 1);
  // measured descent is still the cross-check
  assert.equal(after.measuredPagesRead, 3);
  assert.equal(after.matched, 2);
});

test('plan(): range and prefix estimates use the sample, and stats still do not tune away disagreements', () => {
  const db = openDatabase(load('seek.db'));
  const noStats = db.plan('events', { prefix: 'event-01' }).find((c) => c.name === 'idx_events_name');
  assert.equal(noStats.estimateSource, 'key-rank');
  db.analyze();
  const withStats = db.plan('events', { prefix: 'event-01' }).find((c) => c.name === 'idx_events_name');
  assert.equal(withStats.estimateSource, 'stats');
  assert.ok(withStats.estimatedMatched >= 1);
  // full-scan constraint (no bounds) is not planned; eq uses the sample density
  const eq = db.plan('events', { eq: 'event-0100' }).find((c) => c.name === 'idx_events_name');
  assert.equal(eq.estimateSource, 'stats');
  assert.ok(eq.estimatedMatched <= 4, `eq estimate ${eq.estimatedMatched}`);
  // measured sorting still available
  const meas = db.plan('events', { prefix: 'event-01' }, { measured: true });
  for (let i = 1; i < meas.length; i += 1) assert.ok(meas[i - 1].measuredPagesRead <= meas[i].measuredPagesRead);
});

test('readSqliteStat1(): parses the persisted sqlite_stat1 table (ANALYZE)', () => {
  const db = openDatabase(load('stat1.db'));
  const s1 = db.readSqliteStat1();
  assert.ok(s1 instanceof Map);
  assert.deepEqual([...s1.keys()].sort(), ['idx_t_kind', 'idx_t_name', 'idx_u_a']);
  assert.equal(s1.get('idx_t_name').rows, 2000);
  assert.equal(s1.get('idx_t_name').avgPerKey, 5);
  assert.equal(s1.get('idx_t_kind').avgPerKey, 667);
  assert.equal(s1.get('idx_u_a').avgPerKey, 2);
  assert.equal(s1.get('idx_u_a').tbl, 'u');
  // golden from sqlite3: tbl|idx|stat
  const gold = fs.readFileSync(path.join(here, 'fixtures/stat1.golden.txt'), 'utf8').trim().split('\n').map((l) => l.split('|'));
  for (const [tbl, idx, stat] of gold) {
    assert.equal(s1.get(idx).tbl, tbl);
    assert.equal(s1.get(idx).stat, stat);
  }
  // a database without sqlite_stat1 returns null
  const plain = openDatabase(load('indexes.db'));
  assert.equal(plain.readSqliteStat1(), null);
});

test('plan(): prefers sqlite_stat1 for equality estimates and records the source', () => {
  const db = openDatabase(load('stat1.db'));
  db.readSqliteStat1();
  const p = db.plan('t', { eq: 'name-5' }).find((c) => c.name === 'idx_t_name');
  assert.equal(p.estimateSource, 'sqlite_stat1');
  assert.equal(p.estimatedMatched, 5); // avg rows per key from stat1
  assert.equal(p.matched, 5); // measured descent agrees here
  // range/prefix still use the analyze() sample (stat1's average is equality-only)
  db.analyze();
  const r = db.plan('t', { prefix: 'name-1' }).find((c) => c.name === 'idx_t_name');
  assert.equal(r.estimateSource, 'stats');
  assert.ok(r.estimatedMatched >= 1);
  // without stats and without stat1, the key-rank fallback is recorded
  const plain = openDatabase(load('indexes.db'));
  assert.equal(plain.plan('items', { eq: 'banana' })[0].estimateSource, 'key-rank');
});

test('plan(): sqlite_stat1 agreement with sqlite3 EQP on the stat1 fixture', () => {
  const db = openDatabase(load('stat1.db'));
  db.readSqliteStat1();
  const a = db.plan('t', { eq: 'name-5' })[0].name;
  const b = db.plan('t', { eq: 'a' })[0].name;
  const eqp = (sql) => {
    try {
      const out = execFileSync('sqlite3', [path.join(here, 'fixtures/stat1.db'), `explain query plan ${sql}`], { encoding: 'utf8' });
      const m = /USING (?:COVERING )?INDEX (\S+)/.exec(out);
      return m ? m[1] : null;
    } catch { return undefined; }
  };
  const qa = eqp("select * from t where name = 'name-5'");
  const qb = eqp("select * from t where kind = 'a'");
  if (qa !== undefined) {
    assert.equal(a, qa);
    assert.equal(b, qb);
  }
  // estimate vs measured on the stat1 fixture, recorded
  const kind = db.plan('t', { eq: 'a' }).find((c) => c.name === 'idx_t_kind');
  assert.equal(kind.estimateSource, 'sqlite_stat1');
  assert.equal(kind.estimatedMatched, 667); // stat1 avg
  assert.equal(kind.matched, 400); // real rows for kind='a'
});

test('stat4: this sqlite3 build has no ENABLE_STAT4, so the fallback (multi-column bounds) ships', () => {
  const opts = fs.readFileSync(path.join(here, 'fixtures/stat4-compile-options.txt'), 'utf8');
  assert.ok(!/ENABLE_STAT4/.test(opts), 'if this build has STAT4, replace this fallback with a stat4 reader');
  // evidence committed with the fixture; recorded in the README limits
  assert.ok(opts.split('\n').length > 50);
});

test('analyze(): per-prefix distinct counts for a composite index', () => {
  const db = openDatabase(load('indexes.db'));
  const st = db.analyze();
  const multi = st.indexes.idx_multi_xy;
  assert.deepEqual(multi.columns, ['x', 'y']);
  assert.deepEqual(multi.prefixDistinct, [2, 3]); // x: m,p; (x,y): m/n, p/r, p/q
});

test('plan(): multi-column equality uses the prefix distinct count for estimatedMatched', () => {
  const db = openDatabase(load('indexes.db'));
  db.analyze();
  const one = db.plan('multi', { eq: ['p'] }).find((c) => c.name === 'idx_multi_xy');
  assert.equal(one.estimateSource, 'stats');
  assert.equal(one.estimatedMatched, 2); // 3 entries / 2 distinct x
  assert.equal(one.matched, 2);
  const two = db.plan('multi', { eq: ['p', 'q'] }).find((c) => c.name === 'idx_multi_xy');
  assert.equal(two.estimatedMatched, 1); // 3 / 3 distinct (x,y)
  assert.equal(two.matched, 1);
  assert.deepEqual(db.seek('idx_multi_xy', { eq: ['p', 'q'] }), [['p', 'q', 1]]);
  // measured descent still the cross-check
  assert.ok(two.measuredPagesRead >= 1);
});

test('composite: eq on the leading column + range on the next (seek and plan)', () => {
  const db = openDatabase(load('comp.db'));
  db.analyze();
  const range = db.seek('idx_m_ab', { eq: ['g3'], gte: 'k020', lt: 'k030' });
  const gold = live('comp.db', "select a,b,c from m indexed by idx_m_ab where a='g3' and b>='k020' and b<'k030'") ?? golden('comp-range.golden.json');
  assert.equal(range.length, 6);
  assert.deepEqual(range.map((r) => [r[0], r[1], r[2]]), gold.map((r) => [r.a, r.b, r.c]));
  // full eq on the leading column
  const eq = db.seek('idx_m_ab', { eq: ['g3'] });
  const goldEq = live('comp.db', "select a,b,c from m indexed by idx_m_ab where a='g3'") ?? golden('comp-eq.golden.json');
  assert.equal(eq.length, 90);
  assert.deepEqual(eq.map((r) => [r[0], r[1], r[2]]), goldEq.map((r) => [r.a, r.b, r.c]));
  // plan: source stats; for eq-array + range the estimate is
  // entries/distinct(prefix k) × a key-rank range fraction — recorded, not
  // recorded: the stratified 512-tuple sample estimates 6 vs 6 real matches
  // (was 7 vs 6 at the 128-step sample, 1 with the key-rank fraction).
  const p = db.plan('m', { eq: ['g3'], gte: 'k020', lt: 'k030' }).find((c) => c.name === 'idx_m_ab');
  assert.equal(p.estimateSource, 'stats');
  assert.equal(p.matched, 6);
  assert.equal(p.measuredPagesRead, 2);
  assert.equal(p.estimatedMatched, 6);
  assert.ok(p.estimatedPagesRead >= 1);
  // eq only: entries / distinct(a)
  const eqPlan = db.plan('m', { eq: ['g3'] }).find((c) => c.name === 'idx_m_ab');
  assert.equal(eqPlan.estimatedMatched, 90);
  assert.equal(eqPlan.matched, 90);
});

test('composite: range on the LEADING column + a bound on column 2 (col2)', () => {
  const db = openDatabase(load('comp.db'));
  db.analyze();
  const got = db.seek('idx_m_ab', { gte: 'g3', lt: 'g5', col2: { gte: 'k020', lt: 'k030' } });
  const gold = live('comp.db', "select a,b,c from m indexed by idx_m_ab where a>='g3' and a<'g5' and b>='k020' and b<'k030'") ?? golden('comp2-range.golden.json');
  assert.equal(got.length, 12);
  assert.deepEqual(got.map((r) => [r[0], r[1], r[2]]), gold.map((r) => [r.a, r.b, r.c]));
  // col2 forms: gt/lte/prefix
  assert.deepEqual(db.seek('idx_m_ab', { gte: 'g3', lt: 'g4', col2: { prefix: 'k02', lte: 'k022' } }).map((r) => r[1]).every((b) => b.startsWith('k02') && b <= 'k022'), true);
  assert.throws(() => db.seek('idx_items_name', { gte: 'a', col2: { gte: 1 } }), /no second column|no such index/);
  // plan: stats estimate = entries × leadingFraction × col2Fraction — recorded overestimate
  const p = db.plan('m', { gte: 'g3', lt: 'g5', col2: { gte: 'k020', lt: 'k030' } }).find((c) => c.name === 'idx_m_ab');
  assert.equal(p.estimateSource, 'stats');
  assert.equal(p.matched, 12);
  assert.equal(p.measuredPagesRead, 2); // col2 lower bound is now in the descent: one leaf page fewer
  assert.equal(p.estimatedMatched, 12); // stratified 512-tuple sample: 12 vs 12 real (was 7 vs 12 at 128)
  assert.ok(p.estimatedPagesRead >= 1);
  // an index with no second column is dropped from the plan when col2 is given
  const idx = openDatabase(load('indexes.db'));
  idx.analyze();
  assert.equal(idx.plan('items', { gte: 'a', lt: 'c', col2: { gte: 'x' } }).some((c) => c.name === 'idx_items_name'), false);
});

test('composite: sqlite3 EQP for leading range + col2 agrees on index choice', () => {
  const db = openDatabase(load('comp.db'));
  db.analyze();
  const eqp = (sql) => {
    try {
      const out = execFileSync('sqlite3', [path.join(here, 'fixtures/comp.db'), `explain query plan ${sql}`], { encoding: 'utf8' });
      const m = /USING (?:COVERING )?INDEX (\S+)/.exec(out);
      return m ? m[1] : null;
    } catch { return undefined; }
  };
  const sql = "select * from m where a>='g3' and a<'g5' and b>='k020' and b<'k030'";
  const chosen = db.plan('m', { gte: 'g3', lt: 'g5', col2: { gte: 'k020', lt: 'k030' } })[0]?.name ?? null;
  const sqlite = eqp(sql);
  if (sqlite !== undefined) assert.equal(chosen, sqlite);
  // disagreement note: sqlite3 only uses the leading range (a>? AND a<?), it
  // does not apply the b bounds in the index search; we filter b ourselves.
  assert.equal(chosen, 'idx_m_ab');
});

test('composite: sqlite3 EQP agreement on the composite fixture; disagreements recorded', () => {
  const db = openDatabase(load('comp.db'));
  db.analyze();
  const eqp = (sql) => {
    try {
      const out = execFileSync('sqlite3', [path.join(here, 'fixtures/comp.db'), `explain query plan ${sql}`], { encoding: 'utf8' });
      const m = /USING (?:COVERING )?INDEX (\S+)/.exec(out);
      return m ? m[1] : null;
    } catch { return undefined; }
  };
  const cases = [
    { sql: "select * from m where a='g3' and b>='k020' and b<'k030'", c: { eq: ['g3'], gte: 'k020', lt: 'k030' } },
    { sql: "select * from m where a='g3'", c: { eq: ['g3'] } },
    { sql: "select * from m where a='g3' and b='k023'", c: { eq: ['g3', 'k023'] } },
  ];
  const disagreements = [];
  for (const k of cases) {
    const plan = db.plan('m', k.c);
    const chosen = plan.length ? plan[0].name : null;
    const sqlite = eqp(k.sql);
    if (sqlite === undefined) continue;
    if (chosen !== sqlite) disagreements.push(`${k.sql}: plan=${chosen} sqlite=${sqlite}`);
  }
  assert.deepEqual(disagreements, []);
});

test('stat1 composite: prefix averages drive estimatedMatched for eq arrays (no key-rank multiplication)', () => {
  const db = openDatabase(load('comp.db'));
  const s1 = db.readSqliteStat1();
  assert.equal(s1.get('idx_m_ab').avgPerKey, 90);
  assert.deepEqual(s1.get('idx_m_ab').prefixAvgs, [90, 6]); // rows/prefix1, rows/prefix2
  const one = db.plan('m', { eq: ['g3'] }).find((c) => c.name === 'idx_m_ab');
  assert.equal(one.estimateSource, 'sqlite_stat1');
  assert.equal(one.estimatedMatched, 90);
  assert.equal(one.matched, 90);
  const two = db.plan('m', { eq: ['g3', 'k023'] }).find((c) => c.name === 'idx_m_ab');
  assert.equal(two.estimateSource, 'sqlite_stat1');
  assert.equal(two.estimatedMatched, 6);
  assert.equal(two.matched, 6);
  // eq prefix + range: the stratified tuple sample estimates 6 vs 6 real
  // (was 7 vs 6 at the 128-step sample). The tuple sample comes from analyze().
  db.analyze();
  const rng = db.plan('m', { eq: ['g3'], gte: 'k020', lt: 'k030' }).find((c) => c.name === 'idx_m_ab');
  assert.equal(rng.estimateSource, 'stats');
  assert.equal(rng.matched, 6);
  assert.equal(rng.estimatedMatched, 6);
});

test('stat1 composite: without stat1 the sample-prefixDistinct path is still used', () => {
  const db = openDatabase(load('comp.db'));
  db.analyze(); // sample stats, no readSqliteStat1() call
  const one = db.plan('m', { eq: ['g3'] }).find((c) => c.name === 'idx_m_ab');
  assert.equal(one.estimateSource, 'stats');
  assert.equal(one.estimatedMatched, 90);
  // the recorded skew case is now 7 vs 6 (was 1 vs 6 with the key-rank fraction)
  const rng = db.plan('m', { eq: ['g3'], gte: 'k020', lt: 'k030' }).find((c) => c.name === 'idx_m_ab');
  assert.equal(rng.estimatedMatched, 6);
  assert.equal(rng.matched, 6);
});

test('composite: col2 lower bound is part of the descent (fewer entries visited, same rows)', () => {
  const db = openDatabase(load('comp.db'));
  const full = db.seek('idx_m_ab', { gte: 'g3', lt: 'g5' });
  const withCol2 = db.seek('idx_m_ab', { gte: 'g3', lt: 'g5', col2: { gte: 'k020', lt: 'k030' } });
  assert.equal(withCol2.length, 12);
  assert.equal(full.length, 180);
  // the descent starts at (g3, k020), so the entries scanned before the first
  // match are skipped: visited includes the entries the scan returned +
  // filtered, not the leading range's earlier b's
  assert.ok(withCol2.visited < full.visited, `visited ${withCol2.visited} vs ${full.visited}`);
  assert.equal(full.visited, 450); // 180 rows, but the scan decodes all 450 entries in g3..g4 groups
  // col2 upper stops each leading group once b >= k030, so the scan decodes
  // only the in-range entries: visited 32, skipped 144 (recorded honestly)
  assert.equal(withCol2.visited, 32);
  assert.equal(withCol2.skipped, 144);
  assert.ok(withCol2.pagesRead < full.pagesRead, `pages ${withCol2.pagesRead} vs ${full.pagesRead}`);
  // identical rows to the golden (same as slice 19)
  const gold = live('comp.db', "select a,b,c from m indexed by idx_m_ab where a>='g3' and a<'g5' and b>='k020' and b<'k030'") ?? golden('comp2-range.golden.json');
  assert.deepEqual(withCol2.map((r) => [r[0], r[1], r[2]]), gold.map((r) => [r.a, r.b, r.c]));
  // gt on col2 is exclusive; prefix on col2 still filters
  const gt = db.seek('idx_m_ab', { gte: 'g3', lt: 'g5', col2: { gt: 'k020', lt: 'k030' } });
  assert.ok(gt.every((r) => r[1] > 'k020' && r[1] < 'k030'));
  assert.equal(gt.length, withCol2.length); // no rows have b == 'k020' in this fixture
  assert.ok(db.seek('idx_m_ab', { gte: 'g3', lt: 'g5', col2: { prefix: 'k02' } }).every((r) => r[1].startsWith('k02')));
});

test('col2 upper: per-leading-group early stop skips entries, matches sqlite3 golden', () => {
  const db = openDatabase(load('comp.db'));
  // a>='g3' and a<'g5' and b<'k030'
  const got = db.seek('idx_m_ab', { gte: 'g3', lt: 'g5', col2: { lt: 'k030' } });
  const gold = live('comp.db', "select a,b,c from m indexed by idx_m_ab where a>='g3' and a<'g5' and b<'k030'") ?? golden('comp2-upper.golden.json');
  assert.equal(got.length, 36);
  assert.deepEqual(got.map((r) => [r[0], r[1], r[2]]), gold.map((r) => [r.a, r.b, r.c]));
  assert.equal(got.skipped, 360); // entries past b >= 'k030' in each leading group
  assert.equal(got.visited, 90); // decoded entries, vs 450 without the stop
  // lte is inclusive at the boundary
  const inc = db.seek('idx_m_ab', { gte: 'g3', lt: 'g5', col2: { lte: 'k023' } });
  assert.ok(inc.every((r) => r[1] <= 'k023'));
  assert.ok(inc.length >= got.length - 24);
  // eq-prefix + col2 upper still works (no descent lower pair needed)
  const eqp = db.seek('idx_m_ab', { eq: ['g3'], col2: { lt: 'k030' } });
  assert.ok(eqp.every((r) => r[0] === 'g3' && r[1] < 'k030'));
});

test('tuple sample: stratified first-pass includes a rare leading value the old ≤128 stride missed', () => {
  const db = openDatabase(load('rare.db'));
  db.analyze();
  const st = db.stats().indexes.idx_r_ab;
  assert.equal(st.entries, 3003);
  assert.equal(st.distinct, 21);
  assert.ok(st.tupleSample.some((t) => t[0] === 'rare'), 'rare leading value must be in the tuple sample');
  // a 128-entry leading-key stride over 3003 entries steps every 23 rows; the
  // three 'rare' rows sit at the end, so the old stride sample never saw them.
  const oldStride = Math.max(1, Math.floor(3003 / 128));
  let oldHit = false;
  for (let i = 0; i < 3003 && !oldHit; i += oldStride) oldHit = i >= 3000;
  assert.equal(oldHit, false);
  // with the rare value represented, the estimate and the measured descent agree
  const p = db.plan('r', { eq: ['rare'], gte: 'k002', lt: 'k004' })[0];
  assert.equal(p.matched, 2);
  assert.equal(p.estimateSource, 'stats');
  assert.ok(p.estimatedMatched >= 1);
  const gold = live('rare.db', "select a,b,c from r indexed by idx_r_ab where a='rare' and b>='k002' and b<'k004'") ?? golden('rare.golden.json');
  assert.deepEqual(db.seek('idx_r_ab', { eq: ['rare'], gte: 'k002', lt: 'k004' }).map((r) => [r[0], r[1], r[2]]), gold.map((r) => [r.a, r.b, r.c]));
  assert.equal(gold.length, 2);
});

test('tuple histograms: per-column equi-depth buckets change an estimate vs the slice-24 tuple count', () => {
  const db = openDatabase(load('comp.db'));
  db.readSqliteStat1();
  db.analyze();
  const st = db.stats().indexes.idx_m_ab;
  assert.equal(st.tupleHistograms.length, 2); // one histogram per indexed column
  for (const h of st.tupleHistograms) {
    assert.ok(h.length >= 1 && h.length <= 16);
    assert.equal(h.reduce((a, b) => a + b.count, 0), st.tupleSample.length); // equi-depth: counts cover the sample
    // bounds are ordered
    for (let i = 1; i < h.length; i += 1) assert.ok(compareBinary(h[i - 1].lo, h[i].lo) <= 0);
  }
  // g3, b in [k140, k150): half-span buckets gave 9; linear interpolation
  // inside the bucket gives 6 vs 6 real (fixed). Recorded, not tuned.
  const p = db.plan('m', { eq: ['g3'], gte: 'k140', lt: 'k150' })[0];
  assert.equal(p.matched, 6);
  assert.equal(p.estimatedMatched, 6);
  assert.equal(p.estimateSource, 'stats');
  // the first bucket was the standing worst case: [k000, k010) estimated 11
  // vs 6 real. Root cause measured: bucket interpolation is linear in
  // keyRank, which encodes a short string as a base-256 INTEGER, so the
  // digit carry k009 -> k010 spans 247 rank units while k007 -> k008 spans 1
  // (k010 lands at 0.98 of its bucket, not ~0.375). The fraction now counts
  // the sorted sample values, which is a measurement, not an interpolation:
  // 8 vs 6 real, down from 11. Recorded, not tuned.
  const q0 = db.plan('m', { eq: ['g3'], gte: 'k000', lt: 'k010' })[0];
  assert.equal(q0.matched, 6);
  assert.equal(q0.estimatedMatched, 8);
  // a bucket-only range where the sample has zero tuples still gets a chain
  // estimate from the histogram instead of a 0/1 — but the descent itself
  // returns 0 rows, so since slice 33 the reported estimate is 0 and the
  // chain's figure stays visible as `chainEstimate`.
  const q = db.plan('m', { eq: ['g3'], gte: 'k146', lt: 'k147' })[0];
  assert.equal(q.matched, 0);
  assert.equal(q.deadEnd, true);
  assert.equal(q.estimatedMatched, 0);
  assert.ok(q.chainEstimate >= 1, 'the histogram chain still says >= 1, recorded');
});

test('histogram fractions count sample order statistics instead of interpolating a non-linear rank', () => {
  // The interpolation divided by keyRank, which treats 'k010' as a base-256
  // integer: k007 -> k010 is 249 units, k007 -> k008 is 1. A bucket spanning
  // k007..k015 therefore put k010 at 0.98 of its span and claimed 56.4 of the
  // 460 sample tuples lay in [k000, k010) when only 40 did. Counting the
  // sorted sample values gives the measured fraction (40/460).
  const db = openDatabase(load('comp.db'));
  db.analyze();
  const st = db.stats().indexes.idx_m_ab;
  const vals = st.tupleSample.map((t) => t[1]);
  const real = vals.filter((v) => v >= 'k000' && v < 'k010').length;
  assert.equal(real, 40);
  assert.ok(real / vals.length < 0.09, 'the interpolated fraction claimed 56.4/460 = 0.123');

  // the interpolated path is still the fallback for a range the sample misses
  // entirely: [k146, k147) has no sample tuple, the chain says >= 1, and the
  // 0-row descent reports 0 (chainEstimate keeps the chain's number).
  const q = db.plan('m', { eq: ['g3'], gte: 'k146', lt: 'k147' })[0];
  assert.equal(q.matched, 0);
  assert.equal(q.estimatedMatched, 0);
  assert.ok(q.chainEstimate >= 1);

  // and a range that IS covered lands on the measured count
  const p = db.plan('m', { eq: ['g3'], gte: 'k140', lt: 'k150' })[0];
  assert.equal(p.estimatedMatched, 6);
  assert.equal(p.matched, 6);
});

test('three-column: eq col0 + range col1 + col3 bound, direct joint sample count, sqlite3 golden', () => {
  const db = openDatabase(load('comp3.db'));
  db.analyze();
  const st = db.stats().indexes.idx_t_abc;
  assert.equal(st.tupleHistograms.length, 3); // one histogram per indexed column
  const cons = { eq: ['g2'], gte: 'k010', lt: 'k030', col3: { gte: 'v05', lt: 'v20' } };
  const got = db.seek('idx_t_abc', cons);
  const gold = live('comp3.db', "select a,b,c from t indexed by idx_t_abc where a='g2' and b>='k010' and b<'k030' and c>='v05' and c<'v20'") ?? golden('comp3.golden.json');
  assert.equal(got.length, 20);
  assert.deepEqual(got.map((r) => [r[0], r[1], r[2]]), gold.map((r) => [r.a, r.b, r.c]));
  const p = db.plan('t', cons)[0];
  assert.equal(p.estimateSource, 'stats');
  assert.equal(p.matched, 20);
  // recorded: 21 vs 20 real (joint sample count; the old independent
  // histogram chain assumed independence and said 31)
  assert.equal(p.estimatedMatched, 21);
  assert.ok(Math.abs(p.estimatedMatched - p.matched) <= 1, 'three-column estimate must land within 1 of real');
  assert.equal(p.measuredPagesRead, 2);
  // col3 with gt/lte and prefix forms
  assert.ok(db.seek('idx_t_abc', { eq: ['g2'], gte: 'k010', lt: 'k030', col3: { gt: 'v05', lte: 'v20' } }).every((r) => r[2] > 'v05' && r[2] <= 'v20'));
  assert.ok(db.seek('idx_t_abc', { eq: ['g2'], gte: 'k010', lt: 'k030', col3: { prefix: 'v1' } }).every((r) => r[2].startsWith('v1')));
  // an index with fewer than 3 columns rejects col3
  assert.throws(() => db.seek('idx_t_abc', { eq: ['g2'], col3: { gte: 'v05' } }).length && (() => { const db2 = openDatabase(load('comp.db')); db2.seek('idx_m_ab', { eq: ['g3'], col3: { gte: 'k020' } }); })(), /no third column|no such index/);
});

test('col3 descent: the col3 lower bound and per-group upper stop skip entries, same golden rows', () => {
  const db = openDatabase(load('comp3.db'));
  db.analyze();
  const cons = { eq: ['g2'], gte: 'k010', lt: 'k030', col3: { gte: 'v05', lt: 'v20' } };
  const withCol3 = db.seek('idx_t_abc', cons);
  const noCol3 = db.seek('idx_t_abc', { eq: ['g2'], gte: 'k010', lt: 'k030' });
  assert.equal(withCol3.length, 20);
  assert.equal(noCol3.length, 60);
  assert.equal(noCol3.visited, 69);
  // the descent starts at [g2, k010, v05] and stops each (g2, k) group at v20
  assert.equal(withCol3.visited, 32);
  assert.equal(withCol3.skipped, 37);
  assert.ok(withCol3.visited < noCol3.visited);
  assert.equal(withCol3.pagesRead, 2);
  // rows still identical to the sqlite3 golden
  const gold = live('comp3.db', "select a,b,c from t indexed by idx_t_abc where a='g2' and b>='k010' and b<'k030' and c>='v05' and c<'v20'") ?? golden('comp3.golden.json');
  assert.deepEqual(withCol3.map((r) => [r[0], r[1], r[2]]), gold.map((r) => [r.a, r.b, r.c]));
  // estimate unchanged: stats, 31 vs 20 real (recorded, not tuned)
  const p = db.plan('t', cons)[0];
  assert.equal(p.estimateSource, 'stats');
  assert.equal(p.estimatedMatched, 21);
  assert.equal(p.matched, 20);
});

test('slice 28: three-column estimate uses the joint sample, not an independence product', () => {
  const db = openDatabase(load('comp3.db'));
  db.analyze();
  const hist = db.stats().indexes.idx_t_abc;
  // the joint count is a real measurement over the tuple sample
  const joint = hist.tupleSample.filter((t) => t[0] === 'g2' && t[1] >= 'k010' && t[1] < 'k030' && t[2] >= 'v05' && t[2] < 'v20').length;
  assert.ok(joint > 0, 'the sample must contain tuples matching all three predicates');
  const cons = { eq: ['g2'], gte: 'k010', lt: 'k030', col3: { gte: 'v05', lt: 'v20' } };
  const p = db.plan('t', cons)[0];
  assert.equal(p.estimatedMatched, Math.max(1, Math.round((joint * hist.entries) / hist.tupleSample.length)));
  // the histogram chain would have said 31; the joint count is at most that
  assert.ok(p.estimatedMatched < 31, `joint estimate ${p.estimatedMatched} should beat the independence product`);
  // exclusion forms still land on real rows
  assert.equal(db.seek('idx_t_abc', { eq: ['g2'], gte: 'k010', lt: 'k030', col3: { gt: 'v05', lt: 'v20' } }).every((r) => r[2] > 'v05'), true);
});

test('slice 28: col3 upper joins the descent upper key instead of per-group stops only', () => {
  const db = openDatabase(load('comp3.db'));
  db.analyze();
  const cons = { eq: ['g2'], gte: 'k010', lte: 'k030', col3: { gte: 'v05', lt: 'v20' } };
  const got = db.seek('idx_t_abc', cons);
  const gold = live('comp3.db', "select a,b,c from t indexed by idx_t_abc where a='g2' and b>='k010' and b<='k030' and c>='v05' and c<'v20'") ?? null;
  if (gold) assert.deepEqual(got.map((r) => [r[0], r[1], r[2]]), gold.map((r) => [r.a, r.b, r.c]));
  assert.ok(got.every((r) => r[1] <= 'k030' && r[2] >= 'v05' && r[2] < 'v20'));
  // inclusive both ends keeps a row exactly at the boundary (comp3's c column
  // takes values v00/v06/v14/v20/v26/v34, so v20 is a real boundary value)
  const incl = db.seek('idx_t_abc', { eq: ['g2'], gte: 'k010', lte: 'k030', col3: { gte: 'v05', lte: 'v20' } });
  assert.ok(incl.some((r) => r[2] === 'v20'), 'inclusive upper must keep the boundary row');
  const excl = db.seek('idx_t_abc', { eq: ['g2'], gte: 'k010', lte: 'k030', col3: { gte: 'v05', lt: 'v20' } });
  assert.ok(!excl.some((r) => r[2] === 'v20'), 'exclusive upper must drop the boundary row');
  // the extended upper key must not lose rows the plain upper key found
  const plain = db.seek('idx_t_abc', { eq: ['g2'], gte: 'k010', lte: 'k030', col3: { gte: 'v05' } });
  assert.ok(got.length <= plain.length);
  assert.deepEqual(got.filter((r) => plain.some((q) => q[0] === r[0] && q[1] === r[1] && q[2] === r[2])).length, got.length);
});

test('slice 28: col3 group identity follows the index comparator, not ===', () => {
  // comp3's idx_t_abc is a three-column index; a bounded seek there exercises
  // the pair-grouping branch, and the NOCASE single-column indexes exercise the
  // comparator-aware path for a non-BINARY collation.
  const db = openDatabase(load('collation.db'));
  db.analyze();
  const nocase = db.seek('idx_words_nocase', { eq: 'apple' });
  assert.ok(nocase.every((e) => String(e[0]).toLowerCase() === 'apple'), 'NOCASE equality must fold case');
  const three = openDatabase(load('comp3.db'));
  three.analyze();
  const r = three.seek('idx_t_abc', { eq: ['g2'], gte: 'k010', lt: 'k030', col3: { gte: 'v05', lt: 'v20' } });
  assert.equal(r.length, 20);
  assert.ok(r.every((e) => e[0] === 'g2' && e[1] >= 'k010' && e[1] < 'k030' && e[2] >= 'v05' && e[2] < 'v20'));
});

test('three-column fallback: column-3 histogram is consulted when no sample tuple matches all three predicates', () => {
  // comp4.db is 3600 rows over 1200 distinct leading values ('g0000'..'g1199'),
  // three rows each, with b and c fully correlated (b='k0n' <=> c='v0n'). The
  // stratified tuple sample caps at 512 entries, so many leading values — here
  // g0900 — never appear in it. A bound on all three columns then has no joint
  // sample hit at all and the estimator takes its chain/fallback path.
  const db = openDatabase(load('comp4.db'));
  db.analyze();
  const st = db.stats().indexes.idx_t_abc;
  assert.equal(st.entries, 3600);
  assert.ok(!st.tupleSample.some((t) => t[0] === 'g0900'), 'g0900 must be absent from the sample to force the fallback');

  const q = { eq: ['g0900'], gte: 'k000', col3: { gte: 'v01', lt: 'v02' } };
  const p = db.plan('t', q)[0];
  const got = db.seek('idx_t_abc', q);
  // the real answer is one row; col2's histogram says ~1/3 of the sample falls
  // in [v01,v02) given b>=k000, and the leading group averages 3 rows.
  assert.equal(got.length, 1);
  assert.equal(p.matched, 1);
  assert.equal(p.estimatedMatched, 1);
  assert.equal(p.estimateSource, 'stats', 'the stats path must be the one answering');
  // the key-rank fallback this replaced ignored the column-3 histogram entirely
  // and predicted 9 rows for this one-row query.
  assert.ok(p.estimatedMatched < 9, 'must do better than the col3-blind key-rank product');

  const gold = live('comp4.db', "select a,b,c from t indexed by idx_t_abc where a='g0900' and b>='k000' and c>='v01' and c<'v02'") ?? golden('comp4.golden.json');
  assert.deepEqual(got.map((r) => [r[0], r[1], r[2]]), gold.map((r) => [r.a, r.b, r.c]));
  assert.equal(gold.length, 1);

  // the two bounded triads still land on the real count through the same path
  for (const [lo, hi, cLo, cHi] of [['k011', 'k028', 'v00', 'v10'], ['k000', 'k020', 'v01', 'v02']]) {
    const t = db.plan('t', { eq: ['g0900'], gte: lo, lt: hi, col3: { gte: cLo, lt: cHi } })[0];
    assert.equal(t.estimateSource, 'stats');
    assert.equal(t.estimatedMatched, 1);
    assert.equal(t.matched, 1);
  }
});

test('three-column fallback: joint sample count beats the independence product when the leading group is in the sample', () => {
  // comp5.db is 8000 rows over 20 leading values, 400 rows each, with b and c
  // anti-correlated inside every group (b='k0nn' <=> c='v3(99-nn)'). The
  // tuple sample holds ~24 of each group's 400 rows, so a bound can pick
  // tuples on each column while missing the intersection entirely.
  const db = openDatabase(load('comp5.db'));
  db.analyze();
  const st = db.stats().indexes.idx_t_abc;
  assert.equal(st.entries, 8000);
  const grp = st.tupleSample.filter((t) => t[0] === 'g010');
  assert.ok(grp.length > 0, 'the leading group must be in the sample for this case');
  assert.equal(grp.filter((t) => t[1] >= 'k150' && t[2] >= 'v245').length, 0, 'the sample intersection must be empty to exercise the fallback');
  assert.ok(grp.filter((t) => t[1] >= 'k150').length > 0 && grp.filter((t) => t[2] >= 'v245').length > 0, 'both marginals must be non-empty, so the independence product is the wrong answer');

  const q = { eq: ['g010'], gte: 'k150', col3: { gte: 'v245' } };
  const p = db.plan('t', q)[0];
  const got = db.seek('idx_t_abc', q);
  assert.equal(p.estimateSource, 'stats');
  assert.equal(got.length, 5);
  // the histogram product (14/24 * 10/24 * 400) said 93; the joint sample
  // count says ~1, which is the honest lower bound the sample supports.
  assert.equal(p.estimatedMatched, 1);
  const gold = live('comp5.db', "select a,b,c from t indexed by idx_t_abc where a='g010' and b>='k150' and c>='v245'") ?? golden('comp5.golden.json');
  assert.deepEqual(got.map((r) => [r[0], r[1], r[2]]), gold.map((r) => [r.a, r.b, r.c]));
  assert.equal(gold.length, 5);

  // a bound that the sample does intersect still lands on the real count
  const ok = db.plan('t', { eq: ['g010'], gte: 'k100', col3: { gte: 'v250' } })[0];
  assert.equal(ok.estimatedMatched, 49);
  assert.equal(ok.matched, 50);
});

test('slice 32: a descent that returns 0 rows is still a plan, not a missing plan', () => {
  // comp6.db is 600 leading values x 9 rows (5400 rows). Inside every group b
  // runs k(base+j) and c = v(16-b): perfectly anti-correlated, so the
  // intersection is empty whenever both bounds are high. The group base
  // cycles 0..8, so the first-entry (min-b) sample spans k00..k08 and both
  // histograms have width. g599 is NOT in the 512-tuple sample
  // (prefixDistinct[0] = 600), so the histogram chain is what answers:
  // f1 x f2 x entries/distinct.
  const db = openDatabase(load('comp6.db'));
  db.analyze();
  const st = db.stats().indexes.idx_t_abc;
  assert.equal(st.entries, 5400);
  assert.ok(!st.tupleSample.some((t) => t[0] === 'g599'), 'g599 must be absent from the sample to force the fallback');
  assert.ok(st.tupleSample.some((t) => t[0] === 'g000'), 'the sample must be non-empty and stratified');

  const q = { eq: ['g599'], gte: 'k07', col3: { gte: 'v10' } };
  const got = db.seek('idx_t_abc', q);
  assert.equal(got.length, 0, 'the descent is a genuine 0-row descent');
  const plan = db.plan('t', q);
  // before slice 32 plan() returned [] here: the 0-row descent was skipped and
  // an empty intersection was indistinguishable from "no usable index".
  assert.equal(plan.length, 1);
  const p = plan[0];
  assert.equal(p.deadEnd, true);
  assert.equal(p.matched, 0);
  // slice 33: the descent measured 0 rows, so the estimate is 0 too; the
  // chain's 2 stays visible as chainEstimate.
  assert.equal(p.estimatedMatched, 0, 'a 0-row descent estimates 0');
  assert.equal(p.chainEstimate, 2, 'the histogram chain said 2 for this empty intersection');
  assert.equal(p.estimateSource, 'stats');
  assert.ok(p.estimatedPagesRead >= 1 && p.measuredPagesRead >= 1);

  // the fixture really is an empty intersection with both marginals non-empty
  const all = db.indexEntries('idx_t_abc');
  const grp = all.filter((e) => e[0] === 'g599');
  assert.equal(grp.length, 9);
  assert.ok(grp.some((e) => e[1] >= 'k07') && grp.some((e) => e[2] >= 'v10'));
  assert.equal(grp.filter((e) => e[1] >= 'k07' && e[2] >= 'v10').length, 0);
  const gold = live('comp6.db', "select a,b,c from t indexed by idx_t_abc where a='g599' and b>='k07' and c>='v10'") ?? [];
  assert.equal(gold.length, 0);

  // a descent that DOES return rows is not flagged, and keeps its rank
  const ok = db.plan('t', { eq: ['g000'], gte: 'k00', col3: { gte: 'v00' } })[0];
  assert.ok(ok.matched > 0 && !ok.deadEnd);
  assert.ok(ok.matched >= 1 && ok.estimatedMatched >= 1);
});

test('slice 32: an index whose leading column does not match is still dropped, not a dead end', () => {
  // indexes.db items: eq 'banana' matches idx_items_name only. idx_items_sku
  // also descends to 0 rows, but it is a wrong index, not an empty answer:
  // dead-end candidates only surface when NO index survives.
  const db = openDatabase(load('indexes.db'));
  const plan = db.plan('items', { eq: 'banana' });
  assert.deepEqual(plan.map((c) => c.name), ['idx_items_name']);
  // a value no index matches at all -> the dead ends are surfaced
  const none = db.plan('items', { eq: 'zzz-no-such-value' });
  assert.ok(none.length >= 1);
  assert.ok(none.every((c) => c.matched === 0 && c.deadEnd === true));
});

test('slice 32: seek() does not over-include the col1 upper boundary when a col3 upper extends the key', () => {
  // fuzzing comp3 against brute force found: eq ['g0'] + lt 'k042' + col3
  // lt 'v36' returned 140 entries where 120 match. The scan upper key is
  // [g0, k042, v36], and entries with b == k042 and c < v36 compare smaller
  // than it, so the descent kept them; the scalar col1 upper had no
  // post-filter. Now it does.
  const db = openDatabase(load('comp3.db'));
  const all = db.indexEntries('idx_t_abc');
  const cases = [
    { eq: ['g0'], lt: 'k000', col3: { lt: 'v36' } },
    { eq: ['g0'], lt: 'k042', col3: { lt: 'v36' } },
    { eq: ['g0'], lt: 'k042', col3: { lt: 'v19' } },
    { eq: ['g0'], lte: 'k042', col3: { lte: 'v36' } },
  ];
  for (const cons of cases) {
    const got = db.seek('idx_t_abc', cons);
    const brute = all.filter((e) => {
      if (e[0] !== 'g0') return false;
      if (cons.lt !== undefined && !(e[1] < cons.lt)) return false;
      if (cons.lte !== undefined && !(e[1] <= cons.lte)) return false;
      if (cons.col3.lt !== undefined && !(e[2] < cons.col3.lt)) return false;
      if (cons.col3.lte !== undefined && !(e[2] <= cons.col3.lte)) return false;
      return true;
    });
    assert.equal(got.length, brute.length, JSON.stringify(cons));
  }
});

test('slice 33: eqAny is an OR of equalities — two descents, summed estimate, deduped rows', () => {
  // comp.db idx_m_ab: g3 and g5 are 90 rows each; their union is 180.
  const db = openDatabase(load('comp.db'));
  db.analyze();
  const a = db.seek('idx_m_ab', { eq: ['g3'] });
  const b = db.seek('idx_m_ab', { eq: ['g5'] });
  assert.equal(a.length, 90);
  assert.equal(b.length, 90);
  const u = db.seek('idx_m_ab', { eqAny: [['g3'], ['g5']] });
  assert.equal(u.length, 180, 'the union is the two sets, no duplicates');
  assert.equal(u.pagesRead, a.pagesRead + b.pagesRead, 'two descents, pages summed');
  // dedupe: the same value twice must not double the rows
  const dup = db.seek('idx_m_ab', { eqAny: [['g3'], ['g3']] });
  assert.equal(dup.length, 90);

  // the estimate is the sum of the per-value estimates: 90 + 90
  const p = db.plan('m', { eqAny: [['g3'], ['g5']] })[0];
  assert.equal(p.name, 'idx_m_ab');
  assert.equal(p.estimatedMatched, 180);
  assert.equal(p.matched, 180);
  assert.equal(p.estimateSource, 'stats');
  const three = db.plan('m', { eqAny: [['g3'], ['g5'], ['g7']] })[0];
  assert.equal(three.estimatedMatched, 270);
  assert.equal(three.matched, 270);
  // an eqAny combined with a range on the next column still works
  const r = db.plan('m', { eqAny: [['g3']], gte: 'k020', lt: 'k030' })[0];
  assert.equal(r.estimatedMatched, 6);
  assert.equal(r.matched, 6);
  // a single value behaves like a plain eq
  const one = db.plan('m', { eqAny: [['g3']] })[0];
  assert.equal(one.estimatedMatched, 90);
  assert.equal(one.matched, 90);
});

test('slice 33: a dead-end candidate estimates 0 and keeps the chain figure visible', () => {
  const db = openDatabase(load('comp6.db'));
  db.analyze();
  const p = db.plan('t', { eq: ['g599'], gte: 'k07', col3: { gte: 'v10' } })[0];
  assert.equal(p.deadEnd, true);
  assert.equal(p.matched, 0);
  assert.equal(p.estimatedMatched, 0, 'the descent measured 0 rows, so the estimate is 0');
  assert.equal(p.chainEstimate, 2, 'the histogram chain said 2 — kept visible, not hidden');
  assert.ok(p.estimatedPagesRead >= 1 && p.measuredPagesRead >= 1);
  // a real candidate keeps its nonzero estimate
  const ok = db.plan('t', { eq: ['g000'], gte: 'k00', col3: { gte: 'v00' } })[0];
  assert.ok(!ok.deadEnd && ok.matched > 0 && ok.estimatedMatched > 0);
  assert.equal(ok.chainEstimate, undefined);
});

test('slice 34: eqAny on the second column with an eq prefix — a=v AND (b=v1 OR b=v2)', () => {
  // comp.db idx_m_ab: g3 has 15 distinct b values, 6 rows each; k023 and
  // k033 are each 6 rows, so their union is 12.
  const db = openDatabase(load('comp.db'));
  db.analyze();
  const all = db.seek('idx_m_ab', { eq: ['g3'] });
  const brute = all.filter((e) => e[1] === 'k023' || e[1] === 'k033');
  assert.equal(brute.length, 12, 'the fixture really has 12 rows for g3 AND (k023 OR k033)');
  const got = db.seek('idx_m_ab', { eq: ['g3'], eqAny: ['k023', 'k033'] });
  assert.equal(got.length, 12, 'prefix + OR on the second column');
  assert.equal(got.pagesRead, db.seek('idx_m_ab', { eq: ['g3', 'k023'] }).pagesRead
    + db.seek('idx_m_ab', { eq: ['g3', 'k033'] }).pagesRead, 'two descents, pages summed');
  // three OR values on the second column
  const three = db.seek('idx_m_ab', { eq: ['g3'], eqAny: ['k023', 'k033', 'k043'] });
  assert.equal(three.length, 18);
  // plan() sums the per-value estimates: 6 + 6
  const p = db.plan('m', { eq: ['g3'], eqAny: ['k023', 'k033'] })[0];
  assert.equal(p.name, 'idx_m_ab');
  assert.equal(p.estimatedMatched, 12);
  assert.equal(p.matched, 12);
  const p3 = db.plan('m', { eq: ['g3'], eqAny: ['k023', 'k033', 'k043'] })[0];
  assert.equal(p3.estimatedMatched, 18);
  assert.equal(p3.matched, 18);
  // a duplicated value is one descent, not two: rows and estimate both 6
  const dup = db.plan('m', { eq: ['g3'], eqAny: ['k023', 'k023'] })[0];
  assert.equal(dup.matched, 6);
  assert.equal(dup.estimatedMatched, 6);
  // a prefix value that is not present is still a dead end, not a wrong answer
  const miss = db.plan('m', { eq: ['g3'], eqAny: ['k999', 'k998'] })[0];
  assert.equal(miss.matched, 0);
  assert.equal(miss.estimatedMatched, 0);
  assert.equal(miss.deadEnd, true);
});

test('slice 34: eqAny values normalize like an eq array (scalar vs array, duplicate sum)', () => {
  const db = openDatabase(load('comp.db'));
  db.analyze();
  // `eqAny: ['g3']` must estimate like `eq: ['g3']` (90), not like the
  // scalar `eq: 'g3'` (91, a different stat1 branch) — recorded, not tuned.
  const arr = db.plan('m', { eq: ['g3'] })[0];
  assert.equal(arr.estimatedMatched, 90);
  const any1 = db.plan('m', { eqAny: ['g3'] })[0];
  assert.equal(any1.estimatedMatched, 90);
  assert.equal(any1.matched, 90);
  // a duplicated OR value must not add its estimate twice
  const dup = db.plan('m', { eqAny: ['g3', 'g3'] })[0];
  assert.equal(dup.matched, 90);
  assert.equal(dup.estimatedMatched, 90);
  // the array form still works as before
  const both = db.plan('m', { eqAny: [['g3'], ['g5']] })[0];
  assert.equal(both.estimatedMatched, 180);
  assert.equal(both.matched, 180);
});

test('slice 35: anyOf is an OR of mixed columns on the same index — (a=v) OR (b=v)', () => {
  // comp.db idx_m_ab: a='g3' is 90 rows, b='k020' is 6 rows in group g0,
  // and the two sets are disjoint, so the union is 96.
  const db = openDatabase(load('comp.db'));
  db.analyze();
  const all = db.indexEntries('idx_m_ab');
  const brute = all.filter((e) => e[0] === 'g3' || e[1] === 'k020');
  assert.equal(brute.length, 96, 'fixture: the two branches are disjoint and sum to 96');
  const got = db.seek('idx_m_ab', { anyOf: [{ eq: ['g3'] }, { col2: { gte: 'k020', lte: 'k020' } }] });
  assert.equal(got.length, 96, 'rows deduped across the branches');
  assert.equal(got.pagesRead, db.seek('idx_m_ab', { eq: ['g3'] }).pagesRead
    + db.seek('idx_m_ab', { col2: { gte: 'k020', lte: 'k020' } }).pagesRead,
    'two descents, pages summed');
  const p = db.plan('m', { anyOf: [{ eq: ['g3'] }, { col2: { gte: 'k020', lte: 'k020' } }] })[0];
  assert.equal(p.name, 'idx_m_ab');
  assert.equal(p.estimatedMatched, 96);
  assert.equal(p.matched, 96);

  // overlapping branches: the rows are deduped (90) but the summed estimate
  // stays an upper bound (90 + 6 = 96) — recorded, not tuned.
  const ov = db.seek('idx_m_ab', { anyOf: [{ eq: ['g3'] }, { eq: ['g3', 'k023'] }] });
  assert.equal(ov.length, 90, 'a subset branch adds no rows');
  const po = db.plan('m', { anyOf: [{ eq: ['g3'] }, { eq: ['g3', 'k023'] }] })[0];
  assert.equal(po.matched, 90);
  assert.equal(po.estimatedMatched, 96, 'overlap is an upper bound, recorded');
});

test('slice 35: the third-column OR under a two-column eq prefix already works', () => {
  // comp3.db idx_t_abc: g2/k002 has 20 rows, 10 with c='v02' and 10 with
  // c='v22'; the slice-34 eq prefix extension already covers this shape, so
  // it is asserted here rather than re-implemented.
  const db = openDatabase(load('comp3.db'));
  db.analyze();
  const one = db.seek('idx_t_abc', { eq: ['g2', 'k002'] });
  assert.equal(one.length, 20);
  const want = one.filter((e) => e[2] === 'v02' || e[2] === 'v22');
  assert.equal(want.length, 20);
  const got = db.seek('idx_t_abc', { eq: ['g2', 'k002'], eqAny: ['v02', 'v22'] });
  assert.equal(got.length, 20, 'a=b prefix + OR on the third column');
  const p = db.plan('t', { eq: ['g2', 'k002'], eqAny: ['v02', 'v22'] })[0];
  assert.equal(p.estimatedMatched, 20);
  assert.equal(p.matched, 20);
  // a single value on the third column still works and is exact
  const single = db.plan('t', { eq: ['g2', 'k002'], eqAny: ['v02'] })[0];
  assert.equal(single.estimatedMatched, 10);
  assert.equal(single.matched, 10);
});

test('slice 36: eqAny on the second column under a leading RANGE — a range AND (b=v1 OR b=v2)', () => {
  // comp3.db idx_t_abc: g0..g3 spans 3 leading groups, each with k000 and
  // k012 present: 20 rows each -> 40. The eqAny branch used to treat the OR
  // value as a leading equality, so this returned 0 rows (probe: 8 of 64
  // cases wrong on comp3, 8 of 32 on comp4).
  const db = openDatabase(load('comp3.db'));
  db.analyze();
  const all = db.indexEntries('idx_t_abc');
  const brute = all.filter((e) => e[0] >= 'g0' && e[0] < 'g3' && (e[1] === 'k000' || e[1] === 'k012'));
  assert.equal(brute.length, 40, 'fixture: 40 rows match');
  const got = db.seek('idx_t_abc', { gte: 'g0', lt: 'g3', eqAny: ['k000', 'k012'] });
  assert.equal(got.length, 40, 'leading range + OR on the next column');
  assert.equal(got.pagesRead,
    db.seek('idx_t_abc', { gte: 'g0', lt: 'g3', col2: { gte: 'k000', lte: 'k000' } }).pagesRead
    + db.seek('idx_t_abc', { gte: 'g0', lt: 'g3', col2: { gte: 'k012', lte: 'k012' } }).pagesRead,
    'two descents, pages summed');
  // the estimate is the sum of the two per-value branches (recorded 42 vs 40
  // — the single-value col2 estimates were 24 and 18)
  const p = db.plan('t', { gte: 'g0', lt: 'g3', eqAny: ['k000', 'k012'] })[0];
  assert.equal(p.name, 'idx_t_abc');
  assert.equal(p.matched, 40);
  assert.equal(p.estimatedMatched, 42);
  // a range that excludes both values is a genuine 0, not a wrong answer
  const none = db.plan('t', { gte: 'g0', lt: 'g3', eqAny: ['k999', 'k998'] })[0];
  assert.equal(none.matched, 0);
  assert.equal(none.estimatedMatched, 0);
  // the nested-array form (leading-column values + scalar range on the next
  // column) is unchanged: eqAny [['g3']] with a range on b
  const cdb = openDatabase(load('comp.db'));
  cdb.analyze();
  const r = cdb.plan('m', { eqAny: [['g3']], gte: 'k020', lt: 'k030' })[0];
  assert.equal(r.estimatedMatched, 6);
  assert.equal(r.matched, 6);
});

test('slice 36: leading-range eqAny is exact on comp4 too, and the probe is clean', () => {
  // comp4.db (3600 rows, 1200 leading): the same shape, measured against
  // brute force for the values that exist in the fixture.
  const db = openDatabase(load('comp4.db'));
  db.analyze();
  const all = db.indexEntries('idx_t_abc');
  const a0 = [...new Set(all.map((e) => e[0]))].sort();
  const bVals = [...new Set(all.map((e) => e[1]))].sort().slice(0, 4);
  let checked = 0;
  for (const lo of a0.slice(0, 2)) for (const hi of a0.slice(2, 4)) {
    const vals = [bVals[0], bVals[2]];
    const brute = all.filter((e) => e[0] >= lo && e[0] < hi && vals.includes(e[1])).length;
    const got = db.seek('idx_t_abc', { gte: lo, lt: hi, eqAny: vals });
    const p = db.plan('t', { gte: lo, lt: hi, eqAny: vals })[0];
    assert.equal(got.length, brute, `seek ${lo}..${hi} ${vals.join(',')}`);
    assert.equal(p.matched, brute, `plan ${lo}..${hi} ${vals.join(',')}`);
    assert.ok(p.estimatedMatched > 0 || brute === 0);
    checked += 1;
  }
  assert.ok(checked >= 4);
});

test('slice 37: anyOf across DIFFERENT indexes — (name=v) OR (sku=v) unions the rowids', () => {
  // indexes.db: name='apple' is on idx_items_name, sku='B2' is on
  // idx_items_sku. Before, both branches were applied to every index (the
  // OR value read as that index's leading column), so plan() returned 1 row
  // where brute force says 2 (probe: 12 of 16 cases wrong, 16 rows vs 28).
  const db = openDatabase(load('indexes.db'));
  db.analyze();
  const rows = db.rows('items');
  const cons = { anyOf: [{ eq: ['apple'] }, { eq: ['B2'] }] };
  const brute = rows.filter((r) => r[1] === 'apple' || r[2] === 'B2');
  assert.equal(brute.length, 2, 'fixture: one name row and one sku row');
  const p = db.plan('items', cons);
  assert.equal(p.length, 1, 'one union candidate, not one per index');
  const c = p[0];
  assert.equal(c.kind, 'union');
  assert.equal(c.name, 'idx_items_name + idx_items_sku');
  assert.equal(c.matched, 2, 'union of the two descents');
  assert.equal(c.estimatedMatched, 2);
  assert.equal(c.branches.length, 2);
  assert.equal(c.branches[0].index, 'idx_items_name');
  assert.equal(c.branches[1].index, 'idx_items_sku');
  assert.equal(c.measuredPagesRead,
    db.seek('idx_items_name', { eq: ['apple'] }).pagesRead
    + db.seek('idx_items_sku', { eq: ['B2'] }).pagesRead, 'pages summed');
});

test('slice 37: cross-index anyOf probe is clean over every name × sku pair', () => {
  const db = openDatabase(load('indexes.db'));
  db.analyze();
  const rows = db.rows('items');
  const names = [...new Set(rows.map((r) => r[1]))];
  const skus = [...new Set(rows.map((r) => r[2]))];
  let cases = 0;
  for (const n of names) for (const s of skus) {
    const cons = { anyOf: [{ eq: [n] }, { eq: [s] }] };
    const brute = rows.filter((r) => r[1] === n || r[2] === s).length;
    const p = db.plan('items', cons);
    const best = Math.max(0, ...p.map((c) => c.matched));
    assert.equal(best, brute, `name=${n} OR sku=${s}`);
    cases += 1;
  }
  assert.equal(cases, 16, '4 names × 4 skus');
  // same-index OR keeps its slice-35 shape (one index, two descents)
  const same = db.plan('items', { anyOf: [{ eq: ['apple'] }, { eq: ['banana'] }] })[0];
  assert.equal(same.kind, 'index');
  assert.equal(same.matched, 2);
  assert.equal(same.estimatedMatched, 2);
  // a branch with no rows still contributes nothing, not a wrong union
  const one = db.plan('items', { anyOf: [{ eq: ['apple'] }, { eq: ['NOPE'] }] })[0];
  assert.equal(one.matched, 1);
});

test('slice 38: anyOf mixing a ROWID branch with an index branch is a union', () => {
  // Probe found `anyOf: [{eq: 1}, {eq: ['B2']}]` returned 1 row (the sku
  // branch) where brute force says 2: `eq: 1` is the rowid alias, and the
  // union gate only accepted kind 'index'. 1 of 19 edge cases wrong before.
  const db = openDatabase(load('indexes.db'));
  db.analyze();
  const rows = db.rows('items');
  const brute = rows.filter((r) => r[0] === 1 || r[2] === 'B2');
  assert.equal(brute.length, 2, 'fixture: rowid 1 is apple, sku B2 is banana');
  const p = db.plan('items', { anyOf: [{ eq: 1 }, { eq: ['B2'] }] });
  assert.equal(p.length, 1);
  assert.equal(p[0].kind, 'union');
  assert.equal(p[0].name, 'rowid + idx_items_sku');
  assert.equal(p[0].matched, 2, 'rowid branch plus index branch');
  assert.equal(p[0].estimatedMatched, 2);
  assert.equal(p[0].branches.length, 2);
  assert.equal(p[0].branches[0].index, 'rowid');
  assert.equal(p[0].branches[0].matched, 1);
  assert.equal(p[0].branches[1].matched, 1);
  // reversed branch order is the same union
  const rev = db.plan('items', { anyOf: [{ eq: ['B2'] }, { eq: 1 }] })[0];
  assert.equal(rev.name, 'idx_items_sku + rowid');
  assert.equal(rev.matched, 2);
  // an absent rowid adds no row (matched 0 for that branch, estimate 1)
  const absent = db.plan('items', { anyOf: [{ eq: 999 }, { eq: ['B2'] }] })[0];
  assert.equal(absent.kind, 'union');
  assert.equal(absent.matched, 1);
  assert.equal(absent.branches[0].matched, 0);
  assert.equal(absent.estimatedMatched, 2, 'the rowid branch assumes 1 row — recorded upper bound');
  // an overlap is deduped (rowid 1 IS the apple row)
  const ov = db.plan('items', { anyOf: [{ eq: 1 }, { eq: ['apple'] }] })[0];
  assert.equal(ov.kind, 'union');
  assert.equal(ov.matched, 1, 'same row from both branches, deduped');
  assert.equal(ov.estimatedMatched, 2, 'overlap estimate is an upper bound, recorded');
});

test('slice 38: range + eq OR across different indexes already worked (probe 106 cases)', () => {
  // (name in [lo,hi)) OR (sku = s) on different indexes: the union gate
  // accepts a range branch because its best plan is an index candidate.
  const db = openDatabase(load('indexes.db'));
  db.analyze();
  const rows = db.rows('items');
  const names = [...new Set(rows.map((r) => r[1]))];
  const skus = [...new Set(rows.map((r) => r[2]))];
  let cases = 0;
  for (const [lo, hi] of [['a', 'b'], ['a', 'c'], ['b', 'd'], ['a', 'z']]) {
    for (const s of skus) {
      const brute = rows.filter((r) => (r[1] >= lo && r[1] < hi) || r[2] === s);
      for (const cons of [
        { anyOf: [{ gte: lo, lt: hi }, { eq: [s] }] },
        { anyOf: [{ eq: [s] }, { gte: lo, lt: hi }] },
      ]) {
        const p = db.plan('items', cons);
        const best = Math.max(0, ...p.map((c) => c.matched));
        assert.equal(best, brute.length, `${JSON.stringify(cons)}`);
        cases += 1;
      }
    }
  }
  // range on the sku index + eq on the name index
  for (const [lo, hi] of [['A', 'C'], ['B', 'D']]) {
    for (const n of names) {
      const brute = rows.filter((r) => (r[2] >= lo && r[2] < hi) || r[1] === n);
      const p = db.plan('items', { anyOf: [{ gte: lo, lt: hi }, { eq: [n] }] });
      const best = Math.max(0, ...p.map((c) => c.matched));
      assert.equal(best, brute.length, `sku range [${lo},${hi}) OR name=${n}`);
      cases += 1;
    }
  }
  assert.ok(cases >= 32);
  // mixed dead-end OR: one branch empty, the other real — still the real row
  const dead = db.plan('items', { anyOf: [{ eq: ['NOPE'] }, { eq: ['B2'] }] })[0];
  assert.equal(dead.matched, 1);
  const both = db.plan('items', { anyOf: [{ eq: ['NOPE'] }, { eq: ['NOPE2'] }] });
  assert.equal(both.length === 0 || both.every((c) => c.matched === 0), true);
});

test('slice 39: anyOf with THREE branches on three access paths (rowid + name + sku)', () => {
  // indexes.db: rowid 1, name='apricot' (row 3), sku='D4' (row 4) are three
  // different rows. The union must dedupe per rowid across all three, not
  // just two. Probe: 80 cases with 3-4 branches, 0 wrong after the dead-end
  // fix (before it, 7 of 80 were wrong when a branch had no rows).
  const db = openDatabase(load('indexes.db'));
  db.analyze();
  const rows = db.rows('items');
  const cons = { anyOf: [{ eq: 1 }, { eq: ['apricot'] }, { eq: ['D4'] }] };
  const brute = rows.filter((r) => r[0] === 1 || r[1] === 'apricot' || r[2] === 'D4');
  assert.equal(brute.length, 3, 'fixture: three different rows');
  const p = db.plan('items', cons);
  assert.equal(p.length, 1);
  const c = p[0];
  assert.equal(c.kind, 'union');
  assert.equal(c.name, 'rowid + idx_items_name + idx_items_sku');
  assert.equal(c.matched, 3);
  assert.equal(c.estimatedMatched, 3);
  assert.equal(c.branches.length, 3);
  assert.deepEqual(c.branches.map((b) => b.index), ['rowid', 'idx_items_name', 'idx_items_sku']);
  assert.deepEqual(c.branches.map((b) => b.matched), [1, 1, 1]);

  // dedupe across three: all three branches point at the SAME row
  // row 1 = apple / A1, so rowid 1, name apple and sku A1 are one row.
  const same = db.plan('items', { anyOf: [{ eq: 1 }, { eq: ['apple'] }, { eq: ['A1'] }] });
  assert.equal(same[0].kind, 'union');
  assert.equal(same[0].matched, 1, 'one row, three branches');
  assert.equal(same[0].estimatedMatched, 3, 'summed branch estimates — recorded upper bound');

  // 3-branch probe over every combination: rows always equal brute force
  const names = ['apple', 'banana', 'apricot', 'cherry'];
  const skus = ['A1', 'B2', 'C3', 'D4'];
  let cases = 0;
  for (const rid of [1, 2, 3, 4]) for (const n of names) for (const s of skus) {
    const cons3 = { anyOf: [{ eq: rid }, { eq: [n] }, { eq: [s] }] };
    const want = rows.filter((r) => r[0] === rid || r[1] === n || r[2] === s).length;
    const got = db.plan('items', cons3);
    assert.equal(Math.max(0, ...got.map((x) => x.matched)), want, JSON.stringify(cons3));
    cases += 1;
  }
  assert.equal(cases, 64);
});

test('slice 39: a dead branch does NOT cancel the union (probe 36 of 100 were wrong)', () => {
  // indexes.db: {anyOf:[{eq:['NOPE']},{eq:['B2']}]} returned 1 row while
  // brute force says 2 when the dead branch was one of three; the gate
  // required every branch's best plan to be live. A dead branch is still a
  // branch — it contributes 0 rows.
  const db = openDatabase(load('indexes.db'));
  db.analyze();
  const rows = db.rows('items');
  const names = ['apple', 'banana', 'apricot', 'cherry'];
  const skus = ['A1', 'B2', 'C3', 'D4'];
  let cases = 0;
  for (const n of names) for (const s of skus) {
    for (const cons of [
      { anyOf: [{ eq: ['NOPE'] }, { eq: [n] }, { eq: [s] }] },
      { anyOf: [{ eq: [n] }, { eq: ['NOPE'] }, { eq: [s] }] },
      { anyOf: [{ eq: [n] }, { eq: [s] }, { eq: ['NOPE'] }] },
    ]) {
      const want = rows.filter((r) => r[1] === n || r[2] === s).length;
      const got = db.plan('items', cons);
      assert.equal(Math.max(0, ...got.map((x) => x.matched)), want, JSON.stringify(cons));
      cases += 1;
    }
  }
  assert.equal(cases, 48, '4 names × 4 skus × 3 dead positions');
  // 2-branch dead + alive (same index) still 1 row
  const two = db.plan('items', { anyOf: [{ eq: ['NOPE'] }, { eq: ['B2'] }] })[0];
  assert.equal(two.matched, 1);
  // both branches dead: no union row, matched 0
  const both = db.plan('items', { anyOf: [{ eq: ['NOPE'] }, { eq: ['NOPE2'] }] });
  assert.equal(both.every((c) => c.matched === 0), true);
});

test('slice 39: WITHOUT ROWID anyOf across two indexes — union dedupes by PK, not full entry', () => {
  // wr2.db: w(k TEXT PRIMARY KEY, a, b, c) WITHOUT ROWID, idx_w_a on a and
  // idx_w_b on b. A WITHOUT ROWID index entry is [index cols..., PK cols...],
  // so the same row looks different on the two indexes; the dedupe key is the
  // trailing PK. Probe: 16 of 58 cases double-counted an overlap before
  // (a='apple' OR b='x1' returned 2 where brute force says 1).
  const db = openDatabase(load('wr2.db'));
  db.analyze();
  const rows = db.rows('w');
  const cons = { anyOf: [{ eq: ['apple'] }, { eq: ['x1'] }] };
  const brute = rows.filter((r) => r[1] === 'apple' || r[2] === 'x1');
  assert.equal(brute.length, 1, 'fixture: apple and x1 are the same row (k1)');
  const p = db.plan('w', cons);
  assert.equal(p.length, 1);
  assert.equal(p[0].kind, 'union');
  assert.equal(p[0].name, 'idx_w_a + idx_w_b');
  assert.equal(p[0].matched, 1, 'overlap deduped by the PK tail');
  assert.equal(p[0].estimatedMatched, 2, 'summed branch estimates (1+1) — recorded upper bound');
  assert.equal(p[0].branches.length, 2);
  // disjoint rows: apple (k1) OR x2 (k2) = 2 rows
  const dis = db.plan('w', { anyOf: [{ eq: ['apple'] }, { eq: ['x2'] }] })[0];
  assert.equal(dis.matched, 2);
  assert.equal(dis.name, 'idx_w_a + idx_w_b');
  // every a × b pair against brute force (including a dead 'NOPE' value)
  const A = [...new Set(rows.map((r) => r[1]))];
  const B = [...new Set(rows.map((r) => r[2]))];
  let cases = 0;
  for (const a of [...A, 'NOPE']) for (const b of [...B, 'NOPE']) {
    const want = rows.filter((r) => r[1] === a || r[2] === b).length;
    for (const c of [{ anyOf: [{ eq: [a] }, { eq: [b] }] }, { anyOf: [{ eq: [b] }, { eq: [a] }] }]) {
      const got = db.plan('w', c);
      assert.equal(Math.max(0, ...got.map((x) => x.matched)), want, JSON.stringify(c));
      cases += 1;
    }
  }
  assert.equal(cases, 50, '5 × 5 × 2 orders');
  // range on a (values apple..cherry, all < 'x') + eq on b — disjoint domains
  let rcases = 0;
  for (const [lo, hi] of [['ap', 'c'], ['b', 'c'], ['a', 'b'], ['ch', 'd']]) for (const b0 of ['x1', 'x2', 'x9']) {
    const want = rows.filter((r) => (r[1] >= lo && r[1] < hi) || r[2] === b0).length;
    const got = db.plan('w', { anyOf: [{ gte: lo, lt: hi }, { eq: [b0] }] });
    assert.equal(Math.max(0, ...got.map((x) => x.matched)), want, `a in [${lo},${hi}) OR b=${b0}`);
    rcases += 1;
  }
  assert.equal(rcases, 12);
});

test('slice 40: WITHOUT ROWID dead-end and cross-index union branches return right rows (probe 90 cases, 0 wrong)', () => {
  // The recorded gap was "a WITHOUT ROWID branch that only survives as a
  // dead-end, or picks a different index than another branch, falls back to
  // the single-index candidate". Probe on wr2.db: 90 cases across (a) a dead
  // branch + one live branch on idx_w_b only, (b) a 3-branch case with one
  // dead + two live on different indexes (all three dead positions), and
  // (c) reversed branch order. Rows were right in every case before any code
  // changed — so no fix, only assertions.
  const db = openDatabase(load('wr2.db'));
  db.analyze();
  const rows = db.rows('w');
  const A = [...new Set(rows.map((r) => r[1]))];
  const B = [...new Set(rows.map((r) => r[2]))];
  const brute = (cons) => rows.filter((r) => cons.anyOf.some((b) => {
    if (b.eq !== undefined) return r[1] === b.eq[0] || r[2] === b.eq[0];
    return r[1] >= b.gte && r[1] < (b.lt ?? '\uffff');
  })).length;
  const best = (cons) => {
    const p = db.plan('w', cons);
    return p.length ? Math.max(0, ...p.map((c) => c.matched)) : 0;
  };
  let cases = 0;
  // (a) dead branch + one live branch on idx_w_b only, both orders
  for (const b of [...B, 'x9']) for (const order of [0, 1]) {
    const cons = order === 0 ? { anyOf: [{ eq: ['NOPE'] }, { eq: [b] }] } : { anyOf: [{ eq: [b] }, { eq: ['NOPE'] }] };
    assert.equal(best(cons), brute(cons), JSON.stringify(cons));
    cases += 1;
  }
  // (b) one dead + two live on different indexes, all three dead positions
  for (const a of A) for (const b of B) for (const pos of [0, 1, 2]) {
    const br = [{ eq: [a] }, { eq: [b] }]; br.splice(pos, 0, { eq: ['NOPE'] });
    assert.equal(best({ anyOf: br }), brute({ anyOf: br }), JSON.stringify(br));
    cases += 1;
  }
  // (c) reversed branch order of two live branches on different indexes
  for (const a of A) for (const b of B) {
    for (const cons of [{ anyOf: [{ eq: [b] }, { eq: [a] }] }, { anyOf: [{ eq: [a] }, { eq: [b] }] }]) {
      assert.equal(best(cons), brute(cons), JSON.stringify(cons));
      cases += 1;
    }
  }
  assert.equal(cases, 90);
  // the specific case named in the pulse: dead + x1, live branch only on idx_w_b
  const p = db.plan('w', { anyOf: [{ eq: ['NOPE'] }, { eq: ['x1'] }] });
  assert.equal(p[0].kind, 'union');
  assert.equal(p[0].name, 'idx_w_a + idx_w_b');
  assert.equal(p[0].matched, 1);
  assert.equal(p[0].estimatedMatched, 1, 'dead branch estimate 0 + live branch 1');
  assert.deepEqual(p[0].branches.map((b) => [b.index, b.matched]), [['idx_w_a', 0], ['idx_w_b', 1]]);
  // reversed
  const rev = db.plan('w', { anyOf: [{ eq: ['x1'] }, { eq: ['NOPE'] }] })[0];
  assert.equal(rev.name, 'idx_w_b + idx_w_a');
  assert.equal(rev.matched, 1);
});

test('slice 40: positional eq branches that hit no index still return right rows (88 cases, 0 wrong)', () => {
  // `eq` is POSITIONAL: the value is matched against the leading column of
  // each index (a or b here), never against the non-indexed column c. A
  // probe that assumed "any column" reported 52 "wrong" of 64; with the
  // positional brute force the union is right in all 88 cases, including
  // values that exist only in column c (they match nothing and must not
  // cancel the other branch).
  const db = openDatabase(load('wr2.db'));
  db.analyze();
  const rows = db.rows('w');
  const brute = (cons) => rows.filter((r) => cons.anyOf.some((b) => r[1] === b.eq[0] || r[2] === b.eq[0])).length;
  const best = (cons) => {
    const p = db.plan('w', cons);
    return p.length ? Math.max(0, ...p.map((c) => c.matched)) : 0;
  };
  let cases = 0;
  for (const v of ['c1', 'c2', 'c3', 'c4', 'x1', 'x2', 'x3', 'x4', 'apple', 'banana', 'NOPE']) {
    for (const v2 of ['x1', 'x2', 'apple', 'NOPE']) for (const pos of [0, 1]) {
      const cons = pos === 0 ? { anyOf: [{ eq: [v] }, { eq: [v2] }] } : { anyOf: [{ eq: [v2] }, { eq: [v] }] };
      assert.equal(best(cons), brute(cons), JSON.stringify(cons));
      cases += 1;
    }
  }
  assert.equal(cases, 88);
  // a non-indexed-only value alone matches nothing, and dead candidates are surfaced
  assert.equal(db.plan('w', { eq: ['c1'] }).every((c) => c.matched === 0 && c.deadEnd), true);
});

test('slice 40: union measuredPagesRead is the SUM of branch descents, not distinct pages (observation, not a fix)', () => {
  // Instrumented probe (a temporary page() hook, removed after measuring):
  //   wr2 overlap apple OR x1        summed 2, distinct pages 2 (roots 3, 4)
  //   wr2 dead + apple + x1          summed 3, distinct 2 (idx_w_a read twice)
  //   indexes rowid=1 OR name=apple  summed 2, distinct 2 (roots 2, 3)
  //   indexes rowid=1 OR apple OR B2  summed 3, distinct 3 (roots 2, 3, 4)
  // So the union page count is exact for one-branch-per-index, and
  // over-counts a repeated index (the same B-tree descended twice). It is
  // recorded here as an observation; `distinct` is not exposed by the API.
  const db = openDatabase(load('wr2.db'));
  db.analyze();
  const overlap = db.plan('w', { anyOf: [{ eq: ['apple'] }, { eq: ['x1'] }] })[0];
  assert.equal(overlap.kind, 'union');
  assert.equal(overlap.matched, 1, 'overlap deduped by PK');
  assert.equal(overlap.estimatedMatched, 2, 'summed branch estimates — recorded upper bound');
  assert.equal(overlap.measuredPagesRead, 2, 'one page per index descent; distinct = 2');
  const repeated = db.plan('w', { anyOf: [{ eq: ['NOPE'] }, { eq: ['apple'] }, { eq: ['x1'] }] })[0];
  assert.equal(repeated.name, 'idx_w_a + idx_w_a + idx_w_b');
  assert.equal(repeated.matched, 1);
  assert.equal(repeated.measuredPagesRead, 3, 'sum of 3 descents while only 2 distinct pages were touched');
  const dbi = openDatabase(load('indexes.db'));
  dbi.analyze();
  const rowidOverlap = dbi.plan('items', { anyOf: [{ eq: 1 }, { eq: ['apple'] }] })[0];
  assert.equal(rowidOverlap.matched, 1);
  assert.equal(rowidOverlap.measuredPagesRead, 2, 'table page + index page; distinct = 2');
  const three = dbi.plan('items', { anyOf: [{ eq: 1 }, { eq: ['apple'] }, { eq: ['B2'] }] })[0];
  assert.equal(three.matched, 2);
  assert.equal(three.measuredPagesRead, 3, 'three distinct roots; distinct = 3');
});

test('slice 41: dead-end-only anyOf returns no rows (probe 8 shapes × 4 tables, 0 wrong)', () => {
  // The recorded fallback: a dead-end-ONLY anyOf (no live branch) returns the
  // dead-end candidates (matched 0) rather than an empty union. Probe: 8
  // shapes × 4 tables — eq/eq, eq/eq reversed, 3 eqs, duplicate eq, rowid
  // value, rowid reversed, eq+range, range+eq — every branch dead by
  // construction, brute force 0, plan matched 0 everywhere. No code changed.
  const shapes = [
    { anyOf: [{ eq: ['NOPE'] }, { gte: 'zzz', lt: 'zzzz' }] },
    { anyOf: [{ gte: 'zzz', lt: 'zzzz' }, { eq: ['NOPE'] }] },
    { anyOf: [{ eq: ['NOPE'] }, { eq: ['NOPE2'] }, { eq: ['NOPE3'] }] },
    { anyOf: [{ eq: ['NOPE'] }, { eq: ['NOPE'] }] },
    { anyOf: [{ eq: 999999 }, { eq: ['NOPE'] }] },
    { anyOf: [{ eq: ['NOPE'] }, { eq: 999999 }] },
    { anyOf: [{ eq: ['NOPE'] }, { gte: 'zzz' }] },
    { anyOf: [{ eq: ['NOPE'] }, { lt: '!!!' }] },
  ];
  let cases = 0; let rowidOnlyCases = 0;
  for (const [file, table] of [['wr2.db', 'w'], ['indexes.db', 'items'], ['comp.db', 'm'], ['comp3.db', 't']]) {
    const db = openDatabase(load(file));
    db.analyze();
    for (const cons of shapes) {
      const p = db.plan(table, cons);
      const best = p.length ? Math.max(0, ...p.map((c) => c.matched)) : 0;
      assert.equal(best, 0, `${file} ${JSON.stringify(cons)}`);
      // the candidates surfaced are dead ends, not a union with rows.
      // Observation: on rowid tables the shape {eq: 999999, eq: 'NOPE'}
      // DOES form a union of `rowid + idx_...` with matched 0 and est 1
      // (the rowid branch always estimates 1 — the recorded upper bound).
      // Rows are still 0; the estimate is loose, not wrong.
      assert.equal(p.every((c) => c.matched === 0), true);
      const rowidUnion = p.some((c) => c.kind === 'union');
      if (rowidUnion) {
        assert.equal(p[0].matched, 0);
        assert.equal(p[0].estimatedMatched, 1, 'rowid branch always estimates 1');
        assert.equal(p[0].name.includes('rowid'), true);
        rowidOnlyCases += 1;
      } else {
        assert.equal(p.every((c) => c.estimatedMatched === 0), true);
      }
      cases += 1;
    }
  }
  assert.equal(cases, 32);
  assert.equal(rowidOnlyCases, 6, '3 rowid tables × the two {eq: 999999} orders');
  // the named shape: both branches dead on wr2 → no union, dead-end candidates
  const db = openDatabase(load('wr2.db'));
  db.analyze();
  const p = db.plan('w', { anyOf: [{ eq: ['NOPE'] }, { eq: ['x1'] }] });
  assert.equal(p[0].kind, 'union'); // x1 is live, so this one IS a union
  assert.equal(p[0].matched, 1);
  const d = db.plan('w', { anyOf: [{ eq: ['NOPE'] }, { eq: ['NOPE2'] }] });
  assert.equal(d.some((c) => c.kind === 'union'), false);
  assert.equal(d.every((c) => c.deadEnd === true && c.matched === 0), true);
});

test('slice 41: a dead branch matching only a non-indexed column is still dead (probe 64 cases, 0 wrong)', () => {
  // wr2 column c and indexes.db column price are not indexed. A value that
  // exists only there matches nothing under positional eq semantics; a probe
  // treating eq as "any column" reported 8 of 40 wrong per table — artifact.
  // With the positional brute force: 32 cases per table, 0 wrong, in both
  // orders, and the value alone returns matched 0.
  let cases = 0;
  for (const [file, table, nonIdxCol] of [['wr2.db', 'w', 'c'], ['indexes.db', 'items', 'price']]) {
    const db = openDatabase(load(file));
    db.analyze();
    const rows = db.rows(table);
    const cols = db.tables.find((t) => t.name === table).columns;
    const ix = db.indexes().filter((i) => i.table === table && !i.partial)[0];
    const leadCol = cols.indexOf(ix.columns[0]);
    const leadVals = [...new Set(rows.map((r) => r[leadCol]))].slice(0, 4);
    const nonIdxVals = [...new Set(rows.map((r) => r[cols.indexOf(nonIdxCol)]))].slice(0, 4);
    for (const nv of nonIdxVals) {
      // alone: matches nothing
      const solo = db.plan(table, { eq: [nv] });
      assert.equal(solo.length ? Math.max(0, ...solo.map((c) => c.matched)) : 0, 0, `${file} eq:${nv}`);
      for (const lv of leadVals) for (const order of [0, 1]) {
        const cons = order === 0 ? { anyOf: [{ eq: [nv] }, { eq: [lv] }] } : { anyOf: [{ eq: [lv] }, { eq: [nv] }] };
        const want = rows.filter((r) => r[leadCol] === lv).length;
        const p = db.plan(table, cons);
        const got = p.length ? Math.max(0, ...p.map((c) => c.matched)) : 0;
        assert.equal(got, want, `${file} ${JSON.stringify(cons)}`);
        cases += 1;
      }
    }
  }
  assert.equal(cases, 64, '2 tables × 4 non-indexed × 4 leading × 2 orders');
});

test('slice 41: a same-index anyOf stays out of the union gate by construction — and rows/estimates are right', () => {
  // `new Set(picks.map(p => p.ix)).size > 1` is the gate: two branches on
  // the same index keep the single-index shape (slice 35). Probe: two
  // leading-column values on one index, both orders, 4 values × 4 × 2 per
  // table — rows equal brute force, estimate equals the matched count
  // (each branch is an exact equality, so the sum is exact), and no
  // candidate is kind 'union'. 5 tables × 32 = 160 cases, 0 wrong.
  let cases = 0;
  for (const [file, table] of [['wr2.db', 'w'], ['indexes.db', 'items'], ['comp.db', 'm'], ['comp3.db', 't'], ['comp5.db', 't']]) {
    const db = openDatabase(load(file));
    db.analyze();
    const rows = db.rows(table);
    const cols = db.tables.find((t) => t.name === table).columns;
    const ix = db.indexes().filter((i) => i.table === table && !i.partial)[0];
    const leadCol = cols.indexOf(ix.columns[0]);
    const leadVals = [...new Set(rows.map((r) => r[leadCol]))];
    const pick = leadVals.filter((_, i) => i % Math.max(1, Math.floor(leadVals.length / 4)) === 0).slice(0, 4);
    for (const v of pick) for (const v2 of pick) for (const order of [0, 1]) {
      const cons = order === 0 ? { anyOf: [{ eq: [v] }, { eq: [v2] }] } : { anyOf: [{ eq: [v2] }, { eq: [v] }] };
      const want = rows.filter((r) => r[leadCol] === v || r[leadCol] === v2).length;
      const p = db.plan(table, cons);
      const got = p.length ? Math.max(0, ...p.map((c) => c.matched)) : 0;
      assert.equal(got, want, `${file} ${JSON.stringify(cons)}`);
      assert.equal(p.some((c) => c.kind === 'union'), false, 'same-index anyOf is not a union');
      assert.equal(p[0].kind, 'index');
      // estimate equals matched for two DISTINCT values; the duplicate case
      // (v === v2) sums the branch twice (comp.db: eq:['g3'] OR eq:['g3']
      // → matched 90, est 180) — the recorded overlap upper bound, not tuned.
      if (v === v2) assert.equal(p[0].estimatedMatched, 2 * want, 'duplicate branch sums twice');
      else assert.equal(p[0].estimatedMatched, want, 'exact equality sum on one index');
      cases += 1;
    }
  }
  assert.equal(cases, 160);
});

test('slice 42: sqlite_stat1 is the equality estimate source on comp.db and the ten recorded cases do not move', () => {
  // The persisted ANALYZE row for comp.db is verbatim `m|idx_m_ab|900 90 6`:
  // 900 rows, 90 rows per distinct a, 6 rows per distinct (a,b). The planner
  // already reads it (db.readSqliteStat1()) and prefers it for pure eq
  // arrays; without it the same query is 90 from the sample. Probe over the
  // ten recorded cases: stat1 moves ZERO of the eleven estimates (the only
  // difference is estimateSource stats -> sqlite_stat1 on eq:['g3']).
  const db = openDatabase(load('comp.db'));
  const s1 = db.readSqliteStat1();
  assert.equal(s1.get('idx_m_ab').stat, '900 90 6');
  assert.deepEqual(s1.get('idx_m_ab').prefixAvgs, [90, 6]);
  const one = db.plan('m', { eq: ['g3'] })[0];
  assert.equal(one.estimateSource, 'sqlite_stat1');
  assert.equal(one.estimatedMatched, 90);
  assert.equal(one.matched, 90);
  const cases = [
    ['comp3.db', 't', { eq: ['g2'], gte: 'k010', lt: 'k030', col3: { gte: 'v05', lt: 'v20' } }, 21, 20],
    ['comp.db', 'm', { eq: ['g3'] }, 90, 90],
    ['comp.db', 'm', { eq: ['g3'], gte: 'k020', lt: 'k030' }, 6, 6],
    ['comp.db', 'm', { eq: ['g3'], gte: 'k140', lt: 'k150' }, 6, 6],
    ['comp.db', 'm', { eq: ['g3'], gte: 'k000', lt: 'k010' }, 8, 6],
    ['comp.db', 'm', { gte: 'g3', lt: 'g5', col2: { gte: 'k020', lt: 'k030' } }, 12, 12],
    ['comp.db', 'm', { gte: 'g3', lt: 'g5' }, 183, 180],
    ['rare.db', 'r', { eq: ['rare'], gte: 'k000', lt: 'k100' }, 2, 3],
    ['comp4.db', 't', { eq: ['g0900'], gte: 'k000', col3: { gte: 'v01', lt: 'v02' } }, 1, 1],
    ['comp5.db', 't', { eq: ['g010'], gte: 'k150', col3: { gte: 'v245' } }, 1, 5],
    ['comp6.db', 't', { eq: ['g599'], gte: 'k07', col3: { gte: 'v10' } }, 0, 0],
  ];
  for (const [f, t, c, est, rows] of cases) {
    const a = openDatabase(load(f)); a.analyze();
    const b = openDatabase(load(f)); b.readSqliteStat1(); b.analyze();
    const pa = a.plan(t, c)[0]; const pb = b.plan(t, c)[0];
    assert.equal(pa.matched, rows, `${f} rows`);
    assert.equal(pb.matched, rows, `${f} rows with stat1`);
    assert.equal(pa.estimatedMatched, est, `${f} analyze-only estimate`);
    assert.equal(pb.estimatedMatched, est, `${f} stat1 estimate`);
    assert.equal(pa.name, pb.name, `${f} index unchanged`);
  }
  // stat1 present in the file but NOT loaded: plan() still falls back to the
  // key-rank guess — an honest gap, not a fix (probe: eq:['g3'] est 225 vs 90)
  const plain = openDatabase(load('comp.db'));
  const p = plain.plan('m', { eq: ['g3'] })[0];
  assert.equal(p.estimateSource, 'key-rank');
  assert.equal(p.estimatedMatched, 225);
});

test('slice 42: stale ANALYZE — a stat1 row that predates 39k inserted rows', () => {
  // staleflip.db: 1000 rows analyzed (`s|idx_s_stale|1000 10`), then
  // idx_s_fresh created and 39,000 rows with a='a5' inserted, no re-ANALYZE.
  // Truth: 39,010 rows have a='a5'. The stale stat1 row says 10 rows/key.
  const db = openDatabase(load('staleflip.db'));
  const s1 = db.readSqliteStat1();
  assert.equal(s1.get('idx_s_stale').stat, '1000 10');
  assert.equal(s1.has('idx_s_fresh'), false); // created after ANALYZE
  db.analyze();
  const p = db.plan('s', { eq: ['a5'] });
  // slice 42 recorded the stale row being trusted (est 10, idx_s_stale
  // chosen); slice 43 flags it (stat1.stale) and falls back to the sample:
  // est 400, idx_s_fresh chosen, matching sqlite3 EQP.
  assert.equal(p[0].matched, 39010);
  assert.equal(p[0].name, 'idx_s_fresh');
  assert.equal(p[0].estimateSource, 'stats');
  assert.equal(p[0].estimatedMatched, 400);
  const st = p.find((c) => c.name === 'idx_s_stale');
  assert.equal(st.stat1.stale, true);
  assert.equal(st.stat1.rows, 1000);
  assert.equal(st.stat1.sampleEntries, 40000);
  assert.equal(st.estimateSource, 'stats');
  // without stat1 (analyze only) both indexes estimate 400 and the fresh one
  // is chosen by the name tie-break — the stale row is what flips it.
  const fresh = openDatabase(load('staleflip.db'));
  fresh.analyze();
  const q = fresh.plan('s', { eq: ['a5'] });
  assert.equal(q[0].name, 'idx_s_fresh');
  assert.equal(q[0].estimatedMatched, 400);
  assert.equal(q[0].matched, 39010);
  // and the sqlite3 plan on the same file agrees with the fresh index
  const out = execFileSync('sqlite3', [path.join(here, 'fixtures/staleflip.db'), "explain query plan select * from s where a='a5'"], { encoding: 'utf8' });
  if (/USING (?:COVERING )?INDEX (\S+)/.test(out)) {
    assert.match(out, /idx_s_fresh/);
  }
});

test('slice 42: a table with no sqlite_stat1 keeps the analyze() sample as its estimate source', () => {
  // The stat1 half of the recorded gap is already closed (read for equality
  // and prefix averages); the fixture set splits cleanly: comp.db, comp3.db,
  // rare.db and stat1.db have sqlite_stat1, the other five do not.
  for (const [f, has] of [['comp.db', true], ['comp3.db', true], ['rare.db', true], ['stat1.db', true], ['comp4.db', false], ['comp5.db', false], ['comp6.db', false], ['indexes.db', false], ['wr2.db', false]]) {
    const db = openDatabase(load(f));
    const s1 = db.readSqliteStat1();
    assert.equal(s1 !== null, has, `${f} sqlite_stat1 presence`);
  }
  const db = openDatabase(load('comp4.db'));
  db.analyze();
  const p = db.plan('t', { eq: ['g0900'], gte: 'k000', col3: { gte: 'v01', lt: 'v02' } })[0];
  assert.equal(p.estimateSource, 'stats');
  assert.equal(p.estimatedMatched, 1);
  assert.equal(p.matched, 1);
});

test('slice 43: a stale sqlite_stat1 row is flagged on the candidate and no longer trusted for the estimate', () => {
  // staleflip.db: stat1 row `s|idx_s_stale|1000 10` predates 39,000 inserted
  // rows (truth 39,010 a='a5', total 40,000). The candidate must carry the
  // disagreement for the caller (stat1 says 1000 rows / 10 per key, the
  // analyze() sample sees 40,000 rows / 400 per key) and fall back to the
  // sample estimate instead of the stale row.
  const db = openDatabase(load('staleflip.db'));
  db.readSqliteStat1();
  db.analyze();
  const p = db.plan('s', { eq: ['a5'] });
  const stale = p.find((c) => c.name === 'idx_s_stale');
  assert.equal(stale.matched, 39010);
  assert.ok(stale.stat1, 'stat1 info present on the candidate');
  assert.equal(stale.stat1.rows, 1000);
  assert.equal(stale.stat1.avgPerKey, 10);
  assert.equal(stale.stat1.sampleEntries, 40000);
  assert.equal(stale.stat1.sampleAvgPerKey, 400);
  assert.equal(stale.stat1.stale, true);
  // estimate now comes from the sample, not the stale stat1 row
  assert.equal(stale.estimateSource, 'stats');
  assert.equal(stale.estimatedMatched, 400);
  // the fresh index has no stat1 row, so no stat1 info and the sample estimate
  const fresh = p.find((c) => c.name === 'idx_s_fresh');
  assert.equal(fresh.stat1, undefined);
  assert.equal(fresh.estimatedMatched, 400);
  // the fresh index is now the chosen one (sqlite3 EQP agrees)
  assert.equal(p[0].name, 'idx_s_fresh');
  assert.equal(p[0].matched, 39010);
  // a fresh stat1 row is not flagged and is still the estimate source
  const c = openDatabase(load('comp.db'));
  c.readSqliteStat1();
  c.analyze();
  const q = c.plan('m', { eq: ['g3'] })[0];
  assert.equal(q.stat1.stale, false);
  assert.equal(q.stat1.rows, 900);
  assert.equal(q.stat1.sampleEntries, 900);
  assert.equal(q.estimateSource, 'sqlite_stat1');
  assert.equal(q.estimatedMatched, 90);
});
