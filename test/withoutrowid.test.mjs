// Slice 3: WITHOUT ROWID tables live in an index B-tree (0x0a leaf / 0x02 interior).
// Fixtures from sqlite3 3.54.0; golden JSON lets CI run without the CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDatabase, walkIndex, indexRecordOrder, SqliteFormatError } from '../src/sqlite.mjs';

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

test('WITHOUT ROWID: single TEXT PRIMARY KEY, rows in key order match sqlite3', () => {
  const db = openDatabase(load('withoutrowid.db'));
  const kv = db.rows('kv');
  assert.equal(kv.length, 404);
  const gold = live('withoutrowid.db', 'SELECT k,v,note FROM kv ORDER BY k') ?? golden('withoutrowid.golden.json');
  assert.equal(kv.length, gold.length);
  for (let i = 0; i < gold.length; i += 1) {
    assert.deepEqual(kv[i], [gold[i].k, gold[i].v, gold[i].note]);
  }
});

test('WITHOUT ROWID: composite PRIMARY KEY(a,b) reorders the record to declared column order', () => {
  const db = openDatabase(load('withoutrowid.db'));
  const rows = db.rows('comp');
  assert.deepEqual(rows, [['x', 1, 'one'], ['x', 2, 'two'], ['y', 1, 'y-one']]);
  const gold = live('withoutrowid.db', 'SELECT a,b,c FROM comp ORDER BY a,b') ?? golden('comp.golden.json');
  assert.deepEqual(rows, gold.map((r) => [r.a, r.b, r.c]));
});

test('WITHOUT ROWID: records() returns objects and matches sqlite3 -json keys', () => {
  const db = openDatabase(load('withoutrowid.db'));
  const rows = db.records('comp');
  const gold = live('withoutrowid.db', 'SELECT a,b,c FROM comp ORDER BY a,b') ?? golden('comp.golden.json');
  assert.deepEqual(Object.keys(rows[0]), ['a', 'b', 'c']);
  assert.deepEqual(rows, gold);
  const kv = db.records('kv');
  assert.equal(kv.length, 404);
  assert.deepEqual(kv[0], { k: 'alpha', v: 1, note: 'first' });
});

test('WITHOUT ROWID: interior index pages (0x02) are walked in key order', () => {
  const db = openDatabase(load('withoutrowid.db'));
  const bytes = load('withoutrowid.db');
  const kv = db.tables.find((t) => t.name === 'kv');
  const recs = walkIndex(bytes, db.header, kv.rootPage);
  assert.equal(recs.length, 404); // 2 interior keys + 402 leaves; no duplicates or gaps
  // the table really does use interior index pages
  const types = new Set();
  for (let p = 1; p <= db.header.pageCount; p += 1) types.add(bytes[(p - 1) * db.header.pageSize]);
  assert.ok(types.has(0x02), 'fixture must contain a 0x02 interior index page');
  assert.ok(types.has(0x0a), 'fixture must contain a 0x0a leaf index page');
  // strictly increasing keys across the whole walk
  const keys = recs.map((r) => r[0]);
  assert.deepEqual(keys, keys.slice().sort());
});

test('WITHOUT ROWID: a 6000-char value crosses overflow pages (index local-payload rule)', () => {
  const db = openDatabase(load('withoutrowid.db'));
  const kv = db.rows('kv');
  const long = kv.find((r) => r[0] === 'long');
  assert.equal(long[2].length, 6000);
  assert.equal(long[2], 'z'.repeat(6000));
});

test('rowids() throws for a WITHOUT ROWID table; rows() keeps working', () => {
  const db = openDatabase(load('withoutrowid.db'));
  assert.throws(() => db.rowids('kv'), SqliteFormatError);
  assert.equal(db.rows('kv').length, 404);
});

test('indexRecordOrder: PK columns first, then the rest in declared order', () => {
  assert.deepEqual(indexRecordOrder(['a', 'b', 'c'], ['b']), [1, 0, 2]);
  assert.deepEqual(indexRecordOrder(['a', 'b', 'c'], ['c', 'a']), [2, 0, 1]);
  assert.deepEqual(indexRecordOrder(['a', 'b', 'c'], ['a', 'b', 'c']), [0, 1, 2]);
  assert.throws(() => indexRecordOrder(['a'], ['zz']), SqliteFormatError);
});

test('existing rowid tables still use the table B-tree path (no regression)', () => {
  const db = openDatabase(load('basic.db'));
  assert.equal(db.rows('items').length, 3);
  assert.deepEqual(db.records('items')[0].id, 1);
  assert.equal(db.rows('big').length, 2000);
  // and the old WITHOUT ROWID fixture with no rows still reads as empty
  assert.deepEqual(db.rows('other'), []);
});
