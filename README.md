# sqlite-bytes

[![Tests](https://img.shields.io/badge/tests-120_passing-22D3A6?style=for-the-badge)](#-tests)
[![Zero deps](https://img.shields.io/badge/dependencies-0-7ee0ff?style=for-the-badge)](#-scope-and-limits)
[![No wasm](https://img.shields.io/badge/wasm-none-FFCB6B?style=for-the-badge)](#-why)
[![License](https://img.shields.io/badge/license-MIT-8fa8c8?style=for-the-badge)](LICENSE)

<img src="assets/banner.svg" alt="sqlite-bytes: read SQLite database files in plain JavaScript, no WebAssembly and no native addon" width="100%">

Read a SQLite database file in **plain JavaScript**. No WebAssembly, no native addon, no
dependencies. The whole reader is ~250 lines and follows the
[SQLite file format](https://www.sqlite.org/fileformat2.html) directly.

## 🧭 Why

Every JavaScript SQLite reader that works in a browser ships the C engine compiled to
WebAssembly (`sql.js`, `wa-sqlite`, the official wasm build). That costs a megabyte-plus
of wasm and a 20 MB+ heap, needs `unsafe-eval` under a strict CSP on Safari, and has
been reported to run out of memory when a page reloads repeatedly. For the common case —
**read a small database file once and show its rows** — you do not need the engine.

Dated evidence (GitHub, read 2026-12-27):

- [sql-js/sql.js#628](https://github.com/sql-js/sql.js/issues/628) (2026-03-25): "It is desirable to be able to free up the 20MB+ allocated to the sql.js WASM in the JavaScript heap if this is only used for initial loading of data."
- [sql-js/sql.js#268](https://github.com/sql-js/sql.js/issues/268) (opened 2019-05-10, updated 2024-02-19): CSP without `unsafe-eval` breaks Safari loading.
- [sql-js/sql.js#574](https://github.com/sql-js/sql.js/issues/574) (2024-04-22): "Out of memory if reloading the page excessively".
- [sql-js/sql.js#377](https://github.com/sql-js/sql.js/issues/377) (2025-01-30): "[feedback wanted] Removing the webworker code from sql.js".

## 🖥️ Demo

Open **`demo/index.html`** in a browser (no build, no bundler, no CDN) — drop a `.db`
file or click **Try the sample**. It lists tables with their record counts, shows the
selected table's column names as chips, and shows the first 50 rows with a
"filter (not SQL)" substring box. It is a table/row browser, not a SQL console.

![Screenshot of the sqlite-bytes demo](demo/screenshot.png)

```sh
open demo/index.html        # macOS
python3 -m http.server -d . # or serve the repo root
```

The page imports `../src/sqlite.mjs` directly. A page opened from `file://` cannot
import ES modules in most browsers, so use a local server if the module import is
blocked; the sample button also fetches `demo/sample.db`.

## 🚀 Quick start

```js
import { openDatabase } from 'sqlite-bytes';
import fs from 'node:fs';

const db = openDatabase(new Uint8Array(fs.readFileSync('app.db')));
console.log(db.tables.map((t) => t.name));   // ['items', 'big', ...]
for (const row of db.rows('items')) console.log(row);        // arrays
for (const row of db.records('items')) console.log(row);     // objects keyed by column name
```

Column names come from the `CREATE TABLE` SQL stored in the file; the parser handles
quoted identifiers (`"x"`, `[x]`, `` `x` ``, `'x'`), column constraints, table
constraints, and a comma inside `CHECK(...)`. It throws `SqlParseError` on SQL it
cannot read rather than guessing.

CLI:

```sh
node bin/sqlite-rows.mjs test/fixtures/basic.db --tables
node bin/sqlite-rows.mjs test/fixtures/basic.db items
# [1,"apple",1.5,1,{"$blob":"deadbeef"},null]
node bin/sqlite-rows.mjs test/fixtures/shapes.db aliased --objects
# {"id":10,"label":"ten","qty":3,"tag":"a"}
```

## 🧩 How it works

<img src="assets/flow.svg" alt="Read path: file bytes, 100-byte header, sqlite_schema on page 1, table B-tree pages (0x0d leaf and 0x05 interior), record decoding, rows" width="100%">

1. **Header** — magic `SQLite format 3\0`, page size (including the 65536 encoding), text
   encoding, page count. Bad magic or an impossible page size throws `SqliteFormatError`.
2. **`sqlite_schema`** — the table B-tree rooted at page 1; gives table names, root pages
   and the `CREATE TABLE` SQL. That SQL is tokenized and parsed for column names, the
   rowid alias, `WITHOUT ROWID`, and table-level `PRIMARY KEY`.
3. **Table B-trees** — leaf pages (`0x0d`) carry `(payload, rowid)` cells; interior pages
   (`0x05`) carry child page numbers and are walked left to right for rowid order.
4. **Records** — varint header of serial types, then the values: NULL, 1/2/3/4/6/8-byte
   two's-complement ints, IEEE-754 doubles, text, blob.
5. **Overflow** — a payload larger than the page's local budget continues on a linked list
   of overflow pages; the chain is length-guarded.
6. **WITHOUT ROWID tables** — their rows live in an **index B-tree** (`0x0a` leaf, `0x02`
   interior). The record stores the PRIMARY KEY columns first, then the rest; `rows()`
   reorders them to declared column order. Index pages use the 64/255 local-payload
   budget (different from table leaves), and interior index cells carry real keys.
7. **Secondary indexes** — `db.indexes()` lists each index's name, table, root page,
   columns, uniqueness and partial `WHERE` text (parsed from `CREATE INDEX`); automatic
   indexes (`sqlite_autoindex_*`, schema `sql` is NULL) are matched to the table's UNIQUE
   constraints. `db.indexEntries(name)` walks its B-tree and returns entries as the
   indexed columns followed by the rowid (or the remaining PK columns for WITHOUT ROWID).
8. **Seek** — `db.seek(indexName, { eq, gte, gt, lt, lte, prefix })` descends the index
   B-tree: it reads the interior page, skips every subtree whose largest key is below the
   lower bound, follows the right-most child pointer, and stops at the first leaf entry
   past the upper bound. Bounds compare per column with SQLite's type ordering
   (NULL < numbers < text < blobs) and honour each column's declared ASC/DESC; `prefix`
   is a plain string prefix on an ASC BINARY leading TEXT column and gets a byte-wise
   UTF-8 exclusive upper bound (`café` → `cafê`, `日本` → `日札`; a cut that is not valid
   UTF-8 on its own, e.g. `ÿ` → `c4 00` or `0x7F` → `0x80`, is compared as raw bytes
   through `ByteBound`) so the descent stops at the end of the prefix range.
   Built-in collations are `BINARY`, ASCII `NOCASE` and `RTRIM` (trailing spaces ignored);
   all three are **byte-prefix safe**, so `prefix` works on them by folding the bound.
   `registerCollation(name, cmp, { fold, prefixSafe })` adds a comparator that
   `seek()`/`indexes()` honour; `prefix` on a registered collation works only when it is
   declared `prefixSafe`, otherwise `seek()` refuses with the list of prefix-safe names.
   Unknown collations still fall back to BINARY. The returned array carries a
   non-enumerable `pagesRead` count so a test can prove pages were skipped.

If a table has an `INTEGER PRIMARY KEY` column (the rowid alias), the record stores NULL
there and `rows()` fills in the rowid — matching what `sqlite3` prints.

## 📊 Tests

`npm test` runs `node --test test/*.test.mjs` → **120 passing**. Fixtures were generated by
the real `sqlite3` 3.54.0 CLI and the tests compare the reader's output against
`sqlite3 -json` on the same file.

- header: magic, page size, encoding, page count; bad-file errors
- varint: 1-byte, multi-byte, and 9-byte forms
- schema: table list and root pages
- `items`: int, text, float, blob, NULL, empty string, negative values — compared field by field with `sqlite3 -json`
- `big`: 2000 rows (forces interior pages), rowid order, sum matches
- overflow: a 10,000-character text value round-trips
- record decoding: all integer widths, NULL, 0/1 serial types
- `test/columns.test.mjs` — the CREATE TABLE parser: quoted identifiers (`"x"`, `[x]`, backticks, doubled quotes), a comma inside `CHECK(...)`, `DEFAULT 'a,b'` and `DEFAULT (1+2)`, `COLLATE`, `REFERENCES ... ON DELETE SET NULL`, `GENERATED ALWAYS AS (...) STORED`, `WITHOUT ROWID`, table-level `PRIMARY KEY`, `INTEGER PRIMARY KEY DESC` (not an alias), and `SqlParseError` on unparseable SQL
- `records()` vs `sqlite3 -json`: key names and values match on `shapes.db` (quoted names, comma in CHECK, rowid alias filled from the rowid)
- `demo/index.html` + `demo/sample.db` + `demo/README.md` — the browser demo, its 16 KB sample (real sqlite3 3.54.0; `books`, `reading list` WITHOUT ROWID, and a 120-row `log` table), a screenshot and how-to-serve.
- `test/plan.test.mjs` — the planner: the cost model (`estimatedPagesRead` from entries/height/entriesPerLeaf, `measuredPagesRead` cross-check, `{ measured: true }` sort), equality/range/prefix ranking, the rowid candidate, partial-index skipping, prefix refused on DESC/non-prefix-safe, an `EXPLAIN QUERY PLAN` comparison against `sqlite3` with three recorded disagreements (NOCASE equality tie-break; LIKE is a SCAN for sqlite3); `analyze()` statistics (row counts, distinct keys, avg per key, bounded sample/buckets, determinism); and stats-based estimates vs the key-rank fallback (`estimateSource`, the recorded NOCASE equality est=2/meas=3 still standing); `readSqliteStat1()` parsing a real `ANALYZE` output on `stat1.db` (2000-row table, `t|idx|stat` golden) with `sqlite_stat1` preferred for equality and the sqlite3 EQP agreement on that fixture; `prefixDistinct` for a composite index and multi-column `eq: ['p','q']` estimates on `indexes.db`; the committed `stat4-compile-options.txt` showing the build has no `ENABLE_STAT4`; composite eq-prefix + range on `comp.db` (900 rows, 6 matches) compared with `sqlite3` and an EQP agreement check; leading-column range + `col2` bound (12 matches, golden `comp2-range.golden.json`) and the recorded estimate (1 vs 12); `sqlite_stat1` composite prefix averages (`comp.db`: `900 90 6` → `eq:['g3']` 90/90, `eq:['g3','k023']` 6/6, `eq:['g3']+range` est 1 vs 6 recorded) and the sample-based fallback when stat1 is absent; `col2` lower bound in the descent with `visited`/`skipped` counters next to `pagesRead`; `col2` upper bound as a per-leading-group early stop (visited 32 / skipped 144 for the range case, 90/360 for `b < 'k030'`, both matching sqlite3 goldens `comp2-range.golden.json` and `comp2-upper.golden.json`); **stratified tuple-sample estimates** replacing the key-rank product (recorded: eq+range 6 vs 6, col2 12 vs 12, leading range 183 vs 180) and a rare-leading-value fixture `rare.db` (3003 rows, `rare` only at the end) proving the old ≤128 stride missed it while the stratified sample includes it; **per-column equi-depth histograms** (`tupleHistograms`, counts covering the sample, bounds ordered) with linear within-bucket interpolation — recorded: `[k140,k150)` fixed 9 → 6 vs 6 real, `[k000,k010)` 8 → 11 vs 6 real (recorded, not tuned) — and the standing worst case `eq:['g3'] + [k000,k010)` is now **8 vs 6 real, was 11**: the root cause was measured, not guessed, and it was the interpolation, not the sample scale. `keyRank` encodes a short string as a base-256 **integer**, so the digit carry `k009`→`k010` spans 247 rank units while `k007`→`k008` spans 1; `k010` landed at 0.98 of its bucket instead of ~0.375 and the histogram claimed 56.4 of the 460 sample tuples in `[k000,k010)` when the sample held 40. Fractions now count the sorted sample values (order statistics) and fall back to bucket interpolation only when the range has no sample tuples; **three-column bounds** (`eq` col0 + range col1 + `col3` bound on col2) on `comp3.db` (1200 rows, golden `comp3.golden.json`, 20 rows) with a **joint tuple-sample estimate 21 vs 20 real** (the earlier independent histogram chain said 31 — the columns are correlated, so multiplying their fractions over-estimated) and the `col3` bound in the descent (visited 32 / skipped 37 vs 69 visited without `col3`); the pair-grouping branch compares `(col0, col1)` with the index comparators instead of `===`, so NOCASE/DESC groups are identified correctly; the extended `col3` upper key was measured to change **no** counters on `comp3.db` (the per-group stop already covers it — recorded, not claimed as a win); the **three-column fallback** (taken when no sample tuple satisfies all three predicates, e.g. a leading value the ≤512 sample never saw) now takes both the `col1` and the `col3` fractions from their own equi-depth histograms instead of a col3-blind key-rank product — new fixture `comp4.db` (3600 rows, 1200 leading values, `b`/`c` correlated, so the sample misses `g0900`) goes **1 vs 1 real, was 9 vs 1**; the **remaining independence assumption inside the three-column fallback** — multiplying col1 × col3 fractions when the leading group *is* in the sample — is now measured against an anti-correlated fixture `comp5.db` (8000 rows, 20 leading values × 400, `b` ascends while `c` descends inside every group, golden `comp5.golden.json`): the sample holds ~24 rows of `g010` with 14 matching `b>='k150'` and 10 matching `c>='v245'` but **zero** matching both, so the product said **93** for a query whose real answer is **5**; the estimator now scales the joint sample count (0 → clamped to 1) whenever the leading group is in the sample and keeps the histogram product only for groups the sample never saw; **slice 32** — a descent that returns **0 rows** is still a plan, not a missing plan: `plan()` used to `continue` on `got.length === 0`, so a genuinely empty intersection never reached the histogram chain and the planner returned **no candidate at all**. Dead-end descents are now kept aside (`deadEnd: true`, `matched: 0`) and surfaced only when **no** index survives (a 0-row index must not displace a real candidate — that broke 3 goldens when tried). New `comp6.db` (5400 rows, 600 leading values × 9, `b`/`c` perfectly anti-correlated inside each group, group base cycles 0..8 so the first-entry sample's histograms have width): `eq:['g599'] + b>='k07' + c>='v10'` descends to **0 rows**, the leading value is **absent** from the 512-tuple sample, and the histogram chain estimates **2** — `plan()` now returns that candidate instead of `[]`. Fuzzing `seek()` against brute force also found a real over-inclusion: `eq` + scalar `lt`/`lte` on col1 with a `col3` upper bound returned entries at the col1 boundary (140 where 120 match on comp3) because the extended upper key `[col0, col1Upper, col3Upper]` lets `col1 == col1Upper, col3 < col3Upper` compare smaller; a post-filter on the scalar col1 bound fixes it, and the fuzz is clean on comp3/comp4/comp5 (0 dead, 0 mismatches); **slice 41** — probe-first, no code change: (a) **dead-end-only `anyOf`** — 8 shapes × 4 tables (wr2 WITHOUT ROWID, indexes, comp, comp3): eq/eq, reversed, 3 eqs, duplicate eq, rowid value in both orders, eq+range, range+eq — matched 0 everywhere, 0 wrong; on rowid tables the rowid shape `{eq:999999, eq:'NOPE'}` forms a union with matched 0 and est 1 (the rowid branch always estimates 1, recorded); (b) a branch whose value exists only in a **non-indexed column** (`c` on wr2, `price` on indexes.db) is dead — 64 cases, 0 wrong in both orders, and alone returns matched 0 (an any-column probe had reported 8 of 40 wrong per table — positional `eq` artifact); (c) a **same-index** `anyOf` is kept out of the union gate by construction (`new Set(...).size > 1`) — 160 cases over 5 tables, 0 wrong, two distinct values estimate exactly and a duplicate branch sums twice (`eq:['g3'] OR eq:['g3']` matched 90, est 180, recorded); **slice 40** — probe-first, no code change: (a) `WITHOUT ROWID` union branches that are dead or on different indexes already returned right rows — 90 probe cases on `wr2.db` (`{anyOf:[{eq:['NOPE']},{eq:['x1']}]}` → 1 row; a 3-branch case with one dead + two live on different indexes, all three dead positions; both branch orders) **0 wrong**; (b) a second probe of 88 cases including values that exist only in the non-indexed column `c` was also **0 wrong** — `eq` is positional (the leading column of each index), so a probe assuming "any column" reported 52 of 64 "wrong"; (c) union page accounting measured with a temporary `page()` hook: one branch per index → summed = distinct (2 = 2), a repeated index → summed 3 vs 2 distinct (`NOPE OR apple OR x1`) — an observation, not a fix. Three tests added (90-case + 88-case probes, page-sum observation); **slice 39** — probe-first: (i) three/four-branch `anyOf` on three different access paths already unioned correctly (80 cases, 0 wrong — rows deduped per rowid across three, overlap `rowid=1 OR apple OR A1` → 1 row, estimate 3 recorded); a **dead branch** was a real gap — `{anyOf:[{eq:['NOPE']},{eq:[n]},{eq:[s]}]}` returned 1 row where brute force says 2–3 (36 of 100 dead-branch cases wrong) because the union gate required every branch's best plan to be live; a dead branch now contributes 0 rows and does not cancel the union (0 wrong); (ii) a **`WITHOUT ROWID`** table with two indexes was a real gap — `a='apple' OR b='x1'` on new fixture `wr2.db` returned 2 rows where brute force says 1 (16 of 58 cases double-counted an overlap) because the union deduped by the whole entry and a WITHOUT ROWID entry is `[index cols…, PK cols…]`; the key is now the trailing PK columns (0 wrong, disjoint rows 2/2, estimate 2 vs 1 recorded upper bound; range + eq on disjoint domains 12 cases, 0 wrong); **slice 38** — probe-first: (i) range + eq OR across different indexes already worked (106 cases on `indexes.db`: `(name in [lo,hi)) OR (sku=s)` and `(sku in [lo,hi)) OR (name=n)`, 0 wrong rows); (ii) a **rowid branch** mixed into `anyOf` was a real gap — `{anyOf:[{eq:1},{eq:['B2']}]}` returned 1 row where brute force says 2 (1 of 19 edge cases wrong) because the union gate only accepted `kind: 'index'`; a rowid branch now joins the union (rowid `eq` exists or it does not, deduped, pages from the table path), `rowid=1 OR sku='B2'` 2/2, absent rowid 1/1 with the rowid branch matched 0 (estimate 1, recorded upper bound), overlap `rowid=1 OR apple` deduped to 1 row with estimate 2; **slice 37** — probe-first: option (a) general `IN` on a range already worked (519 probe cases over comp3–comp6: nested-array `eqAny: [[v1],[v2]]` + range on the next column, and `eq` + `eqAny` + `col3` range — 0 wrong rows, 0 `plan().matched` errors; asserted as tests, not reimplemented). Option (b) was a real gap: `anyOf` branches that pick **different indexes** were both applied to every index, so `(name='apple') OR (sku='B2')` on `indexes.db` returned 1 row where brute force says 2 (12 of 16 name × sku probe cases wrong, 16 rows vs 28). Now a `kind: 'union'` candidate runs each branch on its own index, unions rowids (deduped), sums pages and estimates (`apple` OR `B2` 2/2, est 2; probe 0 wrong over 16 cases); same-index `anyOf` keeps the slice-35 shape; **slice 36** — leading-range + `eqAny` (probe: 8/64 comp3 and 8/32 comp4 wrong rows, 0 after the fix; comp3 `g0..g3` + `k000`/`k012` 40/40, est 42 recorded); **slice 35** — third-column OR under an eq prefix already worked (probe: 0 wrong rows in 17,060 cases); new `anyOf` mixed-column OR on one index (`(a='g3') OR (b='k020')` 96/96, rows deduped, pages summed, overlap an upper bound: rows 90 / est 96); **slice 34** — `eqAny` on the second column with an `eq` prefix (`a='g3' AND (b='k023' OR b='k033')`): comp.db 12/12, 18/18 for three values, duplicate value 6/6; values normalized to arrays so `eqAny:['g3']` = 90 like `eq:['g3']` (not 91 from the scalar branch); fuzz 0 dead / 0 mismatch on comp3/comp4/comp5/comp6; **slice 33** — a dead-end candidate now estimates **0** (`chainEstimate` keeps the chain's number: `comp6.db` 0 vs 0, `chainEstimate: 2`) and **`eqAny`** is an OR of equalities on the leading column (two descents, rows deduped, estimates summed: `['g3','g5']` 180/180, `['g3','g5','g7']` 270/270, `eqAny`+range 6/6), with fuzz 0 dead / 0 mismatch on comp3/comp4/comp5/comp6
- `test/seek.test.mjs` — `db.seek()`: equality on TEXT and unique indexes, a `gte`/`lt` range that spans several leaf pages (10 rows) and a 100-row `prefix` match, both compared with `sqlite3`; `gt`/`lte` bounds; DESC bounds; composite per-column bounds; explicit errors; no-bounds = all entries; the descent proof (a narrow range reads 2 pages where a full walk reads 4); the prefix upper-bound jump (`pagesRead` drops, non-ASCII falls back to scanning); and quoted/composite/DESC-PK `WITHOUT ROWID` tables compared with `sqlite3` (`wr-quoted.db`); byte-wise UTF-8 prefix bounds, `COLLATE NOCASE` and DESC NOCASE indexes compared with `sqlite3` on `collation.db` (café / combining accent / 日本 / Äpfel, 408 rows); byte-cut prefixes (`ÿ`, `0x7F`, `日`, `~`) on `bytecut.db` (600 rows) and `RTRIM` ordering 301 rows like `sqlite3`; RTRIM equality (`row 001` matches `row 001   `) and prefix (`like 'row 001%'`) with a `pagesRead` drop; NOCASE prefix (`app` → Apple, apple)
- `test/indexes.test.mjs` — secondary indexes: listing (columns, unique, partial `WHERE`, root page), an automatic `sqlite_autoindex_*` with NULL schema SQL derived from the `UNIQUE(a, b)` constraint, entry reads compared to `sqlite3` order (incl. a composite `INDEX(x, y DESC)` and an `INTEGER PRIMARY KEY` rowid tail), `parseCreateIndex` cases, and empty index lists
- `test/withoutrowid.test.mjs` — WITHOUT ROWID index B-trees: single TEXT PK (404 rows), composite `PRIMARY KEY(a, b)` reordering, interior `0x02` pages in key order, a 6000-char value crossing overflow pages under the index local-payload rule, `rowids()` throwing, and the rowid-table path unchanged

## 🧱 Scope and limits

**Reads:** UTF-8 databases; table B-trees (leaf + interior); index B-trees for `WITHOUT
ROWID` tables (leaf + interior); all record serial types; overflow page chains; the
rowid alias for `INTEGER PRIMARY KEY`.

**Does not do (slice 1):**

- **no SQL** — you get rows of a table, not query execution or filtering;
- **`sqlite_stat4` is not read** — the sqlite3 3.54.0 build used for the fixtures was compiled without `ENABLE_STAT4` (`pragma compile_options`, committed as `test/fixtures/stat4-compile-options.txt`), so `ANALYZE` never creates a `sqlite_stat4` table; multi-column bounds over composite indexes shipped instead. Reading stat4 is still on `Next`;
- **multi-column bounds are `eq` prefix + one range/prefix on the next column, or a leading range + a `col2` bound, or `eq` col0 + range col1 + a `col3` bound (three columns)** — an `eqAny` array is an OR of equalities — on the leading column (`eqAny: ['g3','g5']`), or on the **next** column with an `eq` prefix (`eq: ['g3'], eqAny: ['k023','k033']` → `a='g3' AND (b='k023' OR b='k033')`); one descent per value, entries deduped, estimates summed (duplicate values deduped in the sum too). an `anyOf` array is an OR of **mixed columns** on the same index (`anyOf: [{eq:['g3']}, {col2:{gte:'k020',lte:'k020'}}]` → `a='g3' OR b='k020'`): each branch is its own descent, rows are deduped by full entry, `pagesRead`/`visited`/`skipped` are the sum of the descents (overlapping branches therefore over-count pages, and the summed estimate is an upper bound when branches overlap — recorded: `anyOf: [{eq:['g3']},{eq:['g3','k023']}]` rows 90, estimate 96). and with a leading **range** (`gte`/`gt`/`lt`/`lte`/`prefix`) and flat `eqAny` values the OR applies to the **next** column (`gte:'g0', lt:'g3', eqAny:['k000','k012']` → `a>='g0' AND a<'g3' AND (b='k000' OR b='k012')`), one `col2` equality descent per value (comp3.db **40/40**, estimate 42 recorded); nested-array values (`eqAny: [['g3']]`) remain leading-column keys with a scalar range on the next column. An `anyOf` whose branches pick **different indexes** (`(name='apple') OR (sku='B2')` on `indexes.db`) is a `kind: 'union'` candidate: each branch runs on its own index, rowids are unioned and deduped, pages and estimates summed (probe: 12 of 16 name × sku cases were wrong before — 16 rows returned vs 28 brute force; now 0 wrong; `apple` OR `B2` 2/2); a **rowid branch** (`eq: 1`) mixed with an index branch is also a union (probe: 1 of 19 edge cases wrong before — `rowid=1 OR sku='B2'` returned 1 row vs brute 2; now 2/2, an absent rowid contributes 0 rows, an overlap is deduped with an upper-bound estimate); a **dead branch** (no rows) does not cancel the union (probe: 36 of 100 dead-branch cases wrong before — `{anyOf:[{eq:['NOPE']},{eq:[n]},{eq:[s]}]}` returned 1 row vs brute 2–3; now 0 wrong, the dead branch contributes 0 rows); three or more branches on three different access paths (`rowid + idx_A + idx_B`) union and dedupe per rowid (probe: 80 cases, 0 wrong; same-row overlap `rowid=1 OR apple OR A1` → 1 row, estimate 3 recorded); on a **`WITHOUT ROWID`** table the union dedupes by the trailing **PK columns**, not the whole entry (probe on `wr2.db`: 16 of 58 cases double-counted an overlap — `a='apple' OR b='x1'` returned 2 rows vs brute 1 — because a WITHOUT ROWID index entry is `[index cols…, PK cols…]`; now 0 wrong); a range branch + an eq branch on different indexes already worked (106 probe cases, 0 wrong); a **dead-end-only** `anyOf` (no live branch) returns dead-end candidates with matched 0 — never rows (probe: 8 shapes × 4 tables, 32 cases, 0 wrong; on rowid tables the shape `{eq: 999999, eq: 'NOPE'}` forms a `rowid + idx_…` union with matched 0 and **est 1** because a rowid branch always estimates 1 — recorded upper bound, not tuned); a value that exists only in a **non-indexed column** is dead under positional `eq` semantics (probe: 64 cases across wr2 and indexes.db, 0 wrong, both orders; an any-column probe had reported 8 of 40 wrong per table — artifact); a **same-index** `anyOf` stays out of the union gate by construction (probe: 160 cases over 5 tables, 0 wrong; two distinct values on one index estimate exactly, a duplicate branch `eq:['g3'] OR eq:['g3']` sums twice — matched 90, est 180, recorded upper bound); a `WITHOUT ROWID` union whose branch is dead or picks a different index already returned right rows (probe on `wr2.db`: 90 cases — dead + live on one index, one dead + two live on different indexes in all three dead positions, both branch orders — 0 wrong, so no code changed; the union's `measuredPagesRead` is the **sum** of branch descents: for one branch per index it equals the distinct pages (wr2 `apple OR x1`: summed 2, distinct 2; indexes `rowid=1 OR apple`: summed 2, distinct 2) but a repeated index is descended twice (wr2 `NOPE OR apple OR x1`: summed 3, distinct 2) — recorded as an observation, not a fix; a same-index `anyOf` keeps the slice-35 shape. There is no OR across different indexes beyond this union candidate; pure `eq` arrays get `sqlite_stat1` prefix averages when that table exists (else the `analyze()` sample); ranges/`col2`/`col3` use the **stratified tuple sample** (one tuple per distinct leading value, then stride-filled to ≤512) and **per-column equi-depth histograms** (≤16 buckets; within a bucket the position is interpolated linearly from `lo`/`hi` via key-rank **only when the range has no sample tuples at all**; otherwise the fraction is an exact count of the sorted sample values (the key-rank interpolation is not linear in lexicographic order across a digit carry — `k009`→`k010` spans 247 rank units — which is what made `[k000,k010)` estimate 11 vs 6)). Estimates are approximate and move both ways: `eq:['g3'] + b in [k140,k150)` is now 6 vs 6 real (was 9), while `[k000,k010)` is **8 vs 6** (was 11, and 8 before that — the interpolation bug); `a='g3' and b>='k020' and b<'k030'` 6 vs 6; `a>='g3' and a<'g5' and b>='k020' and b<'k030'` 12 vs 12; leading range 183 vs 180; three-column `comp3.db` 21 vs 20; `rare.db` `eq:['rare'] + range` 1 vs 2. Rare values get one tuple each; when no sample tuple satisfies all three predicates the estimator keeps the leading group's average size and takes both sub-column fractions from their own histograms (so a `col3` bound is no longer a uniform guess), and a coarse key-rank product is only the last resort when a histogram is missing or no `analyze()` stats exist. When the leading group IS in the sample, the joint sample count is used even if it is zero, so an anti-correlated trio is estimated low rather than over-counted (recorded `comp5.db`: **1 vs 5 real, was 93 vs 5** — the sample's zero intersection is an honest lower bound, not a measurement of the 5 real rows); `plan()` now reports a 0-row descent as a candidate (`deadEnd: true`) when nothing else survives, so an empty intersection has an estimate (the recorded gap at slices 30/31 was that it returned `[]` and could not reach the fallback); **slice 36** — a leading-range + `eqAny` bug, found by a probe before any code changed: `gte:'g0', lt:'g3', eqAny:['k000','k012']` returned **0 rows** (brute force 40; 8 of 64 probe cases wrong on comp3, 8 of 32 on comp4) because the `eqAny` branch read the OR value as a leading equality. Each branch is now the same leading range plus a `col2` equality (comp3 **40/40**, estimate 42 vs 40 recorded; comp4 probe 0 bad); nested-array values (`eqAny: [['g3']]`) keep the old meaning; **slice 35** — the third-column OR under a two-column `eq` prefix (`a='g2' AND b='k002' AND (c='v02' OR c='v22')`) already worked via the slice-34 prefix extension (17,060 probe cases across comp3/comp4/comp5/comp6, 0 wrong rows, 0 estimate errors on the three-column fixtures); added `anyOf` for an OR of **mixed columns** on one index — `(a='g3') OR (b='k020')` **96/96** on comp.db (two descents, rows deduped, pages summed); overlapping branches are an upper bound (rows 90, estimate 96, recorded); **slice 34** — `eqAny` now extends past the leading column: with an `eq` prefix it is `a = v AND (b = v1 OR b = v2)`, one descent per value on the `(a,b)` prefix (comp.db: `eq:['g3'] + eqAny:['k023','k033']` **12/12**, three values **18/18**, a duplicated value 6/6 — the sum dedupes values so a repeat is one descent); `eqAny` values are normalized to arrays so `eqAny: ['g3']` estimates like `eq: ['g3']` (90) rather than the scalar `eq: 'g3'` branch (91 — a pre-existing scalar-vs-array difference, recorded, not tuned); **slice 33** — the estimate for a dead end is now **0** (`estimatedMatched: 0`, `matched: 0`, `deadEnd: true`; the histogram chain's figure is kept visible as `chainEstimate`, so `comp6.db` is **0 vs 0** with `chainEstimate: 2` recorded beside it); **`eqAny: [v1, v2, …]`** is an OR of equalities on the leading column — one descent per value, entries concatenated and deduped, estimates summed (comp.db: `['g3','g5']` **180/180**, `['g3','g5','g7']` **270/270**, `eqAny`+range **6/6**); `sqlite_stat4` is still unread;
- **`col2` upper is an early stop per leading group, not a global one** — the scan still visits the first entries of every leading value (it cannot stop globally on `b >= col2.lt` because `b` resets); `visited`/`skipped` report decoded and skipped entries (32/144 on the recorded range case);
- **the planner reads `sqlite_stat1` when the database has one, but `analyze()` itself is still in-memory** — `db.readSqliteStat1()` parses persisted `tbl idx stat` rows and `plan()` uses the average rows-per-key for plain equalities (`estimateSource: 'sqlite_stat1'`); ranges/prefixes use the `analyze()` sample, and nothing writes `sqlite_stat1`; `sqlite_stat4` is not read; `sqlite_stat1`'s average is table-wide, so on a skewed column the estimate can be off (recorded: `kind='a'` estimates 667 vs 400 real rows on `stat1.db`); `estimatedPagesRead` comes from the index's entry count, B-tree height and entries-per-leaf; `estimatedMatched` uses `db.analyze()` sample density when stats exist (`estimateSource: 'stats'`), else a key-rank guess (`'key-rank'`). `analyze()` is a **full scan** built in memory (no `sqlite_stat1` table is read or written), its histograms are a bounded deterministic sample (≤128 keys, ≤16 buckets), and the estimate can still be off by a page (recorded: a NOCASE equality estimates 2 pages, the measured descent reads 3 — stats lower `estimatedMatched` from 204 to 3 but do not fix the page estimate). It only looks at the leading column, skips partial indexes, and cannot express multi-column bounds beyond the leading column; it disagrees with `sqlite3` in three recorded cases (two NOCASE equality tie-breaks, and LIKE = SCAN there); there is no sort/aggregate and nothing executes a query;
- **`seek()` bounds are in index order** — on a `DESC` column `gte` means "at or after in the index", i.e. numerically less; `prefix` needs an ASC leading column; bounds exist only for the leading columns (`eq`, `gte`, `gt`, `lt`, `lte`, `prefix`), no OR, and only SQLite's default binary compare (no `COLLATE` handling);
- **`seek()`'s prefix upper bound** is byte-wise over UTF-8 and works for any cut, including ones that are not valid UTF-8 on their own (compared as raw bytes); it returns `undefined` only when every byte is `0xFF`. `prefix` needs an ASC BINARY leading column (refused on NOCASE);
- **collations** — built in: `BINARY`, ASCII `NOCASE` (non-ASCII case folding such as `Ä`/`ä` is not NOCASE behaviour) and `RTRIM` (ASCII 0x20 trailing spaces only); all three are prefix-safe (`prefixSafeCollations()`). `registerCollation(name, cmp, { fold, prefixSafe })` adds one for the process; an unregistered custom collation falls back to BINARY silently (recorded here, not rejected). `prefix` works only on a collation declared prefix-safe; otherwise `seek()` refuses and lists the safe names. A registered collation that is not declared prefix-safe is refused even if its comparator folds like one;
- **partial indexes** — their `WHERE` text is reported, not interpreted; their entries are all the index stores;
- **expression indexes** — `columns` keeps the expression text (e.g. `lower(a)`) rather than a column name;
- **no rowid-order guarantee** across an index: entries are in index key order;
- **`WITHOUT ROWID` tables are read** through their index B-tree; `rowids()` throws for
  them (there are none); quoted, composite and `DESC` PRIMARY KEYs are reordered to
  declared column order; SQLite requires a PRIMARY KEY on these tables — if this reader
  fails to identify it, `rows()` returns the records as stored (key order) rather than
  guessing a column permutation;
- **no writes**, no WAL/journal, no freeblock compaction;
- **no UTF-16** databases (throws on open);
- **`rows()` returns arrays**; `records()` returns objects keyed by column name. Names
  come from parsing `CREATE TABLE`; a virtual table's columns are not read (`records()`
  throws, `rows()` still works).
- page size is read from the header; databases with `reservedBytes` are handled, but
  encrypted or compressed pages are not.

## 🗺️ Next

- read persisted `sqlite_stat4` on a build that has `ENABLE_STAT4` (per-column histograms);
- histograms beyond the first three columns (`tupleHistograms[0..2]` are consulted, including in the three-column fallback where a bound on col2 is estimated from the column-3 histogram; the fallback's independence product is gone for groups the sample contains — what remains is the zero-intersection clamp, which under-counts an anti-correlated trio rather than over-counting it); the `col3` lower bound joins the descent only when the leading column is an `eq` array and col1 has a bound (otherwise it is a post-filter, like `col2`); the `col3` upper key is extended into the descent but was measured to save no pages over the per-group stop on the shipped fixtures;
- reading `sqlite_stat4` (this build has no `ENABLE_STAT4`);
- `col2` bounds are a post-filter, not part of the B-tree descent (we bound on the leading column and filter `b`);
- partial-index predicates in the planner (partial indexes are skipped today);
- a byte-wise prefix upper bound for cuts that are not valid UTF-8 is already handled by
  `ByteBound`; what remains is persisting a collation registry across processes.

## 📄 License

MIT © Lebyy
