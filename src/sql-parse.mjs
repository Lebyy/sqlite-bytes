// Minimal SQL tokenizer + CREATE TABLE parser, enough to recover column
// names and the rowid alias from the SQL SQLite stores in sqlite_master.
// No SQL execution. Throws on anything it cannot read confidently.

export class SqlParseError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SqlParseError';
  }
}

const isIdentStart = (c) => /[A-Za-z_\u0080-\uffff]/.test(c);
const isIdentPart = (c) => /[A-Za-z0-9_$\u0080-\uffff]/.test(c);

/** Tokenize SQL into { type, value } with type: word | quoted | string | number | punct. */
export function tokenize(sql) {
  const tokens = [];
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (/\s/.test(c)) { i += 1; continue; }
    if (c === '-' && sql[i + 1] === '-') { while (i < sql.length && sql[i] !== '\n') i += 1; continue; }
    if (c === '/' && sql[i + 1] === '*') { i += 2; while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1; i += 2; continue; }
    if (c === '"' || c === '`' || c === '[') {
      const close = c === '[' ? ']' : c;
      let j = i + 1; let v = '';
      for (;;) {
        if (j >= sql.length) throw new SqlParseError('unterminated quoted identifier');
        if (sql[j] === close) {
          if (close !== ']' && sql[j + 1] === close) { v += close; j += 2; continue; }
          break;
        }
        v += sql[j]; j += 1;
      }
      tokens.push({ type: 'quoted', value: v });
      i = j + 1; continue;
    }
    if (c === "'") {
      let j = i + 1; let v = '';
      for (;;) {
        if (j >= sql.length) throw new SqlParseError('unterminated string literal');
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") { v += "'"; j += 2; continue; }
          break;
        }
        v += sql[j]; j += 1;
      }
      tokens.push({ type: 'string', value: v });
      i = j + 1; continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i;
      while (j < sql.length && /[0-9.eExXa-fA-F+-]/.test(sql[j])) {
        // stop at +/- unless it follows an exponent marker
        if ((sql[j] === '+' || sql[j] === '-') && !/[eE]/.test(sql[j - 1])) break;
        j += 1;
      }
      tokens.push({ type: 'number', value: sql.slice(i, j) });
      i = j; continue;
    }
    if (isIdentStart(c)) {
      let j = i + 1;
      while (j < sql.length && isIdentPart(sql[j])) j += 1;
      tokens.push({ type: 'word', value: sql.slice(i, j) });
      i = j; continue;
    }
    tokens.push({ type: 'punct', value: c });
    i += 1;
  }
  return tokens;
}

const isPunct = (t, v) => t && t.type === 'punct' && t.value === v;
const isWord = (t, v) => t && t.type === 'word' && t.value.toUpperCase() === v;
const isName = (t) => t && (t.type === 'word' || t.type === 'quoted' || t.type === 'string'); // SQLite allows 'name' as an identifier

// keywords that end a column's type name and begin a constraint
const COL_CONSTRAINT = new Set([
  'CONSTRAINT', 'PRIMARY', 'NOT', 'NULL', 'UNIQUE', 'CHECK', 'DEFAULT', 'COLLATE',
  'REFERENCES', 'GENERATED', 'AS',
]);
const TABLE_CONSTRAINT = new Set(['CONSTRAINT', 'PRIMARY', 'UNIQUE', 'CHECK', 'FOREIGN']);

/** Read a possibly-qualified name (a.b) and return its last part. */
function readName(tokens, pos) {
  if (!isName(tokens[pos])) throw new SqlParseError('expected an identifier');
  let name = tokens[pos].value;
  let i = pos + 1;
  while (isPunct(tokens[i], '.') && isName(tokens[i + 1])) { name = tokens[i + 1].value; i += 2; }
  return { name, next: i };
}

/** Skip a balanced parenthesised group starting at tokens[pos] === '('. */
function skipParens(tokens, pos) {
  if (!isPunct(tokens[pos], '(')) throw new SqlParseError('expected "("');
  let depth = 0;
  for (let i = pos; i < tokens.length; i += 1) {
    if (isPunct(tokens[i], '(')) depth += 1;
    else if (isPunct(tokens[i], ')')) { depth -= 1; if (depth === 0) return i + 1; }
  }
  throw new SqlParseError('unbalanced parentheses');
}

/** Split tokens on top-level commas (inside the CREATE TABLE parentheses). */
function splitTopLevel(tokens) {
  const parts = []; let cur = []; let depth = 0;
  for (const t of tokens) {
    if (isPunct(t, '(')) depth += 1;
    else if (isPunct(t, ')')) depth -= 1;
    if (isPunct(t, ',') && depth === 0) { parts.push(cur); cur = []; } else cur.push(t);
  }
  if (cur.length) parts.push(cur);
  return parts;
}

/** Parse the column list + table options from a CREATE TABLE statement. */
export function parseCreateTable(sql) {
  if (typeof sql !== 'string') throw new SqlParseError('no SQL text');
  const tokens = tokenize(sql);
  let i = 0;
  if (!isWord(tokens[i], 'CREATE')) throw new SqlParseError('not a CREATE statement');
  i += 1;
  if (isWord(tokens[i], 'TEMP') || isWord(tokens[i], 'TEMPORARY')) i += 1;
  if (!isWord(tokens[i], 'TABLE')) throw new SqlParseError('not a CREATE TABLE statement');
  i += 1;
  if (isWord(tokens[i], 'IF')) {
    if (!isWord(tokens[i + 1], 'NOT') || !isWord(tokens[i + 2], 'EXISTS')) throw new SqlParseError('bad IF NOT EXISTS');
    i += 3;
  }
  const { name: tableName, next } = readName(tokens, i);
  i = next;
  if (isPunct(tokens[i], '.')) { const r = readName(tokens, i + 1); i = r.next; } // schema.table
  if (!isPunct(tokens[i], '(')) throw new SqlParseError('CREATE TABLE without a column list');
  const open = i;
  const close = skipParens(tokens, open) - 1;
  const body = tokens.slice(open + 1, close);
  const tail = tokens.slice(close + 1);

  const columns = [];
  const tableConstraints = [];
  for (const part of splitTopLevel(body)) {
    if (part.length === 0) throw new SqlParseError('empty column definition');
    const first = part[0];
    if (first.type === 'word' && TABLE_CONSTRAINT.has(first.value.toUpperCase())) {
      tableConstraints.push(part);
    } else {
      columns.push(parseColumnDef(part));
    }
  }
  if (columns.length === 0) throw new SqlParseError('table has no columns');

  const withoutRowid = tail.some((t, k) => isWord(t, 'WITHOUT') && isWord(tail[k + 1], 'ROWID'));
  const strict = tail.some((t) => isWord(t, 'STRICT'));

  // table-level PRIMARY KEY (a, b) — not a rowid alias, but record it
  let tablePk = null;
  for (const tc of tableConstraints) {
    let p = 0;
    if (isWord(tc[p], 'CONSTRAINT')) { p += 2; }
    if (isWord(tc[p], 'PRIMARY') && isWord(tc[p + 1], 'KEY')) {
      if (!isPunct(tc[p + 2], '(')) throw new SqlParseError('PRIMARY KEY without a column list');
      const end = skipParens(tc, p + 2);
      tablePk = [];
      for (const item of splitTopLevel(tc.slice(p + 3, end - 1))) {
        if (!isName(item[0])) throw new SqlParseError('bad PRIMARY KEY column');
        tablePk.push(item[0].value);
      }
    }
  }

  // rowid alias: single column declared `INTEGER PRIMARY KEY` (column-level),
  // not `PRIMARY KEY DESC`, and the table is a rowid table.
  let rowidAlias = -1;
  if (!withoutRowid) {
    for (let c = 0; c < columns.length; c += 1) {
      if (columns[c].primaryKey && columns[c].type.toUpperCase() === 'INTEGER' && !columns[c].pkDesc) { rowidAlias = c; break; }
    }
  }

  return {
    name: tableName,
    columns: columns.map((c) => c.name),
    columnDefs: columns,
    tableConstraints,
    tablePk,
    rowidAlias,
    withoutRowid,
    strict,
  };
}

function parseColumnDef(part) {
  const first = part[0];
  if (!isName(first)) throw new SqlParseError(`expected a column name, got ${first.value}`);
  let i = 1;
  // type name: words (possibly multi-word) with optional (n[,m])
  const typeWords = [];
  while (i < part.length) {
    const t = part[i];
    if (t.type === 'word' && !COL_CONSTRAINT.has(t.value.toUpperCase())) { typeWords.push(t.value); i += 1; continue; }
    if (isPunct(t, '(') && typeWords.length > 0) { i = skipParens(part, i); continue; }
    break;
  }
  const type = typeWords.join(' ');
  const def = {
    name: first.value, type, primaryKey: false, pkDesc: false, notNull: false, unique: false, hasDefault: false,
  };
  // constraints
  while (i < part.length) {
    const t = part[i];
    if (isWord(t, 'CONSTRAINT')) { i += 2; continue; } // CONSTRAINT name <constraint>
    if (isWord(t, 'PRIMARY') && isWord(part[i + 1], 'KEY')) {
      def.primaryKey = true;
      i += 2;
      if (isWord(part[i], 'ASC')) i += 1;
      else if (isWord(part[i], 'DESC')) { def.pkDesc = true; i += 1; }
      if (isWord(part[i], 'AUTOINCREMENT')) i += 1;
      if (isWord(part[i], 'ON') && isWord(part[i + 1], 'CONFLICT')) i += 3;
      continue;
    }
    if (isWord(t, 'NOT') && isWord(part[i + 1], 'NULL')) { def.notNull = true; i += 2; continue; }
    if (isWord(t, 'NULL')) { i += 1; continue; }
    if (isWord(t, 'UNIQUE')) { def.unique = true; i += 1; continue; }
    if (isWord(t, 'CHECK')) { if (!isPunct(part[i + 1], '(')) throw new SqlParseError('CHECK without parentheses'); i = skipParens(part, i + 1); continue; }
    if (isWord(t, 'DEFAULT')) {
      def.hasDefault = true; i += 1;
      if (i >= part.length) throw new SqlParseError(`DEFAULT with no value on column ${def.name}`);
      if (isPunct(part[i], '(')) i = skipParens(part, i);
      else if (isPunct(part[i], '+') || isPunct(part[i], '-')) i += 2;
      else i += 1;
      continue;
    }
    if (isWord(t, 'COLLATE')) { i += 2; continue; }
    if (isWord(t, 'REFERENCES')) {
      i += 1;
      i = readName(part, i).next;
      if (isPunct(part[i], '(')) i = skipParens(part, i);
      while (i < part.length) {
        if (isWord(part[i], 'ON') && (isWord(part[i + 1], 'DELETE') || isWord(part[i + 1], 'UPDATE'))) {
          i += 2;
          if (isWord(part[i], 'SET') || isWord(part[i], 'NO')) i += 2;
          else i += 1;
          continue;
        }
        if (isWord(part[i], 'MATCH')) { i += 2; continue; }
        if (isWord(part[i], 'NOT') && isWord(part[i + 1], 'DEFERRABLE')) { i += 2; continue; }
        if (isWord(part[i], 'DEFERRABLE')) { i += 1; if (isWord(part[i], 'INITIALLY')) i += 2; continue; }
        break;
      }
      continue;
    }
    if (isWord(t, 'GENERATED') && isWord(part[i + 1], 'ALWAYS')) { i += 2; if (isWord(part[i], 'AS')) i += 1; if (isPunct(part[i], '(')) i = skipParens(part, i); if (isWord(part[i], 'STORED') || isWord(part[i], 'VIRTUAL')) i += 1; continue; }
    if (isWord(t, 'AS') && isPunct(part[i + 1], '(')) { i = skipParens(part, i + 1); if (isWord(part[i], 'STORED') || isWord(part[i], 'VIRTUAL')) i += 1; continue; }
    throw new SqlParseError(`unrecognised column constraint near "${t.value}" in "${def.name}"`);
  }
  return def;
}

/**
 * Parse a CREATE INDEX statement: name, table, indexed column expressions,
 * uniqueness, and an optional partial-index WHERE clause (kept as text).
 */
export function parseCreateIndex(sql) {
  if (typeof sql !== 'string') throw new SqlParseError('no index SQL text');
  const tokens = tokenize(sql);
  let i = 0;
  if (!isWord(tokens[i], 'CREATE')) throw new SqlParseError('not a CREATE statement');
  i += 1;
  let unique = false;
  if (isWord(tokens[i], 'UNIQUE')) { unique = true; i += 1; }
  if (!isWord(tokens[i], 'INDEX')) throw new SqlParseError('not a CREATE INDEX statement');
  i += 1;
  if (isWord(tokens[i], 'IF')) {
    if (!isWord(tokens[i + 1], 'NOT') || !isWord(tokens[i + 2], 'EXISTS')) throw new SqlParseError('bad IF NOT EXISTS');
    i += 3;
  }
  const { name, next } = readName(tokens, i);
  i = next;
  if (!isWord(tokens[i], 'ON')) throw new SqlParseError('CREATE INDEX without ON');
  i += 1;
  const tbl = readName(tokens, i);
  i = tbl.next;
  if (!isPunct(tokens[i], '(')) throw new SqlParseError('CREATE INDEX without a column list');
  const close = skipParens(tokens, i) - 1;
  const columns = [];
  const orders = [];
  const collations = [];
  for (const part of splitTopLevel(tokens.slice(i + 1, close))) {
    if (part.length === 0) throw new SqlParseError('empty index column');
    const order = part.some((t) => isWord(t, 'DESC')) ? -1 : 1;
    // COLLATE <name> may follow the column name (before or after ASC/DESC)
    let collation = 'BINARY';
    for (let k = 1; k < part.length - 1; k += 1) {
      if (isWord(part[k], 'COLLATE') && isName(part[k + 1])) collation = String(part[k + 1].value).toUpperCase();
    }
    if (isName(part[0]) && (part.length === 1 || isWord(part[1], 'COLLATE') || isWord(part[1], 'ASC') || isWord(part[1], 'DESC'))) {
      columns.push(part[0].value);
    } else {
      // expression index: keep the prefix text as a readable placeholder
      columns.push(part.map((t) => t.value).join(''));
    }
    orders.push(order);
    collations.push(collation);
  }
  let where = null;
  const w = tokens.slice(close + 1).findIndex((t) => isWord(t, 'WHERE'));
  if (w !== -1) {
    const rest = tokens.slice(close + 1 + w + 1);
    where = rest.map((t) => (t.type === 'string' ? `'${t.value}'` : t.value)).join(' ');
  }
  return { name, table: tbl.name, columns, orders, collations, unique, where };
}

/** Column lists for table-level / column-level UNIQUE constraints, for auto-indexes. */
export function uniqueConstraints(shape) {
  const out = [];
  if (!shape || !Array.isArray(shape.columnDefs)) return out;
  for (const c of shape.columnDefs) if (c.unique) out.push([c.name]);
  for (const tc of shape.tableConstraints) {
    let p = 0;
    if (isWord(tc[p], 'CONSTRAINT')) p += 2;
    if (isWord(tc[p], 'UNIQUE')) {
      if (!isPunct(tc[p + 1], '(')) throw new SqlParseError('UNIQUE without a column list');
      const end = skipParens(tc, p + 1);
      const cols = [];
      for (const item of splitTopLevel(tc.slice(p + 2, end - 1))) {
        if (!isName(item[0])) throw new SqlParseError('bad UNIQUE column');
        cols.push(item[0].value);
      }
      out.push(cols);
    }
  }
  return out;
}
