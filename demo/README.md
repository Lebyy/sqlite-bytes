# sqlite-bytes demo

A static page that reads a SQLite database file in the browser — no WebAssembly, no
build step, no dependencies, no CDN.

![Screenshot of the sqlite-bytes demo: a table list on the left, the selected table's column chips, a "filter (not SQL)" box, and a rows table](screenshot.png)

## Run it

```sh
python3 -m http.server -d . 8000   # from the repo root, then open http://localhost:8000/demo/
```

Then drop a `.db` / `.sqlite` / `.sqlite3` file into the picker, or click **Try the
sample** to load `sample.db` (a 16 KB fixture made with sqlite3 3.54.0: a `books` table,
a `WITHOUT ROWID` `reading list`, and a 120-row `log` table that shows the 50-row cap).

A note on `file://`: most browsers refuse to `import` ES modules from a `file://` page,
so serve the repo root over HTTP (the one-liner above) rather than double-clicking
`index.html`.

## What it does

- lists every table with its column count and a `WITHOUT ROWID` marker;
- shows the selected table's **column names** as chips (parsed from `CREATE TABLE`);
- shows the **first 50 rows** in a table, with a `50-row cap` notice when there are more;
- a **filter (not SQL)** box: plain case-insensitive substring match across every column
  of the rows already loaded — no query language, no sorting, no expressions;
- a clear error panel (`role="alert"`) for files that are not SQLite, too short, or
  otherwise unreadable.

## What it does not do

- no SQL, no filtering beyond substring, no sorting, no aggregation;
- no writes;
- no UTF-16 databases;
- no secondary indexes; a `WITHOUT ROWID` table with no PRIMARY KEY cannot be read;
- virtual tables list their name but show no columns.

The reader is `../src/sqlite.mjs`; the page imports it directly. The limits card on the
page says the same thing, so the gaps stay visible to whoever opens it.
