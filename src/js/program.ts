import path from "node:path";
import type { AppSource } from "../core/source.ts";
import { errorMessage } from "../core/types.ts";
import { type Node, type ParsedFile, childrenOf, parseFile } from "./parse.ts";
import { type Binding, type FunctionNode, type Held, type Scope, type ScopeTree, buildScopes, isFunctionNode, walk } from "./scope.ts";

export interface Module extends ParsedFile {
  scopes: ScopeTree;
  /** Exported name to the local name, or to another module for re-exports. */
  exports: Map<string, { local: string } | { source: string; name: string }>;
}

export interface Resolved {
  module: Module;
  binding: Binding;
}

/** Text that is only partly known: `null` marks each gap. */
export type StaticText = (string | null)[];

const MAX_HOPS = 24;
const MAX_STEPS = 500;
const MAX_TEXT = 8192;

/** What a module of a bundle exports when it only hands something on: a package, or another module by its id. */
interface External {
  module: Module;
  source?: string;
  alias?: string;
}

/** A bundler's module tables: what their ids hand on, and the functions that are their modules. */
interface ModuleTables {
  /** Every id of each file's own table. */
  own: Map<Module, Map<string, External | null>>;
  /** Ids handed on by any file, null where files disagree. */
  shared: Map<string, External | null>;
  modules: Set<Node>;
}

/** Files parsed together, so a name imported from another chunk can be followed to its definition. */
export class JsProgram {
  readonly modules: Map<string, Module>;
  readonly problems: string[];
  private tables: ModuleTables | null = null;

  constructor(modules: Iterable<Module>, problems: string[] = []) {
    this.modules = new Map([...modules].map((module) => [module.file, module]));
    this.problems = problems;
    this.shareMutations();
  }

  /** A write through an import or an alias changes the object at its origin too. */
  private shareMutations(): void {
    const pending: Resolved[] = [];
    for (const module of this.modules.values()) {
      for (const scope of new Set([module.scopes.root, ...module.scopes.byNode.values()])) {
        for (const binding of scope.bindings.values()) if (binding.mutated) pending.push({ module, binding });
      }
    }
    const seen = new Set<Binding>();
    const followed = new Set<Held>();
    for (let current = pending.pop(); current; current = pending.pop()) {
      const { module, binding } = current;
      if (seen.has(binding)) continue;
      seen.add(binding);
      binding.mutated = true;
      const { imported } = binding;
      for (const held of binding.aliases) {
        if (followed.has(held)) continue;
        followed.add(held);
        for (const name of held.names) {
          const origin = this.resolve(module, held.scope, name);
          if (origin) pending.push(origin);
        }
      }
      if (imported?.name === "*") {
        // Which export was written to is not recorded, so all of them count.
        const target = this.resolveSpecifier(module, imported.source);
        for (const name of target?.exports.keys() ?? []) {
          const origin = this.resolveExport(target as Module, name, 0);
          if (origin) pending.push(origin);
        }
      } else if (imported) pending.push(this.followImport(current, 0));
    }
  }

  static async load(source: AppSource, files: readonly string[]): Promise<JsProgram> {
    const modules: Module[] = [];
    const problems: string[] = [];
    for (const file of files) {
      try {
        modules.push(parseModule(file, await source.readText(file)));
      } catch (error) {
        problems.push(`Not analysed, could not parse ${file}: ${errorMessage(error)}`);
      }
    }
    return new JsProgram(modules, problems);
  }

  resolveSpecifier(from: Module, specifier: string): Module | null {
    if (!specifier.startsWith(".")) return null;
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from.file), specifier));
    for (const candidate of [base, `${base}.js`, `${base}.cjs`, `${base}.mjs`, `${base}/index.js`]) {
      const module = this.modules.get(candidate);
      if (module) return module;
    }
    return null;
  }

  private resolveExport(module: Module, name: string, hops: number): Resolved | null {
    const target = module.exports.get(name);
    if (!target || hops > MAX_HOPS) return null;
    if ("source" in target) {
      const next = this.resolveSpecifier(module, target.source);
      return next && this.resolveExport(next, target.name, hops + 1);
    }
    const binding = module.scopes.root.bindings.get(target.local);
    return binding ? this.followImport({ module, binding }, hops + 1) : null;
  }

  /** The defining binding, or the import itself when it comes from outside the program. */
  private followImport(resolved: Resolved, hops: number): Resolved {
    const { binding, module } = resolved;
    if (!binding.imported || binding.imported.name === "*") return resolved;
    const next = this.resolveSpecifier(module, binding.imported.source);
    return (next && this.resolveExport(next, binding.imported.name, hops)) ?? resolved;
  }

  resolve(module: Module, scope: Scope, name: string): Resolved | null {
    const binding = scope.lookup(name);
    return binding && this.followImport({ module, binding }, 0);
  }

  /** Names the package member an expression stands for: `electron` + ["ipcMain", "handle"]. */
  packageMember(module: Module, scope: Scope, node: Node, hops = 0): { source: string; path: string[] } | null {
    if (hops > MAX_HOPS) return null;
    switch (node.type) {
      case "Identifier": {
        const resolved = this.resolve(module, scope, node.name);
        if (!resolved) return null;
        const { binding } = resolved;
        if (binding.imported) {
          const whole = binding.imported.name === "*" || binding.imported.name === "default";
          return { source: binding.imported.source.replace(/^node:/, ""), path: whole ? [] : [binding.imported.name] };
        }
        if (!binding.value) return null;
        const base = this.packageMember(resolved.module, binding.valueScope, binding.value, hops + 1);
        return base && { source: base.source, path: [...base.path, ...binding.path].filter((part) => part !== "default") };
      }
      case "MemberExpression": {
        // `n.n(x).a` in a webpack bundle is x.
        if (node.object.type !== "Super" && propertyName(node) === "a") {
          const got = this.defaultGetter(module, scope, node.object, hops);
          if (got) return got;
        }
        const base = node.object.type === "Super" ? null : this.packageMember(module, scope, node.object, hops + 1);
        const key = propertyName(node);
        if (!base || key === null) return null;
        // Interop helpers put the module under `.default`.
        return key === "default" ? base : { source: base.source, path: [...base.path, key] };
      }
      case "CallExpression": {
        if (node.arguments.length === 0 && node.callee.type !== "Super") return this.defaultGetter(module, scope, node.callee, hops);
        const [first] = node.arguments;
        if (!first || first.type === "SpreadElement") return null;
        if (node.callee.type === "Identifier" && first.type === "Literal" && (typeof first.value === "string" || typeof first.value === "number")) {
          const callee = this.resolve(module, scope, node.callee.name);
          const isRequire = node.callee.name === "require" ? callee === null : callee?.binding.value !== null && callee !== null && isCreateRequire(callee.binding.value as Node);
          if (isRequire) return typeof first.value === "string" ? { source: first.value.replace(/^node:/, ""), path: [] } : null;
          const external = this.bundledExternal(module, scope, node.callee, String(first.value));
          return external === null ? null : { source: external, path: [] };
        }
        const passesThrough = node.callee.type === "Identifier" && first.type === "CallExpression" && this.isInterop(module, scope, node.callee);
        return passesThrough ? this.packageMember(module, scope, first, hops + 1) : null;
      }
      case "SequenceExpression":
        return this.packageMember(module, scope, node.expressions.at(-1) as Node, hops + 1);
      case "ParenthesizedExpression":
      case "ChainExpression":
        return this.packageMember(module, scope, node.expression, hops + 1);
      default:
        return null;
    }
  }

  /** `n(298)` in a webpack bundle, where entry 298 of a module table hands on `require("electron")`. */
  private bundledExternal(module: Module, scope: Scope, callee: Node & { type: "Identifier" }, id: string): string | null {
    const tables = (this.tables ??= moduleTables(this.modules.values()));
    let from = module;
    let wanted = id;
    for (let hops = 0; hops < 8; hops += 1) {
      const own = tables.own.get(from);
      const entry = own?.has(wanted) ? own.get(wanted) : tables.shared.get(wanted);
      if (!entry) return null;
      if (entry.source !== undefined) return this.isTableRequire(module, scope, callee) ? entry.source : null;
      from = entry.module;
      wanted = entry.alias as string;
    }
    return null;
  }

  /** Module functions receive the require function third; the entry code calls it by name. */
  private isTableRequire(module: Module, scope: Scope, callee: Node & { type: "Identifier" }): boolean {
    const tables = (this.tables ??= moduleTables(this.modules.values()));
    const parameter = scope.lookup(callee.name)?.parameter;
    if (parameter) return parameter.index === 2 && tables.modules.has(parameter.function);
    const helper = this.functionOf(module, scope, callee);
    return helper !== null && loadsFromTable(helper.node);
  }

  /** The package behind `n.n(x)`, webpack's getter for a default export, also through the name it is kept in. */
  private defaultGetter(module: Module, scope: Scope, node: Node, hops: number): { source: string; path: string[] } | null {
    let call = node;
    let within = { module, scope };
    if (node.type === "Identifier") {
      const resolved = this.resolve(module, scope, node.name);
      const value = resolved?.binding.value;
      if (!resolved || !value) return null;
      call = value;
      within = { module: resolved.module, scope: resolved.binding.valueScope };
    }
    if (call.type !== "CallExpression" || call.callee.type !== "MemberExpression" || propertyName(call.callee) !== "n") return null;
    const { object } = call.callee;
    const [first] = call.arguments;
    if (object.type !== "Identifier" || !first || first.type === "SpreadElement" || !this.isTableRequire(within.module, within.scope, object)) return null;
    return this.packageMember(within.module, within.scope, first, hops + 1);
  }

  /** __toESM(require("electron")) and its relatives return the module; any other function may not. */
  private isInterop(module: Module, scope: Scope, callee: Node & { type: "Identifier" }): boolean {
    if (/^_*(?:toESM|toModule|interopRequire(?:Default|Wildcard)|interopNamespace\w*|importStar|importDefault)$/.test(callee.name)) return true;
    // Minified helpers lose their name but still test this flag.
    const helper = this.functionOf(module, scope, callee);
    return helper !== null && helper.node.end - helper.node.start < 2000 && helper.module.code.slice(helper.node.start, helper.node.end).includes("__esModule");
  }

  /** `electronMember(...)` is "ipcMain.handle" for any spelling that reaches it, else null. */
  electronMember(module: Module, scope: Scope, node: Node): string | null {
    const member = this.packageMember(module, scope, node);
    return member && /^electron(?:\/(?:main|renderer|common))?$/.test(member.source) ? member.path.join(".") : null;
  }

  /** The function an expression refers to, following names and imports. */
  functionOf(module: Module, scope: Scope, node: Node, hops = 0): { module: Module; scope: Scope; node: FunctionNode } | null {
    if (isFunctionNode(node)) return { module, scope, node };
    if (node.type !== "Identifier" || hops > MAX_HOPS) return null;
    const resolved = this.resolve(module, scope, node.name);
    const value = resolved?.binding.value;
    if (!resolved || !value || resolved.binding.path.length > 0) return null;
    return this.functionOf(resolved.module, resolved.binding.valueScope, value, hops + 1);
  }

  /** Text an expression evaluates to without running it; null when nothing about it is known. */
  text(module: Module, scope: Scope, node: Node): StaticText | null {
    return this.evaluate(module, scope, node, 0, { left: MAX_STEPS })?.parts ?? null;
  }

  /** `isString` matters for `+`, which adds numbers. The budget bounds chains that multiply at every level. */
  private evaluate(module: Module, scope: Scope, node: Node, hops: number, budget: { left: number }): { parts: StaticText; isString: boolean } | null {
    budget.left -= 1;
    if (hops > MAX_HOPS || budget.left < 0) return null;
    const next = (value: Node, from: Module = module, within: Scope = scope) => this.evaluate(from, within, value, hops + 1, budget);
    const string = (parts: StaticText) => {
      const joined = joinText(parts);
      return joined.reduce((length, part) => length + (part?.length ?? 0), 0) > MAX_TEXT ? null : { parts: joined, isString: true };
    };
    switch (node.type) {
      case "Literal":
        return typeof node.value === "string" ? { parts: [node.value], isString: true } : typeof node.value === "number" ? { parts: [String(node.value)], isString: false } : null;
      case "TemplateLiteral":
        return string(node.quasis.flatMap((quasi, index) => {
          const expression = node.expressions[index];
          return [quasi.value.cooked ?? quasi.value.raw, ...(expression ? (next(expression)?.parts ?? [null]) : [])];
        }));
      case "BinaryExpression": {
        if (node.operator !== "+" || node.left.type === "PrivateIdentifier") return null;
        const left = next(node.left);
        const right = next(node.right);
        return left?.isString || right?.isString ? string([...(left?.parts ?? [null]), ...(right?.parts ?? [null])]) : null;
      }
      case "Identifier": {
        const resolved = this.resolve(module, scope, node.name);
        if (!resolved?.binding.value || resolved.binding.path.length > 0) return null;
        return next(resolved.binding.value, resolved.module, resolved.binding.valueScope);
      }
      case "MemberExpression": {
        const key = propertyName(node);
        if (key === null || node.object.type !== "Identifier") return null;
        const resolved = this.resolve(module, scope, node.object.name);
        const object = resolved?.binding.value;
        if (!resolved || object?.type !== "ObjectExpression" || resolved.binding.path.length > 0 || resolved.binding.mutated) return null;
        const property = objectProperty(object, key);
        return property && next(property, resolved.module, resolved.binding.valueScope);
      }
      default:
        return null;
    }
  }

  /** The text when it is fully known. */
  constant(module: Module, scope: Scope, node: Node): string | null {
    const parts = this.text(module, scope, node);
    return parts?.length === 1 && parts[0] !== null && parts[0] !== undefined ? parts[0] : null;
  }
}

/** `e.exports = require("x")`, or `e.exports = n(298)`, as a statement of a module function. */
function handedOn(node: FunctionNode): { source?: string; alias?: string } | null {
  const [target, , load] = node.params;
  if (target?.type !== "Identifier" || node.params.length > 3) return null;
  const statements = node.body.type === "BlockStatement" ? node.body.body.map((statement) => (statement.type === "ExpressionStatement" ? statement.expression : null)) : [node.body];
  for (const statement of statements.slice(0, 8)) {
    for (const expression of statement?.type === "SequenceExpression" ? statement.expressions : [statement]) {
      if (expression?.type !== "AssignmentExpression" || expression.left.type !== "MemberExpression") continue;
      const { object } = expression.left;
      const { right } = expression;
      if (object.type !== "Identifier" || object.name !== target.name || propertyName(expression.left) !== "exports") continue;
      if (right.type !== "CallExpression" || right.callee.type !== "Identifier") continue;
      const [name] = right.arguments;
      if (name?.type !== "Literal") continue;
      if (right.callee.name === "require" && typeof name.value === "string") return { source: name.value.replace(/^node:/, "") };
      if (load?.type === "Identifier" && right.callee.name === load.name) return { alias: String(name.value) };
    }
  }
  return null;
}

function moduleTables(modules: Iterable<Module>): ModuleTables {
  const tables: ModuleTables = { own: new Map(), shared: new Map(), modules: new Set() };
  const add = (module: Module, id: string, value: Node | null): void => {
    if (!value || !isFunctionNode(value)) return;
    tables.modules.add(value);
    const found = handedOn(value);
    const entry = found && { module, ...found };
    let own = tables.own.get(module);
    if (!own) tables.own.set(module, (own = new Map()));
    if (!own.has(id)) own.set(id, entry);
    if (!entry) return;
    // Two bundles that use one id for different things leave it undecided for a third.
    const known = tables.shared.get(id);
    const same = known === undefined || (known !== null && known.source === entry.source && known.alias === entry.alias);
    tables.shared.set(id, same ? entry : null);
  };
  for (const module of modules) {
    if (!module.code.includes("exports")) continue;
    walk(module.ast, module.scopes, (node) => {
      if (node.type === "ObjectExpression") {
        for (const property of node.properties) {
          if (property.type !== "Property" || property.computed) continue;
          const key = property.key.type === "Literal" ? String(property.key.value) : property.key.type === "Identifier" ? property.key.name : null;
          if (key !== null) add(module, key, property.value as Node);
        }
      } else if (node.type === "ArrayExpression") {
        node.elements.forEach((element, index) => add(module, String(index), element as Node | null));
      }
    });
  }
  return tables;
}

/** A bundle's require function: it runs `table[id](…)` or `table[id].call(…)` for the id it is given. */
function loadsFromTable(node: FunctionNode): boolean {
  const [id] = node.params;
  if (id?.type !== "Identifier") return false;
  const entry = (callee: Node): boolean => callee.type === "MemberExpression" && callee.computed && callee.property.type === "Identifier" && callee.property.name === id.name;
  const pending: Node[] = [node.body];
  for (let seen = 0; pending.length > 0 && seen < 500; seen += 1) {
    const current = pending.pop() as Node;
    if (current.type === "CallExpression") {
      const callee = current.callee as Node;
      if (entry(callee) || (callee.type === "MemberExpression" && propertyName(callee) === "call" && entry(callee.object as Node))) return true;
    }
    pending.push(...childrenOf(current));
  }
  return false;
}

function joinText(parts: StaticText): StaticText {
  const result: StaticText = [];
  for (const part of parts) {
    const last = result.at(-1);
    if (part !== null && typeof last === "string") result[result.length - 1] = last + part;
    else if (part !== "" || parts.length === 1) result.push(part);
  }
  return result.length === 0 ? [""] : result;
}

/** Renders partly known text with a marker for each gap. */
export function showText(parts: StaticText): string {
  return parts.map((part) => part ?? "${…}").join("");
}

function isCreateRequire(node: Node): boolean {
  return node.type === "CallExpression" && ((node.callee.type === "Identifier" && node.callee.name === "createRequire") || (node.callee.type === "MemberExpression" && propertyName(node.callee) === "createRequire"));
}

export function propertyName(node: Node & { type: "MemberExpression" }): string | null {
  if (node.property.type === "PrivateIdentifier") return null;
  if (!node.computed && node.property.type === "Identifier") return node.property.name;
  if (node.property.type === "Literal" && typeof node.property.value === "string") return node.property.value;
  if (node.property.type === "TemplateLiteral" && node.property.expressions.length === 0) return node.property.quasis[0]?.value.cooked ?? null;
  return null;
}

/** The value a property is written with; null when a later spread, computed key or accessor could replace it. */
export function objectProperty(object: Node & { type: "ObjectExpression" }, name: string): Node | null {
  let found: Node | null = null;
  for (const property of object.properties) {
    if (property.type === "SpreadElement") {
      found = null;
      continue;
    }
    const { key } = property;
    const text = !property.computed && key.type === "Identifier" ? key.name : key.type === "Literal" ? String(key.value) : key.type === "TemplateLiteral" && key.expressions.length === 0 ? (key.quasis[0]?.value.cooked ?? null) : null;
    if (text === name) found = property.kind === "init" ? property.value : null;
    else if (text === null) found = null;
  }
  return found;
}

export function parseModule(file: string, code: string): Module {
  const parsed = parseFile(file, code);
  const exports: Module["exports"] = new Map();
  const nameOf = (node: Node): string => (node.type === "Identifier" ? node.name : node.type === "Literal" ? String(node.value) : "");
  for (const statement of parsed.ast.body) {
    if (statement.type === "ExportNamedDeclaration") {
      for (const item of statement.specifiers) {
        exports.set(nameOf(item.exported), statement.source ? { source: String(statement.source.value), name: nameOf(item.local) } : { local: nameOf(item.local) });
      }
      const { declaration } = statement;
      if (declaration?.type === "VariableDeclaration") {
        for (const item of declaration.declarations) if (item.id.type === "Identifier") exports.set(item.id.name, { local: item.id.name });
      } else if (declaration?.id) exports.set(declaration.id.name, { local: declaration.id.name });
    } else if (statement.type === "ExportDefaultDeclaration") {
      const { declaration } = statement;
      if (declaration.type === "Identifier") exports.set("default", { local: declaration.name });
      else if ((declaration.type === "FunctionDeclaration" || declaration.type === "ClassDeclaration") && declaration.id) exports.set("default", { local: declaration.id.name });
    }
  }
  return { ...parsed, scopes: buildScopes(parsed.ast), exports };
}
