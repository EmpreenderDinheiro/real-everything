/** A small, tolerant reader of SQL schema statements: names and types only. Anything it does not know it steps over. */

export interface Column {
  name: string;
  type: string;
}

export type Statement =
  /** `incomplete`: part of the column list is computed, so columns may be missing. */
  | { kind: "create-table"; table: string; columns: Column[]; incomplete?: true }
  | { kind: "virtual-table"; table: string; module: string; columns: Column[]; incomplete?: true }
  | { kind: "drop-table"; table: string }
  | { kind: "create-index"; index: string; table: string; columns: string[]; unique: boolean }
  | { kind: "alter-table"; table: string; change: "add-column" | "drop-column" | "rename-column" | "rename-table"; column: Column | null; to: string | null }
  | { kind: "user-version"; version: number };

interface Token {
  text: string;
  /** A bare word can be a keyword; quoted names and punctuation cannot. */
  type: "word" | "name" | "string" | "punctuation" | "gap";
}

/** As in SQLite, any non-ASCII character can be part of a word. `\u0000` marks a part only known at run time. */
const TOKEN = /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|\s+|("(?:[^"]|"")*"?|`(?:[^`]|``)*`?|\[[^\]]*\]?)|('(?:[^']|'')*'?)|(\u0000)|([A-Za-z0-9_$\u0080-\u{10ffff}]+)|([\s\S])/gu;

export function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  for (const [, quoted, string, gap, word, other] of sql.matchAll(TOKEN)) {
    if (quoted !== undefined) tokens.push({ text: quoted.slice(1, -1), type: "name" });
    else if (string !== undefined) tokens.push({ text: string.slice(1, -1), type: "string" });
    else if (gap !== undefined) tokens.push({ text: "{…}", type: "gap" });
    else if (word !== undefined) tokens.push({ text: word, type: "word" });
    else if (other !== undefined) tokens.push({ text: other, type: "punctuation" });
  }
  return tokens;
}

const CONSTRAINT = /^(?:primary|not|null|unique|check|default|collate|references|constraint|generated|as|on|deferrable|autoincrement)$/i;
const TABLE_CONSTRAINT = /^(?:primary|foreign|unique|check|constraint)$/i;

class Cursor {
  private readonly tokens: readonly Token[];
  at: number;

  constructor(tokens: readonly Token[], at: number) {
    this.tokens = tokens;
    this.at = at;
  }

  peek(ahead = 0): Token | undefined {
    return this.tokens[this.at + ahead];
  }

  /** Consumes the word if it is next. */
  word(...words: string[]): boolean {
    const token = this.peek();
    if (token?.type !== "word" || !words.includes(token.text.toLowerCase())) return false;
    this.at += 1;
    return true;
  }

  punctuation(text: string): boolean {
    const token = this.peek();
    if (token?.type !== "punctuation" || token.text !== text) return false;
    this.at += 1;
    return true;
  }

  /** An identifier, without its schema prefix. Null when it is computed or missing. */
  name(): string | null {
    for (;;) {
      const token = this.peek();
      if (!token || token.type === "punctuation" || token.type === "gap") return null;
      this.at += 1;
      // `users_{…}` is not the name of a table.
      if (this.peek()?.type === "gap") return null;
      if (!this.punctuation(".")) return token.text;
    }
  }

  /** The comma-separated parts of a parenthesised list; an unclosed list ends with the text. */
  list(): Token[][] {
    if (!this.punctuation("(")) return [];
    const parts: Token[][] = [[]];
    let depth = 0;
    while (this.at < this.tokens.length) {
      const token = this.tokens[this.at++] as Token;
      const mark = token.type === "punctuation" ? token.text : "";
      if (mark === "(") depth += 1;
      else if (mark === ")" && depth-- === 0) break;
      if (mark === "," && depth === 0) parts.push([]);
      else (parts.at(-1) as Token[]).push(token);
    }
    return parts.filter((part) => part.length > 0);
  }
}

function column(tokens: readonly Token[]): Column | null {
  const [first, ...rest] = tokens;
  if (!first || first.type === "punctuation" || first.type === "gap" || rest[0]?.type === "gap") return null;
  if (first.type === "word" && TABLE_CONSTRAINT.test(first.text)) return null;
  // SQLite allows the type itself to be quoted.
  const quoted = rest[0]?.type === "name" || rest[0]?.type === "string" ? rest[0].text : null;
  let type = quoted ?? "";
  let depth = 0;
  for (const token of quoted === null ? rest : rest.slice(1)) {
    if (depth === 0 && (token.type === "string" || token.type === "name" || (token.type === "word" && CONSTRAINT.test(token.text)))) break;
    if (token.text === "(") depth += 1;
    else if (token.text === ")") depth -= 1;
    else if (token.text === ";" || type.length > 60) break;
    type += token.type === "punctuation" || type.endsWith("(") || type.endsWith(",") || type === "" ? token.text : ` ${token.text}`;
  }
  return { name: first.text, type };
}

function create(cursor: Cursor): Statement | null {
  cursor.word("temp", "temporary");
  const unique = cursor.word("unique");
  const virtual = cursor.word("virtual");
  const what = cursor.word("table") ? "table" : cursor.word("index") ? "index" : null;
  if (!what) return null;
  if (cursor.word("if")) {
    cursor.word("not");
    cursor.word("exists");
  }
  const name = cursor.name();
  if (name === null) return null;
  if (what === "index") {
    if (!cursor.word("on")) return null;
    const table = cursor.name();
    if (table === null) return null;
    const columns = cursor.list().map(indexedColumn);
    return { kind: "create-index", index: name, table, columns, unique };
  }
  if (virtual) {
    if (!cursor.word("using")) return null;
    const module = cursor.name();
    if (module === null) return null;
    // Arguments with `=` configure the module; the others are columns.
    const parts = cursor.list();
    const columns = parts
      .filter((part) => !part.some((token) => token.text === "=") && /^(?:fts\d|rtree|rtree_i32)$/i.test(module))
      // rtree marks an auxiliary column with `+`.
      .map((part) => (part[0]?.text === "+" ? part[1] : part[0]))
      .filter((token): token is Token => token !== undefined && token.type !== "gap")
      .map((token) => ({ name: token.text, type: "" }));
    return { kind: "virtual-table", table: name, module, columns, ...computed(parts) };
  }
  if (cursor.peek()?.text !== "(") {
    // "Create table users as needed" is prose; AS must be followed by a query.
    return cursor.word("as") && cursor.word("select", "with", "values") ? { kind: "create-table", table: name, columns: [] } : null;
  }
  const parts = cursor.list();
  return { kind: "create-table", table: name, columns: parts.map(column).filter((item): item is Column => item !== null), ...computed(parts) };
}

const computed = (parts: readonly Token[][]): { incomplete?: true } => (parts.some((part) => part.some((token) => token.type === "gap")) ? { incomplete: true } : {});

/** A plain column, possibly with COLLATE and a direction; anything else is an expression. */
function indexedColumn(part: readonly Token[]): string {
  const [first, ...rest] = part;
  if (rest[0]?.type === "word" && rest[0].text.toLowerCase() === "collate") rest.splice(0, 2);
  if (rest[0]?.type === "word" && /^(?:asc|desc)$/i.test(rest[0].text)) rest.shift();
  return first && first.type !== "punctuation" && first.type !== "gap" && rest.length === 0 ? first.text : "(expression)";
}

function drop(cursor: Cursor): Statement | null {
  if (!cursor.word("table")) return null;
  if (cursor.word("if")) cursor.word("exists");
  const table = cursor.name();
  return table === null || (cursor.peek() !== undefined && cursor.peek()?.text !== ";") ? null : { kind: "drop-table", table };
}

function alter(cursor: Cursor): Statement | null {
  if (!cursor.word("table")) return null;
  if (cursor.word("if")) cursor.word("exists");
  const table = cursor.name();
  if (table === null) return null;
  const rest = (): Token[] => {
    const tokens: Token[] = [];
    for (let token = cursor.peek(); token && token.text !== ";" && tokens.length < 100; token = cursor.peek()) {
      tokens.push(token);
      cursor.at += 1;
    }
    return tokens;
  };
  if (cursor.word("add")) {
    cursor.word("column");
    if (cursor.word("if")) {
      cursor.word("not");
      cursor.word("exists");
    }
    const added = column(rest());
    return added && { kind: "alter-table", table, change: "add-column", column: added, to: null };
  }
  if (cursor.word("drop")) {
    cursor.word("column");
    const dropped = cursor.name();
    return dropped === null ? null : { kind: "alter-table", table, change: "drop-column", column: { name: dropped, type: "" }, to: null };
  }
  if (cursor.word("rename")) {
    if (cursor.word("to")) {
      const to = cursor.name();
      return to === null ? null : { kind: "alter-table", table, change: "rename-table", column: null, to };
    }
    cursor.word("column");
    const from = cursor.name();
    cursor.word("to");
    const to = cursor.name();
    return from === null || to === null ? null : { kind: "alter-table", table, change: "rename-column", column: { name: from, type: "" }, to };
  }
  return null;
}

/** Every schema statement in a piece of text. */
export function readDdl(sql: string): Statement[] {
  const tokens = tokenize(sql);
  const result: Statement[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] as Token;
    // A statement starts the text or follows a semicolon, possibly after a computed prefix; elsewhere these are words in a sentence.
    const before = tokens[index - 1]?.type === "gap" ? index - 2 : index - 1;
    if (token.type !== "word" || (before >= 0 && tokens[before]?.text !== ";")) continue;
    const word = token.text.toLowerCase();
    const cursor = new Cursor(tokens, index + 1);
    let statement: Statement | null = null;
    if (word === "create") statement = create(cursor);
    else if (word === "alter") statement = alter(cursor);
    else if (word === "drop") statement = drop(cursor);
    else if (word === "pragma" && cursor.name()?.toLowerCase() === "user_version" && cursor.punctuation("=")) {
      const version = Number(cursor.peek()?.text);
      if (Number.isInteger(version)) statement = { kind: "user-version", version };
    }
    if (statement) {
      result.push(statement);
      index = Math.max(index, cursor.at - 1);
    }
  }
  return result;
}
