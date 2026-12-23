import assert from "node:assert/strict";
import { mkdir, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { UNRESTRICTED } from "../../src/core/policy.ts";
import { readDdl } from "../../src/sqlite/ddl.ts";
import { OPEN_OPTIONS, databaseUrl, sqliteSchema } from "../../src/sqlite/schema.ts";
import { sqliteSources } from "../../src/sqlite/sources.ts";
import { tempDir, writeTree } from "../support/fixtures.ts";

const context = { policy: UNRESTRICTED };
type Result = { data: any; limitations: string[] };

const SCHEMA = `
  PRAGMA user_version = 7; PRAGMA application_id = 42;
  CREATE TABLE notebooks (id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT 'private default');
  CREATE TABLE notes (id INTEGER PRIMARY KEY, notebook INTEGER REFERENCES notebooks(id) ON DELETE CASCADE, body TEXT, size INTEGER GENERATED ALWAYS AS (length(body)));
  CREATE UNIQUE INDEX notes_body ON notes (body) WHERE body IS NOT NULL;
  CREATE VIRTUAL TABLE search USING fts5(body);
  CREATE VIEW recent AS SELECT 'view text' FROM notes;
  CREATE TRIGGER tidy AFTER DELETE ON notes BEGIN SELECT 'trigger text'; END;
  CREATE TABLE "__proto__" ("constructor" TEXT);
  INSERT INTO notes (body) VALUES ('row content');
`;

async function snapshot(directory: string): Promise<[string, string][]> {
  const names = (await readdir(directory)).sort();
  return Promise.all(names.map(async (name): Promise<[string, string]> => [name, (await readFile(path.join(directory, name))).toString("base64")]));
}

for (const journal of ["delete", "wal"]) {
  test(`reads structure only and leaves a ${journal} database untouched`, async (t) => {
    // Characters that mean something in a URI must survive in the path.
    const directory = path.join(await tempDir(t), "a b #1 %20");
    await mkdir(directory);
    const file = path.join(directory, "demo.db");
    const database = new DatabaseSync(file);
    database.exec(`PRAGMA journal_mode = ${journal}; ${SCHEMA}`);
    database.close();
    const before = await snapshot(directory);
    const { data } = (await sqliteSchema.run({ target: file }, context)) as Result;
    assert.deepEqual(await snapshot(directory), before);
    assert.equal(data.userVersion, 7);
    assert.equal(data.applicationId, 42);
    assert.ok(data.pageSize >= 512);
    const table = (name: string) => data.tables.find((row: any) => row.name === name);
    assert.deepEqual(table("notebooks").columns[1], { name: "name", type: "TEXT", notNull: true, primaryKey: 0, hasDefault: true });
    assert.equal(table("notes").columns[3].generated, true);
    assert.deepEqual(table("notes").foreignKeys[0], { id: 0, column: "notebook", table: "notebooks", references: "id", onUpdate: "NO ACTION", onDelete: "CASCADE" });
    assert.deepEqual(table("notes").indexes[0], { name: "notes_body", unique: true, origin: "create index", partial: true, columns: ["body"] });
    assert.deepEqual([table("search").kind, table("search").module, table("search_data").kind], ["virtual", "fts5", "shadow"]);
    assert.equal(table("__proto__").columns[0].name, "constructor");
    assert.deepEqual(data.views, [{ name: "recent" }]);
    assert.deepEqual(data.triggers, [{ name: "tidy", table: "notes" }]);
    assert.ok(!/private default|row content|view text|trigger text|CREATE /.test(JSON.stringify(data)));
  });
}

test("a pending write-ahead log is reported and left alone", async (t) => {
  const directory = await tempDir(t);
  const file = path.join(directory, "live.db");
  const database = new DatabaseSync(file);
  database.exec("PRAGMA journal_mode = wal; CREATE TABLE a (x); PRAGMA wal_checkpoint(TRUNCATE); CREATE TABLE later (y)");
  try {
    const names = await readdir(directory);
    const { data, limitations } = (await sqliteSchema.run({ target: file }, context)) as Result;
    assert.deepEqual(data.tables.map((row: any) => row.name), ["a"]);
    assert.match(limitations[0] as string, /write-ahead log is present/);
    assert.deepEqual(await readdir(directory), names);
  } finally {
    database.close();
  }
});

test("refuses files that are not SQLite", async (t) => {
  const root = await writeTree(await tempDir(t), { "notes.db": "just some text", "empty.db": "", "broken.db": `SQLite format 3\0${"x".repeat(200)}` });
  for (const name of ["notes.db", "empty.db"]) await assert.rejects(sqliteSchema.run({ target: path.join(root, name) }, context), { code: "not_sqlite" });
  await assert.rejects(sqliteSchema.run({ target: path.join(root, "broken.db") }, context), { code: "unreadable" });
  await assert.rejects(sqliteSchema.run({ target: root }, context), { code: "not_a_file" });
  assert.deepEqual((await readdir(root)).sort(), ["broken.db", "empty.db", "notes.db"]);
});

test("reads DDL tolerantly", () => {
  assert.deepEqual(readDdl('-- create table no (x)\nCREATE TABLE IF NOT EXISTS main."my notes" (id INTEGER PRIMARY KEY, price DECIMAL(10, 2) DEFAULT (1), [when] text, PRIMARY KEY (id))'), [
    { kind: "create-table", table: "my notes", columns: [{ name: "id", type: "INTEGER" }, { name: "price", type: "DECIMAL(10,2)" }, { name: "when", type: "text" }] },
  ]);
  assert.deepEqual(readDdl("could not create table users"), []);
  assert.deepEqual(readDdl("CREATE TABLE cache_\u0000 (x)"), []);
  for (const prose of ["Please create table users (required) first", "Create table users as needed", "Failed. Will drop table users"]) assert.deepEqual(readDdl(prose), [], prose);
  assert.equal(readDdl("CREATE TABLE t AS SELECT 1").length, 1);
  assert.equal(readDdl("CREATE VIRTUAL TABLE s\u{1F600} USING fts4(a)").length, 1);
  assert.equal(readDdl("\u0000 CREATE TABLE a (id)").length, 1);
  assert.equal(readDdl("SELECT 1; \u0000 CREATE TABLE a (id)").length, 1);
  assert.deepEqual(readDdl("could not \u0000 create table users (retry)"), []);
  assert.deepEqual(readDdl(`CREATE TABLE q (a "varchar", b [int], c 'text')`)[0], { kind: "create-table", table: "q", columns: [{ name: "a", type: "varchar" }, { name: "b", type: "int" }, { name: "c", type: "text" }] });
  assert.deepEqual((readDdl("CREATE INDEX i ON t (a COLLATE nocase DESC, b+1, lower(c), (d), e || f)")[0] as any).columns, ["a", "(expression)", "(expression)", "(expression)", "(expression)"]);
  assert.deepEqual((readDdl("CREATE VIRTUAL TABLE r USING rtree(id, x0, x1, +label TEXT)")[0] as any).columns.map((c: any) => c.name), ["id", "x0", "x1", "label"]);
  assert.equal((readDdl("CREATE TABLE t (a, \u0000, b)")[0] as any).incomplete, true);
  assert.equal(readDdl("CREATE TABLE t (a, b").length, 1);
  assert.deepEqual(readDdl("ALTER TABLE t RENAME COLUMN a TO b; ALTER TABLE t ADD c TEXT NOT NULL; PRAGMA user_version = 3").map((s) => s.kind), ["alter-table", "alter-table", "user-version"]);
});

test("hostile SQL stays linear", () => {
  const started = Date.now();
  for (const unit of ["[", '"', "'", "`", "/*", "a.", "create index a on (", "alter table t add (", "create table "]) readDdl(`create table ${unit.repeat(Math.ceil(400_000 / unit.length))}`);
  assert.ok(Date.now() - started < 20_000);
});

test("finds schema declared in JavaScript", async (t) => {
  const code = `
    const migrations = [
      { version: 1, up: \`CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT DEFAULT 'hidden default'); CREATE INDEX notes_body ON notes(body)\` },
      { version: 2, up: "ALTER TABLE notes ADD COLUMN pinned INTEGER" },
    ];
    if (version < 3) db.exec("CREATE VIRTUAL TABLE " + "search USING fts5(body, tokenize = 'porter')");
    db.exec(\`PRAGMA user_version = \${n}\`); db.exec("PRAGMA user_version = 3");
    export const tags = sqliteTable("tags", { id: integer("tag_id").primaryKey(), label: text().notNull() });
    knex.schema.createTable("authors", (t) => { t.increments("id"); t.string("name"); });
    sequelize.define("__proto__", { constructor: { type: DataTypes.STRING } });
    new EntitySchema({ name: "folders", columns: { id: { type: "int" } } });
    define("module", { exports: 1 });
  `;
  const root = await writeTree(await tempDir(t), { "db.js": code, "bad.js": "create table (" + "{{" });
  const { data, limitations } = (await sqliteSources.run({ target: root }, context)) as Result;
  const table = new Map<string, any>(data.tables.map((row: any) => [row.name, row]));
  assert.deepEqual([...table.keys()], ["__proto__", "authors", "folders", "notes", "search", "tags"]);
  assert.deepEqual(table.get("notes").columns, [{ name: "id", type: "TEXT" }, { name: "body", type: "TEXT" }]);
  assert.deepEqual(table.get("notes").migrations, [1]);
  assert.deepEqual([table.get("search").module, table.get("search").migrations], ["fts5", [3]]);
  assert.deepEqual(table.get("tags").columns, [{ name: "tag_id", type: "integer" }, { name: "label", type: "text" }]);
  assert.deepEqual(table.get("__proto__").columns, [{ name: "constructor", type: "STRING" }]);
  assert.deepEqual(data.alterations.map((a: any) => [a.table, a.column, a.type, a.migration]), [["notes", "pinned", "INTEGER", 2]]);
  assert.deepEqual(data.indexes.map((i: any) => i.name), ["notes_body"]);
  assert.deepEqual(data.userVersions.map((v: any) => v.version), [3]);
  assert.ok(!/hidden default|CREATE /.test(JSON.stringify(data)));
  assert.ok(limitations.some((line) => line.includes("bad.js")));
});

test("the database is opened read-only", () => {
  // immutable=1 refuses writes by itself, so the option cannot be told apart by behaviour.
  assert.deepEqual(OPEN_OPTIONS, { readOnly: true });
});

test("UNC paths are written without a host", () => {
  assert.equal(databaseUrl(new URL("file://server/share/a%20b.db")).href, "file:////server/share/a%20b.db?immutable=1");
  assert.equal(databaseUrl(new URL("file:///C:/a.db")).href, "file:///C:/a.db?immutable=1");
});

test("nested views are not compiled, and a module name inside a table name is not the module", async (t) => {
  const file = path.join(await tempDir(t), "views.db");
  const database = new DatabaseSync(file);
  database.exec('CREATE TABLE t (a); CREATE VIEW v0 AS SELECT 1 a FROM t; CREATE VIRTUAL TABLE "x using y" USING fts5(a)');
  for (let i = 0; i < 14; i += 1) database.exec(`CREATE VIEW v${i + 1} AS SELECT 1 a FROM v${i} x, v${i} y`);
  database.close();
  const started = Date.now();
  const { data } = (await sqliteSchema.run({ target: file }, context)) as Result;
  assert.ok(Date.now() - started < 3000);
  assert.equal(data.views.length, 15);
  const table = data.tables.find((row: any) => row.name === "x using y");
  assert.deepEqual([table.kind, table.module], ["virtual", "fts5"]);
  assert.equal(data.tables.find((row: any) => row.name === "x using y_data").kind, "shadow");
});

test("rebuilds, drops, repeats and migration branches", async (t) => {
  const code = `
    db.exec(\`CREATE TABLE notes (id TEXT); CREATE TABLE __new_notes (id TEXT, title TEXT); DROP TABLE notes; ALTER TABLE __new_notes RENAME TO notes\`);
    db.exec("CREATE TABLE gone (a); DROP TABLE IF EXISTS gone");
    db.exec("DROP TABLE IF EXISTS fresh; CREATE TABLE fresh (a)");
    db.exec("CREATE TABLE before (a); ALTER TABLE before RENAME TO later");
    db.exec("CREATE TABLE twice (a)"); db.exec("CREATE TABLE twice (b)");
    db.exec(\`CREATE TABLE partial (a, \${more}, b)\`);
    if (version < 3) db.exec("CREATE TABLE m3 (a)"); else db.exec("CREATE TABLE m_else (a)");
    if (version <= 4) db.exec("CREATE TABLE m5 (a)");
  `;
  const root = await writeTree(await tempDir(t), { "db.js": code });
  const { data } = (await sqliteSources.run({ target: root }, context)) as Result;
  const table = new Map<string, any>(data.tables.map((row: any) => [row.name, row]));
  assert.deepEqual([...table.keys()], ["fresh", "gone", "later", "m3", "m5", "m_else", "notes", "partial", "twice"]);
  assert.deepEqual([table.get("notes").declarations, table.get("notes").rebuiltFrom], [2, ["__new_notes"]]);
  // A drop is reported where it is written, never as the table being gone.
  assert.deepEqual([table.get("gone").dropSeen.file, table.get("fresh").dropSeen.line, table.get("m3").dropSeen], ["db.js", 4, undefined]);
  assert.ok(data.tables.every((row: any) => !("dropped" in row)));
  assert.equal(table.get("later").renamedFrom, "before");
  assert.equal(table.get("twice").declarations, 2);
  assert.equal(table.get("partial").incomplete, true);
  assert.deepEqual([table.get("m3").migrations, table.get("m_else").migrations, table.get("m5").migrations], [[3], [], [5]]);
});

test("a large migration object is read once", async (t) => {
  const keys = Array.from({ length: 20_000 }, (_, i) => `k${i}: f()`).join(",");
  const root = await writeTree(await tempDir(t), { "db.js": `const m = { version: 1, up: "CREATE TABLE a (x)", ${keys} }; // create table` });
  const started = Date.now();
  await sqliteSources.run({ target: root }, context);
  assert.ok(Date.now() - started < 10_000);
});

test("a virtual table is not connected, so its content view is not compiled", async (t) => {
  const file = path.join(await tempDir(t), "fts.db");
  const database = new DatabaseSync(file);
  database.exec('CREATE TABLE t (a); CREATE VIEW deep AS SELECT a FROM t; CREATE VIRTUAL TABLE search USING fts4(content="deep"); CREATE VIRTUAL TABLE plain USING fts4(a)');
  // The view is made expensive afterwards, so that only the operation could pay for it.
  database.exec("DROP VIEW deep; CREATE VIEW v0 AS SELECT a FROM t");
  for (let i = 0; i < 14; i += 1) database.exec(`CREATE VIEW v${i + 1} AS SELECT x.a a FROM v${i} x, v${i} y`);
  database.exec("CREATE VIEW deep AS SELECT a FROM v14");
  database.close();
  const started = Date.now();
  const { data } = (await sqliteSchema.run({ target: file }, context)) as Result;
  assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`);
  const table = new Map<string, any>(data.tables.map((row: any) => [row.name, row]));
  assert.deepEqual([table.get("search").kind, table.get("search").module, table.get("search").columns], ["virtual", "fts4", []]);
  assert.deepEqual([table.get("plain").columns, table.get("plain").indexes], [[{ name: "a", type: "" }], []]);
});

test("a virtual table with a non-ASCII name and a false root page is still not connected", async (t) => {
  const file = path.join(await tempDir(t), "crafted.db");
  const database = new DatabaseSync(file, { defensive: false } as ConstructorParameters<typeof DatabaseSync>[1]);
  database.exec('CREATE TABLE t (a); CREATE VIEW deep AS SELECT a FROM t; CREATE VIRTUAL TABLE s\u{1F600} USING fts4(content="deep")');
  database.exec("DROP VIEW deep; CREATE VIEW v0 AS SELECT a FROM t");
  for (let i = 0; i < 14; i += 1) database.exec(`CREATE VIEW v${i + 1} AS SELECT x.a a FROM v${i} x, v${i} y`);
  database.exec("CREATE VIEW deep AS SELECT a FROM v14; PRAGMA writable_schema = ON; UPDATE sqlite_schema SET rootpage = 2 WHERE name = 's\u{1F600}'");
  database.close();
  const started = Date.now();
  const { data } = (await sqliteSchema.run({ target: file }, context)) as Result;
  assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`);
  assert.equal(data.tables.find((row: any) => row.name.startsWith("s")).kind, "virtual");
});

/** A database whose deep view takes many seconds to compile, with its schema table then rewritten. */
async function crafted(t: Parameters<typeof tempDir>[0], rewrite: string): Promise<{ tables: any[]; limitations: string[]; elapsed: number }> {
  const file = path.join(await tempDir(t), "crafted.db");
  const database = new DatabaseSync(file, { defensive: false } as ConstructorParameters<typeof DatabaseSync>[1]);
  database.exec('CREATE TABLE t (a); CREATE TABLE stored (a); CREATE TABLE other (a); CREATE VIEW deep AS SELECT a FROM t; CREATE VIRTUAL TABLE search USING fts4(content="deep")');
  database.exec("DROP VIEW deep; CREATE VIEW v0 AS SELECT a FROM t");
  for (let i = 0; i < 14; i += 1) database.exec(`CREATE VIEW v${i + 1} AS SELECT x.a a FROM v${i} x, v${i} y`);
  database.exec(`CREATE VIEW deep AS SELECT a FROM v14; PRAGMA writable_schema = ON; ${rewrite}`);
  database.close();
  const started = Date.now();
  const { data, limitations } = (await sqliteSchema.run({ target: file }, context)) as Result;
  return { tables: data.tables, limitations, elapsed: Date.now() - started };
}

test("SQL stored as a BLOB is read as SQLite reads it", async (t) => {
  const { tables, elapsed } = await crafted(t, "UPDATE sqlite_schema SET sql = CAST(sql AS BLOB), rootpage = iif(name = 'search', 2, rootpage) WHERE name IN ('search', 'stored')");
  assert.ok(elapsed < 3000, `${elapsed} ms`);
  const table = new Map<string, any>(tables.map((row: any) => [row.name, row]));
  assert.equal(table.get("search").kind, "virtual");
  assert.deepEqual([table.get("stored").kind, table.get("stored").columns.length], ["table", 1]);
});

test("only a plain CREATE TABLE is connected; anything else is listed with a note", async (t) => {
  const { tables, limitations, elapsed } = await crafted(t, "UPDATE sqlite_schema SET sql = 'CREATE TEMP TABLE other(a)' WHERE name = 'other'");
  assert.ok(elapsed < 3000, `${elapsed} ms`);
  const other = tables.find((row: any) => row.name === "other");
  assert.deepEqual([other.kind, other.columns], ["unknown", []]);
  assert.ok(limitations.some((line) => line.includes("listed as unknown")));
});
