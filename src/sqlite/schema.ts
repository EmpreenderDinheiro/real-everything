import { open, stat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { defineOperation } from "../core/operation.ts";
import { printable } from "../core/printable.ts";
import { type Policy, resolveReadable } from "../core/policy.ts";
import { RevError, errorMessage } from "../core/types.ts";
import { readDdl, tokenize } from "./ddl.ts";

const HEADER = Buffer.from("SQLite format 3\0", "latin1");

/** immutable=1 already refuses writes; readOnly says so again should the URI ever change. */
export const OPEN_OPTIONS = Object.freeze({ readOnly: true });

/** The tables a virtual table module keeps its data in, by the suffix it adds. */
const SHADOW_SUFFIXES = new Map([
  ["fts3", ["content", "segments", "segdir", "docsize", "stat"]],
  ["fts4", ["content", "segments", "segdir", "docsize", "stat"]],
  ["fts5", ["data", "idx", "content", "docsize", "config"]],
  ["rtree", ["node", "rowid", "parent"]],
  ["rtree_i32", ["node", "rowid", "parent"]],
  ["geopoly", ["node", "rowid", "parent"]],
]);

/** SQLite refuses a host in a URI, so a UNC path is written into the path part instead. */
export function databaseUrl(file: URL): URL {
  const url = file.host === "" ? new URL(file) : new URL(`file:////${file.host}${file.pathname}`);
  // immutable=1: no locks, journal, -wal or -shm files are made.
  url.search = "?immutable=1";
  return url;
}

/** A name from the file as it may be reported. */
const name = (value: unknown): string => printable(String(value), 120) ?? "[redacted]";

async function checkHeader(policy: Policy, target: string): Promise<{ file: string; bytes: number; walPresent: boolean }> {
  const file = await resolveReadable(policy, target);
  const info = await stat(file);
  if (!info.isFile()) throw new RevError("not_a_file", `Not a file: ${target}`);
  const handle = await open(file, "r");
  const header = Buffer.alloc(HEADER.length);
  try {
    await handle.read(header, 0, header.length, 0);
  } finally {
    await handle.close();
  }
  if (!header.equals(HEADER)) {
    throw new RevError("not_sqlite", `No SQLite header in ${target}. It is another kind of file, or an encrypted database (SQLCipher and similar encrypt the header too); it cannot be read without its key.`);
  }
  const walPresent = await stat(`${file}-wal`).then((wal) => wal.size > 0, () => false);
  return { file, bytes: info.size, walPresent };
}

function readSchema(database: DatabaseSync, limitations: string[]) {
  const all = (sql: string, ...values: string[]): Record<string, unknown>[] => database.prepare(sql).all(...values);
  const pragma = (which: "user_version" | "application_id" | "page_size"): number => Number(all(`PRAGMA ${which}`)[0]?.[which] ?? 0);
  // SQLite reads these columns as text whatever type was stored in them, so they are read the same way here. The SQL
  // of tables is used to tell what kind each is and what a virtual one declares; none of it is returned.
  const entries = all("SELECT CAST(type AS TEXT) AS type, CAST(name AS TEXT) AS name, CAST(tbl_name AS TEXT) AS tbl_name FROM sqlite_schema ORDER BY 1, 2");
  // Not pragma_table_list: it compiles every view, and nested views take exponential time. A pragma on a virtual table
  // connects it, which can compile the view it takes its content from. So pragmas run only on what is plainly an
  // ordinary table: one declared with `CREATE TABLE`.
  const ordinary = new Set<string>();
  const virtual = new Map<string, { module: string | null; columns: { name: string; type: string }[] }>();
  const shadows = new Set<string>();
  for (const row of all("SELECT CAST(name AS TEXT) AS name, CAST(sql AS TEXT) AS sql FROM sqlite_schema WHERE CAST(type AS TEXT) = 'table'")) {
    const table = String(row["name"]);
    const sql = String(row["sql"]);
    const [first, second] = tokenize(sql).filter((token) => token.type === "word").map((token) => token.text.toLowerCase());
    if (first === "create" && second === "table") ordinary.add(table);
    if (first !== "create" || second !== "virtual") continue;
    const statement = readDdl(sql)[0];
    const module = statement?.kind === "virtual-table" ? statement.module.toLowerCase() : null;
    virtual.set(table, { module, columns: statement?.kind === "virtual-table" ? statement.columns : [] });
    for (const suffix of SHADOW_SUFFIXES.get(module ?? "") ?? []) shadows.add(`${table}_${suffix}`);
  }
  if (virtual.size > 0) limitations.push("Virtual tables are not connected: their columns are those written in their declaration, and may be incomplete.");

  const rows = (table: string, what: string, sql: string): Record<string, unknown>[] => {
    try {
      return all(sql, table);
    } catch (error) {
      limitations.push(`Could not read the ${what} of ${name(table)}: ${printable(errorMessage(error), 120) ?? "unreadable"}`);
      return [];
    }
  };

  let unread = 0;
  const tables = entries
    .filter((entry) => entry["type"] === "table" && !String(entry["name"]).startsWith("sqlite_"))
    .map((entry) => {
      const table = String(entry["name"]);
      const declared = virtual.get(table);
      if (declared) {
        const { module, columns } = declared;
        return { name: name(table), kind: "virtual", ...(module === null ? {} : { module: name(module) }), columns: columns.map((column) => ({ name: name(column.name), type: column.type })), indexes: [], foreignKeys: [] };
      }
      if (!ordinary.has(table)) {
        unread += 1;
        return { name: name(table), kind: "unknown", columns: [], indexes: [], foreignKeys: [] };
      }
      return {
        name: name(table),
        kind: shadows.has(table) ? "shadow" : "table",
        columns: rows(table, "columns", "SELECT name, type, \"notnull\", pk, hidden, dflt_value IS NOT NULL AS has_default FROM pragma_table_xinfo(?)").map((column) => ({
          name: name(column["name"]),
          type: name(column["type"]),
          notNull: column["notnull"] === 1,
          primaryKey: Number(column["pk"]),
          hasDefault: column["has_default"] === 1,
          ...(column["hidden"] === 2 || column["hidden"] === 3 ? { generated: true } : column["hidden"] === 1 ? { hidden: true } : {}),
        })),
        indexes: rows(table, "indexes", "SELECT name, \"unique\", origin, partial FROM pragma_index_list(?)").map((index) => ({
          name: name(index["name"]),
          unique: index["unique"] === 1,
          origin: index["origin"] === "pk" ? "primary key" : index["origin"] === "u" ? "unique constraint" : "create index",
          partial: index["partial"] === 1,
          columns: rows(String(index["name"]), "index columns", "SELECT name FROM pragma_index_xinfo(?) WHERE key = 1 ORDER BY seqno").map((column) => (column["name"] === null ? "(expression)" : name(column["name"]))),
        })),
        foreignKeys: rows(table, "foreign keys", "SELECT id, seq, \"table\", \"from\", \"to\", on_update, on_delete FROM pragma_foreign_key_list(?)").map((key) => ({
          id: Number(key["id"]),
          column: name(key["from"]),
          table: name(key["table"]),
          references: key["to"] === null ? null : name(key["to"]),
          onUpdate: String(key["on_update"]),
          onDelete: String(key["on_delete"]),
        })),
      };
    });

  if (unread > 0) limitations.push(`${unread} tables are listed as unknown, without columns or indexes: their declaration does not start with CREATE TABLE or CREATE VIRTUAL TABLE.`);

  return {
    userVersion: pragma("user_version"),
    applicationId: pragma("application_id"),
    pageSize: pragma("page_size"),
    tables,
    views: entries.filter((entry) => entry["type"] === "view").map((entry) => ({ name: name(entry["name"]) })),
    triggers: entries.filter((entry) => entry["type"] === "trigger").map((entry) => ({ name: name(entry["name"]), table: name(entry["tbl_name"]) })),
  };
}

export const sqliteSchema = defineOperation({
  name: "sqlite.schema",
  title: "Read the structure of an SQLite database",
  description: "Lists tables, columns, indexes, foreign keys, virtual tables and the names of views and triggers of an SQLite file. Never reads rows, counts them or returns SQL text, and leaves the file and its directory untouched.",
  input: { target: z.string().min(1).describe("Path to an SQLite database file") },
  positional: ["target"],
  run: async (input, { policy }) => {
    const { file, bytes, walPresent } = await checkHeader(policy, input.target);
    const location = databaseUrl(pathToFileURL(file));
    const limitations = [
      walPresent
        ? "A write-ahead log is present and was not read: schema changes not yet checkpointed into the database are missing."
        : "The file was read on its own, ignoring any journal or write-ahead log; a database in use may be mid-change.",
    ];
    let database: DatabaseSync | null = null;
    try {
      database = new DatabaseSync(location, OPEN_OPTIONS);
      return { data: { file: { path: file, bytes }, ...readSchema(database, limitations) }, limitations };
    } catch (error) {
      if (error instanceof RevError) throw error;
      throw new RevError("unreadable", `SQLite could not read ${input.target}: ${printable(errorMessage(error), 160) ?? "unreadable"}`);
    } finally {
      database?.close();
    }
  },
});
