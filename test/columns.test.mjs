// Slice 2: column names from CREATE TABLE SQL, compared with sqlite3 -json keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/sqlite.mjs';
import { parseCreateTable, tokenize, SqlParseError } from '../src/sql-parse.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const load = (name) => new Uint8Array(fs.readFileSync(path.join(here, 'fixtures', name)));
const golden = (name) => JSON.parse(fs.readFileSync(path.join(here, 'fixtures', name), 'utf8'));
const live = (db, sql) => {
  try {
    const out = execFileSync('sqlite3', ['-json', path.join(here, 'fixtures', db), sql], { encoding: 'utf8' }).trim();
    if (out) return JSON.parse(out);
  } catch { /* no sqlite3 on PATH: fall back to the saved golden file */ }
  return null;
};

test('parseCreateTable: basic columns + rowid alias', () => {
  const r = parseCreateTable('CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT, price REAL, active INTEGER, data BLOB, note TEXT)');
  assert.deepEqual(r.columns, ['id', 'name', 'price', 'active', 'data', 'note']);
  assert.equal(r.rowidAlias, 0);
  assert.equal(r.withoutRowid, false);
});

test('parseCreateTable: quoted identifiers "x", [x], `x`, and doubled quotes', () => {
  const r = parseCreateTable('CREATE TABLE "odd names"("first name" TEXT, [weird, col] TEXT, `back tick` INTEGER, "quoted ""inner"" name" TEXT)');
  assert.equal(r.name, 'odd names');
  assert.deepEqual(r.columns, ['first name', 'weird, col', 'back tick', 'quoted "inner" name']);
});

test('parseCreateTable: a comma inside CHECK(...) does not split columns', () => {
  const r = parseCreateTable("CREATE TABLE t(a TEXT, b REAL, CHECK (b >= 0 AND length(a) < 10), CHECK (a IN ('x','y','z')))");
  assert.deepEqual(r.columns, ['a', 'b']);
  assert.equal(r.tableConstraints.length, 2);
});

test('parseCreateTable: column constraints (DEFAULT with comma, COLLATE, REFERENCES, GENERATED)', () => {
  const r = parseCreateTable(`CREATE TABLE t(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    note TEXT DEFAULT 'a,b',
    n INTEGER DEFAULT (1 + 2),
    tag TEXT COLLATE NOCASE,
    ref INTEGER REFERENCES other(id) ON DELETE SET NULL,
    up TEXT GENERATED ALWAYS AS (upper(tag)) STORED,
    CHECK (tag IN ('a','b'))
  )`);
  assert.deepEqual(r.columns, ['id', 'note', 'n', 'tag', 'ref', 'up']);
  assert.equal(r.rowidAlias, 0);
});

test('parseCreateTable: WITHOUT ROWID and table-level PRIMARY KEY', () => {
  const r = parseCreateTable('CREATE TABLE other(k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID');
  assert.deepEqual(r.columns, ['k', 'v']);
  assert.equal(r.withoutRowid, true);
  assert.equal(r.rowidAlias, -1);
  const r2 = parseCreateTable('CREATE TABLE v(a INTEGER, b TEXT, CONSTRAINT pk PRIMARY KEY (a, b))');
  assert.deepEqual(r2.tablePk, ['a', 'b']);
  assert.equal(r2.rowidAlias, -1); // table-level PK is not a rowid alias
});

test('parseCreateTable: INTEGER PRIMARY KEY DESC is not a rowid alias', () => {
  const r = parseCreateTable('CREATE TABLE u(id INTEGER PRIMARY KEY DESC, x TEXT)');
  assert.equal(r.rowidAlias, -1);
});

test('parseCreateTable: throws on SQL it cannot read', () => {
  assert.throws(() => parseCreateTable('CREATE TABLE t(a TEXT, CHECK (a IN (1,2)'), SqlParseError); // unbalanced
  assert.throws(() => parseCreateTable('SELECT 1'), SqlParseError);
  assert.throws(() => parseCreateTable('CREATE TABLE t(a TEXT, b TEXT DEFAULT)'), SqlParseError); // DEFAULT with no value
  assert.throws(() => parseCreateTable('CREATE TABLE t("unterminated TEXT)'), SqlParseError);
});

test('tokenize: strings, comments, quoted identifiers, numbers', () => {
  const t = tokenize(`-- c\nCREATE TABLE "a b"(x DEFAULT 'it''s', y INTEGER) /* z */`);
  assert.equal(t[0].value, 'CREATE');
  assert.ok(t.some((x) => x.type === 'string' && x.value === "it's"));
  assert.ok(t.some((x) => x.type === 'quoted' && x.value === 'a b'));
});

test('records(): objects keyed by column name match sqlite3 -json (quoted names, comma in CHECK)', () => {
  const db = openDatabase(load('shapes.db'));
  assert.deepEqual(db.columns('odd names'), ['first name', 'weird, col', 'back tick', 'note', 'score']);
  const rows = db.records('odd names');
  const gold = live('shapes.db', 'SELECT "first name", "weird, col", "back tick", note, score FROM "odd names"') ?? golden('shapes.golden.json');
  assert.equal(rows.length, gold.length);
  assert.deepEqual(Object.keys(rows[0]), Object.keys(gold[0]));
  assert.deepEqual(rows[0], gold[0]);
});

test('records(): INTEGER PRIMARY KEY alias is filled from the rowid and matches sqlite3 -json', () => {
  const db = openDatabase(load('shapes.db'));
  const rows = db.records('aliased');
  const gold = live('shapes.db', 'SELECT id, label, qty, tag FROM aliased ORDER BY id') ?? golden('aliased.golden.json');
  assert.equal(rows.length, 2);
  assert.deepEqual(Object.keys(rows[0]), ['id', 'label', 'qty', 'tag']);
  assert.deepEqual(rows, gold); // ids 10, 11 come from the rowid alias; defaults are stored values
  assert.deepEqual(rows.map((r) => r.id), [10, 11]);
});

test('records(): a table whose name itself contains doubled quotes', () => {
  const db = openDatabase(load('shapes.db'));
  const rows = db.records('quoted "inner" name');
  assert.deepEqual(rows, [{ k: 'z', v: 9 }]);
});

test('array API unchanged: rows() still returns arrays', () => {
  const db = openDatabase(load('basic.db'));
  const r = db.rows('items');
  assert.ok(Array.isArray(r[0]));
  assert.equal(r[0][0], 1);
  assert.equal(db.rows('items').length, 3);
});

test('records() on a virtual table throws a clear error', () => {
  // build a tiny fts5 db if sqlite3 supports it; otherwise skip via an explicit check
  const tmp = path.join(here, 'fixtures/virtual.db');
  if (!fs.existsSync(tmp)) {
    try { execFileSync('sqlite3', [tmp, "CREATE VIRTUAL TABLE docs USING fts5(body); INSERT INTO docs VALUES('hello world');"]); }
    catch { return; }
  }
  const db = openDatabase(new Uint8Array(fs.readFileSync(tmp)));
  const t = db.tables.find((x) => x.name === 'docs');
  assert.equal(t.virtual, true);
  assert.throws(() => db.records('docs'), /virtual table/);
});
