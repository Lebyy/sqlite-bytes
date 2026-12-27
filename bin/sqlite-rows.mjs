#!/usr/bin/env node
// CLI: print rows of a table from a SQLite file as JSON (one array per row).
// Usage: node bin/sqlite-rows.mjs <file.db> [table] [--tables]
import fs from 'node:fs';
import { openDatabase } from '../src/sqlite.mjs';

const args = process.argv.slice(2);
if (args.length === 0 || args.includes('--help')) {
  console.log('usage: sqlite-rows <file.db> [table] [--tables] [--objects]');
  process.exit(args.length === 0 ? 2 : 0);
}
const file = args[0];
let bytes;
try { bytes = new Uint8Array(fs.readFileSync(file)); }
catch (e) { console.error(`sqlite-rows: cannot read ${file}: ${e.message}`); process.exit(2); }
let db;
try { db = openDatabase(bytes); }
catch (e) { console.error(`sqlite-rows: ${e.message}`); process.exit(2); }
if (args.includes('--tables')) {
  for (const t of db.tables) console.log(`${t.name}\t(root page ${t.rootPage})\t(${(t.columns || []).join(', ')})`);
  process.exit(0);
}
const table = args[1] ?? db.tables[0]?.name;
if (!table) { console.error('sqlite-rows: database has no tables'); process.exit(1); }
const clean = (v) => (v instanceof Uint8Array ? { $blob: Buffer.from(v).toString('hex') } : v);
try {
  if (args.includes('--objects')) {
    for (const row of db.records(table)) {
      const o = {};
      for (const [k, v] of Object.entries(row)) o[k] = clean(v);
      console.log(JSON.stringify(o));
    }
  } else {
    for (const row of db.rows(table)) console.log(JSON.stringify(row.map(clean)));
  }
} catch (e) { console.error(`sqlite-rows: ${e.message}`); process.exit(1); }
