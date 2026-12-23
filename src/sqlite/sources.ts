import { z } from "zod";
import { globToRegExp } from "../asar/operations.ts";
import { defineOperation } from "../core/operation.ts";
import { Tally, printable } from "../core/printable.ts";
import { withSource } from "../core/source.ts";
import { type Evidence, errorMessage } from "../core/types.ts";
import { type Node, type ParsedFile, isJavaScript, parseFile } from "../js/parse.ts";
import { calleeName, literalText, properties, traverse } from "../js/traverse.ts";
import { type Column, type Statement, readDdl } from "./ddl.ts";

const MAX_PARSE_BYTES = 48 * 1024 * 1024;
/** Worth parsing only if some of these appear in the text. */
const HINT = /\b(?:create\s+(?:(?:temp|temporary|unique|virtual)\s+)*(?:table|index)|(?:alter|drop)\s+table|user_version)\b|Table\b|EntitySchema|\.define\(/i;

interface Table {
  name: string;
  kind: "table" | "virtual";
  module: string | null;
  columns: Map<string, string>;
  declaredBy: string[];
  /** How many places declare it; above one, the columns are their union. */
  declarations: number;
  incomplete: boolean;
  /** Where the latest declaration is, to tell a drop that follows it from one that clears the way for it. */
  last: Position;
  renamedFrom: string | null;
  rebuiltFrom: string[];
  migrations: number[];
  evidence: Evidence[];
}

/** File number, offset and statement number: the order in which the code is written. */
type Position = readonly [number, number, number];
const after = (a: Position, b: Position): boolean => (a[0] - b[0] || a[1] - b[1] || a[2] - b[2]) > 0;

interface Facts {
  tables: Map<string, Table>;
  indexes: Tally<{ name: string; table: string; columns: string[]; unique: boolean }>;
  alterations: Tally<{ table: string; change: string; column: string | null; type: string | null; to: string | null; migration: number | null }>;
  userVersions: Tally<{ version: number }>;
  drops: Map<string, Position>;
  renames: { from: string; to: string }[];
}

const name = (value: string): string => printable(value, 120) ?? "[redacted]";

function declare(facts: Facts, table: string, by: string, columns: readonly Column[], evidence: Evidence, migration: number | null, position: Position, module: string | null = null, incomplete = false): void {
  const key = name(table);
  let row = facts.tables.get(key);
  if (!row) facts.tables.set(key, (row = { name: key, kind: module === null ? "table" : "virtual", module, columns: new Map(), declaredBy: [], declarations: 0, incomplete: false, last: position, renamedFrom: null, rebuiltFrom: [], migrations: [], evidence: [] }));
  for (const column of columns) {
    const columnName = name(column.name);
    if (!row.columns.get(columnName)) row.columns.set(columnName, column.type === "" ? "" : name(column.type));
  }
  row.declarations += 1;
  row.incomplete ||= incomplete;
  if (after(position, row.last)) row.last = position;
  if (!row.declaredBy.includes(by)) row.declaredBy.push(by);
  if (migration !== null && !row.migrations.includes(migration)) row.migrations.push(migration);
  if (row.evidence.length < 5) row.evidence.push(evidence);
}

function add(facts: Facts, statement: Statement, evidence: Evidence, migration: number | null, position: Position): void {
  switch (statement.kind) {
    case "create-table":
      declare(facts, statement.table, "sql", statement.columns, evidence, migration, position, null, statement.incomplete);
      break;
    case "virtual-table":
      declare(facts, statement.table, "sql", statement.columns, evidence, migration, position, name(statement.module), statement.incomplete);
      break;
    case "create-index": {
      const row = { name: name(statement.index), table: name(statement.table), columns: statement.columns.map(name), unique: statement.unique };
      facts.indexes.add(`${row.name}\n${row.table}\n${row.columns.join()}`, row, evidence);
      break;
    }
    case "drop-table":
      facts.drops.set(name(statement.table), position);
      break;
    case "alter-table": {
      if (statement.change === "rename-table" && statement.to !== null) facts.renames.push({ from: name(statement.table), to: name(statement.to) });
      const row = {
        table: name(statement.table),
        change: statement.change,
        column: statement.column && name(statement.column.name),
        type: statement.column?.type ? name(statement.column.type) : null,
        to: statement.to === null ? null : name(statement.to),
        migration,
      };
      facts.alterations.add(JSON.stringify(row), row, evidence);
      break;
    }
    case "user-version":
      facts.userVersions.add(String(statement.version), { version: statement.version }, evidence);
      break;
  }
}

const numberOf = (node: Node | null | undefined): number | null => (node?.type === "Literal" && typeof node.value === "number" && Number.isInteger(node.value) ? node.value : null);

/** Read once per object: a large literal around many statements would otherwise be read for each of them. */
const versions = new WeakMap<Node, number | null>();

function versionOf(node: Node): number | null {
  let version = versions.get(node);
  if (version === undefined) {
    const values = properties(node);
    const found = numberOf(values.get("version") ?? values.get("toVersion") ?? values.get("id"));
    version = ["up", "sql", "statements", "migrate", "queries", "run", "upgrade"].some((key) => values.has(key)) ? found : null;
    versions.set(node, version);
  }
  return version;
}

/** The migration a statement belongs to, when its surroundings say so with a literal number. */
function migrationOf(node: Node, ancestors: readonly Node[]): number | null {
  // Bounded: a long chain of operators nests once per term.
  for (let index = ancestors.length - 1; index >= Math.max(0, ancestors.length - 100); index -= 1) {
    const ancestor = ancestors[index] as Node;
    if (ancestor.type === "ObjectExpression") {
      const version = versionOf(ancestor);
      if (version !== null) return version;
    } else if (ancestor.type === "IfStatement" && ancestor.consequent === (ancestors[index + 1] ?? node) && ancestor.test.type === "BinaryExpression" && /^<=?$/.test(ancestor.test.operator)) {
      // `if (version < 3)` runs the statements that bring the schema to 3; its else branch does not.
      const limit = numberOf(ancestor.test.right);
      const { left } = ancestor.test;
      const tested = left.type === "Identifier" ? left.name : left.type === "MemberExpression" && left.property.type === "Identifier" ? left.property.name : "";
      if (limit !== null && /version/i.test(tested)) return ancestor.test.operator === "<" ? limit : limit + 1;
    }
  }
  return null;
}

/** The throwaway names that rebuild and backup migrations use. */
const TEMPORARY = /^(?:_+(?:new|old|tmp|temp)_|(?:new|old|tmp|temp)_|_)|_(?:new|old|tmp|temp|backup)$/i;

/** Applies renames: a helper table of a rebuild is folded into the table it becomes, not listed beside it. */
function applyRenames(facts: Facts): void {
  for (const { from, to } of facts.renames) {
    const source = facts.tables.get(from);
    // Renaming a table away to a backup name says nothing about the table that keeps its own.
    if (!source || from === to || TEMPORARY.test(to)) continue;
    facts.tables.delete(from);
    const target = facts.tables.get(to);
    const helper = TEMPORARY.test(from);
    if (!target) {
      facts.tables.set(to, { ...source, name: to, renamedFrom: helper ? null : from, rebuiltFrom: helper ? [from] : [] });
      continue;
    }
    for (const [column, type] of source.columns) if (!target.columns.get(column)) target.columns.set(column, type);
    target.declarations += source.declarations;
    target.incomplete ||= source.incomplete;
    if (after(source.last, target.last)) target.last = source.last;
    (helper ? target.rebuiltFrom : (target.declaredBy)).push(helper ? from : "rename");
    for (const migration of source.migrations) if (!target.migrations.includes(migration)) target.migrations.push(migration);
    target.evidence = [...target.evidence, ...source.evidence].slice(0, 5);
  }
}

/** `text("user_name").notNull().primaryKey()` is a `text` column named user_name. */
function builderColumn(key: string, value: Node): Column | null {
  let node: Node = value;
  for (let hops = 0; hops < 30 && node.type === "CallExpression"; hops += 1) {
    if (node.callee.type === "MemberExpression" && node.callee.object.type === "CallExpression") {
      node = node.callee.object;
      continue;
    }
    const type = calleeName(node.callee);
    if (type === null) return null;
    return { name: literalText(node.arguments[0] as Node) ?? key, type };
  }
  return null;
}

/** `{ type: DataTypes.STRING }` or `{ type: "text" }`. */
function objectColumn(key: string, value: Node): Column {
  const type = value.type === "ObjectExpression" ? properties(value).get("type") : value;
  return { name: key, type: literalText(type) ?? (type?.type === "MemberExpression" && type.property.type === "Identifier" ? type.property.name : "") };
}

const KNEX_TYPES = /^(?:increments|bigIncrements|integer|bigInteger|tinyint|smallint|string|text|boolean|date|dateTime|datetime|time|timestamp|float|double|decimal|binary|json|jsonb|uuid|enum|enu|specificType)$/;

function builders(facts: Facts, node: Node & { type: "CallExpression" }, evidence: Evidence, migration: () => number | null, position: Position): void {
  const callee = calleeName(node.callee);
  const [first, second] = node.arguments as Node[];
  if (callee === null || !first) return;
  if (/^(?:sqliteTable|pgTable|mysqlTable)$/.test(callee) && second?.type === "ObjectExpression") {
    const table = literalText(first);
    if (table === null) return;
    const columns = [...properties(second)].map(([key, value]) => builderColumn(key, value) ?? { name: key, type: "" });
    declare(facts, table, "drizzle-like builder", columns, evidence, migration(), position);
  } else if ((callee === "createTable" || callee === "createTableIfNotExists" || callee === "define" || callee === "alterTable") && second) {
    const table = literalText(first);
    if (table === null || !/^[\w.-]{1,120}$/.test(table)) return;
    if (second.type === "ObjectExpression") {
      const columns = [...properties(second)].map(([key, value]) => objectColumn(key, value));
      // `define` is a common name; a model has columns that say their type.
      if (columns.length > 0 && (callee !== "define" || columns.every((column) => column.type !== ""))) declare(facts, table, "object schema", columns, evidence, migration(), position);
    } else if (callee !== "define" && (second.type === "FunctionExpression" || second.type === "ArrowFunctionExpression")) {
      const parameter = second.params[0];
      if (parameter?.type !== "Identifier") return;
      const columns: Column[] = [];
      traverse(second.body as Node, (inner) => {
        if (inner.type !== "CallExpression" || inner.callee.type !== "MemberExpression") return;
        const { object, property } = inner.callee;
        const column = literalText(inner.arguments[0] as Node);
        if (object.type === "Identifier" && object.name === parameter.name && property.type === "Identifier" && KNEX_TYPES.test(property.name) && column !== null) columns.push({ name: column, type: property.name });
      });
      if (columns.length > 0) declare(facts, table, "knex-like builder", columns, evidence, migration(), position);
    }
  }
}

function entitySchema(facts: Facts, node: Node & { type: "NewExpression" }, evidence: Evidence, migration: () => number | null, position: Position): void {
  const [first] = node.arguments as Node[];
  if (calleeName(node.callee) !== "EntitySchema" || first?.type !== "ObjectExpression") return;
  const values = properties(first);
  const table = literalText(values.get("tableName") ?? values.get("name"));
  const columns = values.get("columns");
  if (table !== null && columns?.type === "ObjectExpression") declare(facts, table, "typeorm-like entity", [...properties(columns)].map(([key, value]) => objectColumn(key, value)), evidence, migration(), position);
}

function analyse(facts: Facts, parsed: ParsedFile, file: number): void {
  traverse(parsed.ast, (node, ancestors) => {
    const parent = ancestors.at(-1);
    // Looked up only once something matched.
    const migration = (): number | null => migrationOf(node, ancestors);
    if (node.type === "CallExpression") builders(facts, node, parsed.at(node.start), migration, [file, node.start, 0]);
    else if (node.type === "NewExpression") entitySchema(facts, node, parsed.at(node.start), migration, [file, node.start, 0]);
    if (node.type !== "Literal" && node.type !== "TemplateLiteral" && node.type !== "BinaryExpression") return;
    // A concatenation is read once, from its outermost node.
    if (parent?.type === "BinaryExpression" && parent.operator === "+") return;
    const text = literalText(node);
    if (text === null || text.length < 10 || !/create|alter|drop|user_version/i.test(text)) return;
    const statements = readDdl(text);
    if (statements.length === 0) return;
    const found = migration();
    statements.forEach((statement, index) => add(facts, statement, parsed.at(node.start), found, [file, node.start, index]));
  });
}

export const sqliteSources = defineOperation({
  name: "sqlite.sources",
  title: "Find database schema declared in JavaScript",
  description: "Finds the database schema an application declares in its JavaScript: CREATE and ALTER TABLE statements in strings, user_version migrations and table builders with literal names. Returns table and column names and types, never SQL text. No database is opened.",
  input: {
    target: z.string().min(1).describe("Path to an .asar archive, an installed Electron application or a directory of JavaScript files"),
    glob: z.string().optional().describe("Only files whose path matches this glob"),
    include_node_modules: z.boolean().default(false).describe("Also read files under node_modules"),
  },
  positional: ["target"],
  run: async (input, { policy }) =>
    withSource(policy, input.target, async (source) => {
      const pattern = input.glob === undefined ? null : globToRegExp(input.glob);
      const matching = source.files.filter((entry) => isJavaScript(entry.path) && (pattern?.test(entry.path) ?? true));
      const selected = matching.filter((entry) => input.include_node_modules || !/(?:^|\/)node_modules\//.test(entry.path));
      const limitations = [...source.problems];
      const facts: Facts = { tables: new Map(), indexes: new Tally(), alterations: new Tally(), userVersions: new Tally(), drops: new Map(), renames: [] };
      let parsedFiles = 0;
      for (const entry of selected) {
        if (entry.size > MAX_PARSE_BYTES) {
          limitations.push(`Not analysed, larger than ${MAX_PARSE_BYTES} bytes: ${entry.path}`);
          continue;
        }
        try {
          const code = await source.readText(entry.path);
          if (!HINT.test(code)) continue;
          parsedFiles += 1;
          analyse(facts, parseFile(entry.path, code), parsedFiles);
        } catch (error) {
          limitations.push(`Not analysed, could not read or parse ${entry.path}: ${errorMessage(error).slice(0, 120)}`);
        }
      }
      applyRenames(facts);
      if (matching.length > selected.length) limitations.push(`${matching.length - selected.length} JavaScript files under node_modules were not read; set include_node_modules to read them.`);
      limitations.push(
        "Only literal SQL and builder calls under their usual names are read; computed names, SQL assembled at run time, .sql files and builders renamed by minification are missed.",
        "This is what the code declares, which can differ from any database on disk.",
      );
      return {
        data: {
          files: { searched: selected.length, parsed: parsedFiles },
          tables: [...facts.tables.values()]
            .sort((a, b) => (a.name < b.name ? -1 : 1))
            .map(({ columns, migrations, module, incomplete, last, renamedFrom, rebuiltFrom, ...table }) => ({
              ...table,
              ...(incomplete ? { incomplete: true } : {}),
              ...(renamedFrom === null ? {} : { renamedFrom }),
              ...(rebuiltFrom.length > 0 ? { rebuiltFrom } : {}),
              // Dropped when a DROP is written after the last declaration and no rebuild brings the name back.
              ...(rebuiltFrom.length === 0 && facts.drops.has(table.name) && after(facts.drops.get(table.name) as Position, last) ? { dropped: true } : {}),
              ...(module === null ? {} : { module }),
              columns: [...columns].map(([column, type]) => ({ name: column, type })),
              migrations: migrations.sort((a, b) => a - b),
            })),
          indexes: facts.indexes.list(),
          alterations: facts.alterations.list(),
          userVersions: facts.userVersions.list(),
        },
        limitations,
      };
    }),
});
