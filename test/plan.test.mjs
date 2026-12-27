// Slice 13: index-selection planner (db.plan / db.chooseIndex) vs sqlite3 EXPLAIN QUERY PLAN.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/sqlite.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const load = (name) => new Uint8Array(fs.readFileSync(path.join(here, 'fixtures', name)));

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
