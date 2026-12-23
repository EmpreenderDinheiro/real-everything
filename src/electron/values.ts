/**
 * Reading values out of parsed code without running it: aliases, object members, file paths and platform tests.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { type JsProgram, type Module, type StaticText, objectProperty, propertyName, showText } from "../js/program.ts";
import type { Node } from "../js/parse.ts";
import type { Binding, Scope } from "../js/scope.ts";
import { excerpt } from "../core/redact.ts";

/** An expression together with where its names are looked up. */
export interface Located {
  module: Module;
  scope: Scope;
  node: Node;
}

export const COMPUTED = "(computed)";
const MAX_HOPS = 24;
/** Expressions that refer to each other can fan out exponentially, so each question has a budget of steps. */
const MAX_STEPS = 500;
const MAX_TEXT = 8192;

interface Budget {
  left: number;
}

const budgetOf = (): Budget => ({ left: MAX_STEPS });
const spent = (budget: Budget, hops: number): boolean => hops > MAX_HOPS || --budget.left < 0;

export function unwrap(node: Node): Node {
  if (node.type === "ChainExpression" || node.type === "ParenthesizedExpression") return unwrap(node.expression);
  if (node.type === "SequenceExpression") return unwrap(node.expressions.at(-1) as Node);
  return node;
}

/** Told of each binding passed through; `base` when a member of its object is what is wanted. */
export type Trail = (binding: Binding, base: boolean) => void;

/** Follows names and object members to the expression they stand for; stops where that is no longer certain. */
export function follow(program: JsProgram, at: Located, hops = 0, budget: Budget = budgetOf(), trail?: Trail, base = false): Located {
  const node = unwrap(at.node);
  const here = { ...at, node };
  if (spent(budget, hops)) return here;
  if (node.type === "Identifier") {
    const resolved = program.resolve(at.module, at.scope, node.name);
    if (resolved) trail?.(resolved.binding, base);
    const value = resolved?.binding.value;
    if (!resolved || !value || value === node) return here;
    let current = follow(program, { module: resolved.module, scope: resolved.binding.valueScope, node: value }, hops + 1, budget, trail, base || resolved.binding.path.length > 0);
    for (const key of resolved.binding.path) {
      const property = current.node.type === "ObjectExpression" ? objectProperty(current.node, key) : null;
      if (!property) return here;
      current = follow(program, { ...current, node: property }, hops + 1, budget, trail, base);
    }
    return current;
  }
  if (node.type === "MemberExpression" && node.object.type !== "Super") {
    const key = propertyName(node);
    if (key === null) return here;
    // Something assigns to this object's properties, so the written value may not be the current one.
    const holder = node.object.type === "Identifier" ? program.resolve(at.module, at.scope, node.object.name)?.binding : null;
    if (holder?.mutated) {
      trail?.(holder, true);
      return here;
    }
    const object = follow(program, { ...at, node: node.object }, hops + 1, budget, trail, true);
    const property = object.node.type === "ObjectExpression" ? objectProperty(object.node, key) : null;
    return property ? follow(program, { ...object, node: property }, hops + 1, budget, trail, base) : here;
  }
  if (node.type === "CallExpression" && node.callee.type === "MemberExpression" && node.callee.object.type === "Identifier" && node.callee.object.name === "Object" && propertyName(node.callee) === "freeze") {
    const [first] = node.arguments;
    if (first && first.type !== "SpreadElement") return follow(program, { ...at, node: first }, hops + 1, budget, trail, base);
  }
  return here;
}

/** Partly known text of an expression; `[null]` when nothing is known. */
export function textOf(program: JsProgram, at: Located): StaticText {
  return written(program, at, 0, budgetOf()).parts;
}

/** `isString` matters for `+`, which adds numbers. */
function written(program: JsProgram, at: Located, hops: number, budget: Budget): { parts: StaticText; isString: boolean } {
  const unknown = { parts: [null], isString: false };
  if (spent(budget, hops)) return unknown;
  const found = follow(program, at, 0, budget);
  const { node } = found;
  const next = (child: Node) => written(program, { ...found, node: child }, hops + 1, budget);
  const string = (parts: StaticText) => (parts.reduce((length, part) => length + (part?.length ?? 0), 0) > MAX_TEXT ? unknown : { parts, isString: true });
  if (node.type === "TemplateLiteral") {
    return string(node.quasis.flatMap((quasi, index) => {
      const expression = node.expressions[index];
      return [quasi.value.cooked ?? quasi.value.raw, ...(expression ? next(expression).parts : [])];
    }));
  }
  if (node.type === "BinaryExpression" && node.operator === "+" && node.left.type !== "PrivateIdentifier") {
    const [left, right] = [next(node.left), next(node.right)];
    return left.isString || right.isString ? string([...left.parts, ...right.parts]) : unknown;
  }
  return { parts: program.text(found.module, found.scope, node) ?? [null], isString: node.type === "Literal" && typeof node.value === "string" };
}

/** The whole text with a marker for each unknown part. Names are compared on this, never on what is shown. */
export function marked(parts: StaticText): string {
  return showText(parts.filter((part, index) => part !== null || parts[index - 1] !== null));
}

/** What a name is compared by. Long ones are hashed, so thousands of them are not all held in memory. */
export function nameKey(text: string): string {
  return text.length <= 200 ? text : `${text.length}:${createHash("sha256").update(text, "utf16le").digest("base64")}`;
}

/** Text for output: redacted and shortened. */
export function shown(parts: StaticText, max = 120): string {
  const text = marked(parts);
  const short = excerpt(text, max);
  // A slice keeps the whole of a long text alive, so it is copied.
  return text.length > 4 * max ? Buffer.from(short, "utf16le").toString("utf16le") : short;
}

export function constantOf(program: JsProgram, at: Located): string | null {
  const parts = textOf(program, at);
  return parts.includes(null) ? null : parts.join("");
}

/** The constant text, or the marker that says it is only known at run time. */
export function describeText(program: JsProgram, at: Located | null): string {
  if (!at) return COMPUTED;
  const parts = textOf(program, at);
  return parts.every((part) => part === null) ? COMPUTED : shown(parts);
}

function isImportMeta(node: Node): boolean {
  return node.type === "MetaProperty" && node.meta.name === "import";
}

function inside(file: string): string | null {
  const normal = path.posix.normalize(file);
  return normal === ".." || normal.startsWith("../") || normal.startsWith("/") ? null : normal === "." ? "" : normal.replace(/\/$/, "");
}

/** Where a path expression points inside the analysed source. Several results when a condition chooses between them. */
export function filePaths(program: JsProgram, at: Located, hops = 0, budget: Budget = budgetOf()): string[] {
  if (spent(budget, hops)) return [];
  const found = follow(program, at, 0, budget);
  const { module, scope, node } = found;
  const directory = path.posix.dirname(module.file);
  const next = (child: Node): string[] => filePaths(program, { module, scope, node: child }, hops + 1, budget);
  const only = (file: string | null): string[] => (file === null ? [] : [file]);
  switch (node.type) {
    case "Literal":
    case "TemplateLiteral": {
      const text = constantOf(program, found);
      return text?.startsWith("./") || text?.startsWith("../") ? only(inside(path.posix.join(directory, text))) : [];
    }
    case "Identifier":
      if (scope.lookup(node.name)) return [];
      return node.name === "__dirname" ? only(inside(directory)) : node.name === "__filename" ? [module.file] : [];
    case "MemberExpression": {
      if (!isImportMeta(node.object as Node)) return [];
      const key = propertyName(node);
      return key === "dirname" ? only(inside(directory)) : key === "filename" || key === "url" ? [module.file] : [];
    }
    case "ConditionalExpression":
      return [...new Set([...next(node.consequent), ...next(node.alternate)])].slice(0, 8);
    case "LogicalExpression":
      return [...new Set([...next(node.left), ...next(node.right)])].slice(0, 8);
    case "BinaryExpression": {
      if (node.operator !== "+" || node.left.type === "PrivateIdentifier") return [];
      const suffix = constantOf(program, { module, scope, node: node.right });
      return suffix === null ? [] : next(node.left).flatMap((base) => only(inside(`${base || "."}${suffix}`)));
    }
    case "NewExpression": {
      const [relative, base] = node.arguments;
      if (node.callee.type !== "Identifier" || node.callee.name !== "URL" || !relative || !base || relative.type === "SpreadElement") return [];
      const text = constantOf(program, { module, scope, node: relative });
      return text === null || base.type !== "MemberExpression" || !isImportMeta(base.object as Node) ? [] : only(inside(path.posix.join(directory, text)));
    }
    case "CallExpression": {
      if (node.callee.type === "Super") return [];
      const member = program.packageMember(module, scope, node.callee);
      const name = member?.path.at(-1);
      const [first, ...rest] = node.arguments;
      if (member?.source === "electron" && name === "getAppPath") return [""];
      if (!first || first.type === "SpreadElement") return [];
      if (member?.source === "url" && name === "fileURLToPath") return next(first);
      if (member?.source !== "path" && member?.source !== "path/posix" && member?.source !== "path/win32") return [];
      if (name === "dirname") return next(first).flatMap((file) => only(inside(path.posix.dirname(file || "."))));
      if (name !== "join" && name !== "resolve") return [];
      const parts = rest.map((part) => (part.type === "SpreadElement" ? null : constantOf(program, { module, scope, node: part })));
      if (parts.includes(null)) return [];
      return next(first).flatMap((base) => only(inside(path.posix.join(base || ".", ...(parts as string[]).map((part) => part.replaceAll("\\", "/"))))));
    }
    default:
      return [];
  }
}

function isPlatform(program: JsProgram, at: Located): boolean {
  const { module, scope, node } = follow(program, at);
  if (node.type !== "MemberExpression" || propertyName(node) !== "platform" || node.object.type !== "Identifier") return false;
  if (node.object.name === "process" && !scope.lookup("process")) return true;
  return program.packageMember(module, scope, node.object)?.source === "process";
}

interface Platform {
  platform: string;
  negated: boolean;
  /** The platform is required, but so is something else. */
  partial: boolean;
}

/** The platform test in a condition that compares process.platform with a literal; null for any other. */
export function platformOf(program: JsProgram, at: Located, hops = 0, budget: Budget = budgetOf()): Platform | null {
  if (spent(budget, hops)) return null;
  const found = follow(program, at, 0, budget);
  const { node } = found;
  const recurse = (child: Node) => platformOf(program, { ...found, node: child }, hops + 1, budget);
  if (node.type === "UnaryExpression" && node.operator === "!") {
    const inner = recurse(node.argument);
    // The negation of `mac && beta` also holds on a Mac.
    return inner && !inner.partial ? { ...inner, negated: !inner.negated } : null;
  }
  // In `a && b` the platform part is still required for the whole to hold.
  if (node.type === "LogicalExpression" && node.operator === "&&") {
    const part = recurse(node.left) ?? recurse(node.right);
    return part && { ...part, partial: true };
  }
  if (node.type !== "BinaryExpression" || !/^[!=]==?$/.test(node.operator) || node.left.type === "PrivateIdentifier") return null;
  for (const [side, other] of [[node.left, node.right], [node.right, node.left]] as const) {
    if (other.type === "Literal" && typeof other.value === "string" && /^(darwin|win32|linux)$/.test(other.value) && isPlatform(program, { ...found, node: side })) {
      return { platform: other.value, negated: node.operator.startsWith("!"), partial: false };
    }
  }
  return null;
}

/** A condition as words: "darwin", "not win32", or "(computed)" when the platform does not decide it. */
export function conditionOf(program: JsProgram, at: Located, negate = false): string {
  const found = platformOf(program, at);
  if (!found || (negate && found.partial)) return COMPUTED;
  const words = found.negated !== negate ? `not ${found.platform}` : found.platform;
  return found.partial ? `${words} and another condition` : words;
}

/** A property of an object literal as written, looking through spreads that can be seen. */
export function property(program: JsProgram, at: Located, name: string, depth = 0, budget: Budget = budgetOf()): Located | null {
  if (spent(budget, depth)) return null;
  const found = follow(program, at, 0, budget);
  if (found.node.type !== "ObjectExpression") return null;
  let result: Located | null = null;
  for (const item of found.node.properties) {
    if (item.type === "SpreadElement") result = property(program, { ...found, node: item.argument }, name, depth + 1, budget) ?? result;
    else if (!item.computed && (item.key.type === "Identifier" ? item.key.name : item.key.type === "Literal" ? String(item.key.value) : null) === name) result = { ...found, node: item.value as Node };
  }
  return result;
}
