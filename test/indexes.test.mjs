// Slice 6: secondary indexes as a public API (listing + entry reads).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openDatabase, SqliteFormatError } from '../src/sqlite.mjs';
import { parseCreateIndex } from '../src/sql-parse.mjs';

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

test('indexes(): lists secondary indexes with columns, uniqueness, root page and table', () => {
  const db = openDatabase(load('indexes.db'));
  const list = db.indexes();
  assert.deepEqual(list.map((x) => x.name).sort(), ['idx_items_name', 'idx_items_sku', 'idx_multi_xy', 'idx_partial', 'sqlite_autoindex_dup_1']);
  const byName = Object.fromEntries(list.map((x) => [x.name, x]));
  assert.deepEqual(byName.idx_items_name.columns, ['name']);
  assert.equal(byName.idx_items_name.unique, false);
  assert.equal(byName.idx_items_name.auto, false);
  assert.equal(byName.idx_items_name.table, 'items');
  assert.equal(byName.idx_items_name.rootPage, 3);
  assert.equal(byName.idx_items_sku.unique, true);
  assert.deepEqual(byName.idx_items_sku.columns, ['sku']);
  assert.deepEqual(byName.idx_multi_xy.columns, ['x', 'y']);
  assert.equal(byName.idx_partial.where, 'price > 10');
  assert.equal(byName.idx_partial.unique, false);
});

test('indexes(): a duplicate index (schema sql NULL) is listed and its columns come from the UNIQUE constraint', () => {
  const db = openDatabase(load('indexes.db'));
  const auto = db.indexes('dup');
  assert.equal(auto.length, 1);
  assert.equal(auto[0].name, 'sqlite_autoindex_dup_1');
  assert.equal(auto[0].auto, true);
  assert.equal(auto[0].unique, true);
  assert.deepEqual(auto[0].columns, ['a', 'b']);
  assert.equal(auto[0].table, 'dup');
  // and its entries are readable: (a, b, rowid)
  assert.deepEqual(db.indexEntries('sqlite_autoindex_dup_1'), [['x', 'y', 1], ['x', 'z', 2]]);
});

test('indexEntries(): entries are indexed columns then the rowid, matching sqlite3 order', () => {
  const db = openDatabase(load('indexes.db'));
  const gold = live('indexes.db', 'select name,sku,id from items order by name') ?? golden('index-name.golden.json');
  const got = db.indexEntries('idx_items_name').map(([name, rowid]) => ({ name, rowid }));
  assert.deepEqual(got.map((r) => [r.name, r.rowid]), gold.map((r) => [r.name, r.id]));

  const goldSku = live('indexes.db', 'select sku,id from items order by sku') ?? golden('index-sku.golden.json');
  assert.deepEqual(db.indexEntries('idx_items_sku'), goldSku.map((r) => [r.sku, r.id]));

  const goldMulti = live('indexes.db', 'select x,y,id from multi order by x, y desc') ?? golden('index-multi.golden.json');
  assert.deepEqual(db.indexEntries('idx_multi_xy'), goldMulti.map((r) => [r.x, r.y, r.id]));
});

test('indexEntries(): unknown index; a WITHOUT ROWID table is its own index (no sqlite_schema index row)', () => {
  const db = openDatabase(load('indexes.db'));
  assert.throws(() => db.indexEntries('nope'), SqliteFormatError);
  // A WITHOUT ROWID table stores its rows in the table's own root page, so
  // SQLite creates no separate sqlite_autoindex_* schema row for its PK.
  const wr = openDatabase(load('withoutrowid.db'));
  assert.deepEqual(wr.indexes(), []);
  // ...its PK-ordered records are still readable via rows()
  assert.deepEqual(wr.rows('kv')[0], ['alpha', 1, 'first']);
});

test('parseCreateIndex: UNIQUE, IF NOT EXISTS, collation/order, expression, partial WHERE', () => {
  assert.deepEqual(parseCreateIndex('CREATE INDEX idx ON t(a)'), { name: 'idx', table: 't', columns: ['a'], orders: [1], collations: ['BINARY'], unique: false, where: null });
  assert.equal(parseCreateIndex('CREATE UNIQUE INDEX IF NOT EXISTS "u" ON "t"(a COLLATE NOCASE DESC)').unique, true);
  assert.deepEqual(parseCreateIndex('CREATE INDEX i ON t(a, b) WHERE a > 1 AND b IS NOT NULL').where, 'a > 1 AND b IS NOT NULL');
  assert.deepEqual(parseCreateIndex('CREATE INDEX e ON t(lower(a))').columns, ['lower(a)']);
  assert.throws(() => parseCreateIndex('CREATE TABLE t(a)'), /not a CREATE INDEX/);
});

test('indexes(): a table with no secondary indexes returns an empty list', () => {
  const db = openDatabase(load('basic.db'));
  assert.deepEqual(db.indexes('items'), []);
  assert.deepEqual(db.indexes('big'), []);
});
