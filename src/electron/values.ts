/**
 * Reading values out of parsed code without running it: aliases, object members, file paths and platform tests.
 */
import path from "node:path";
import { type JsProgram, type Module, type StaticText, objectProperty, propertyName, showText } from "../js/program.ts";
import type { Node } from "../js/parse.ts";
import type { Scope } from "../js/scope.ts";
import { excerpt } from "../core/redact.ts";

/** An expression together with where its names are looked up. */
export interface Located {
  module: Module;
  scope: Scope;
  node: Node;
}

export const COMPUTED = "(computed)";
const MAX_HOPS = 24;

export function unwrap(node: Node): Node {
  if (node.type === "ChainExpression" || node.type === "ParenthesizedExpression") return unwrap(node.expression);
  if (node.type === "SequenceExpression") return unwrap(node.expressions.at(-1) as Node);
  return node;
}

/** Follows names and object members to the expression they stand for; stops where that is no longer certain. */
export function follow(program: JsProgram, at: Located, hops = 0): Located {
  const node = unwrap(at.node);
  const here = { ...at, node };
  if (hops > MAX_HOPS) return here;
  if (node.type === "Identifier") {
    const resolved = program.resolve(at.module, at.scope, node.name);
    const value = resolved?.binding.value;
    if (!resolved || !value || value === node) return here;
    let current = follow(program, { module: resolved.module, scope: resolved.binding.scope, node: value }, hops + 1);
    for (const key of resolved.binding.path) {
      const property = current.node.type === "ObjectExpression" ? objectProperty(current.node, key) : null;
      if (!property) return here;
      current = follow(program, { ...current, node: property }, hops + 1);
    }
    return current;
  }
  if (node.type === "MemberExpression" && node.object.type !== "Super") {
    const key = propertyName(node);
    if (key === null) return here;
    const object = follow(program, { ...at, node: node.object }, hops + 1);
    const property = object.node.type === "ObjectExpression" ? objectProperty(object.node, key) : null;
    return property ? follow(program, { ...object, node: property }, hops + 1) : here;
  }
  if (node.type === "CallExpression" && node.callee.type === "MemberExpression" && node.callee.object.type === "Identifier" && node.callee.object.name === "Object" && propertyName(node.callee) === "freeze") {
    const [first] = node.arguments;
    if (first && first.type !== "SpreadElement") return follow(program, { ...at, node: first }, hops + 1);
  }
  return here;
}

/** Partly known text of an expression; `[null]` when nothing is known. */
export function textOf(program: JsProgram, at: Located, hops = 0): StaticText {
  if (hops > MAX_HOPS) return [null];
  const found = follow(program, at);
  const { node } = found;
  if (node.type === "TemplateLiteral") {
    const parts: StaticText = [];
    node.quasis.forEach((quasi, index) => {
      parts.push(quasi.value.cooked ?? quasi.value.raw);
      const expression = node.expressions[index];
      if (expression) parts.push(...textOf(program, { ...found, node: expression }, hops + 1));
    });
    return parts;
  }
  if (node.type === "BinaryExpression" && node.operator === "+" && node.left.type !== "PrivateIdentifier") {
    return [...textOf(program, { ...found, node: node.left }, hops + 1), ...textOf(program, { ...found, node: node.right }, hops + 1)];
  }
  return program.text(found.module, found.scope, node) ?? [null];
}

/** Text for output, with a marker for each unknown part. */
export function shown(parts: StaticText, max = 120): string {
  const merged = showText(parts.filter((part, index) => part !== null || parts[index - 1] !== null));
  return excerpt(merged, max);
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
export function filePaths(program: JsProgram, at: Located, hops = 0): string[] {
  if (hops > MAX_HOPS) return [];
  const found = follow(program, at);
  const { module, scope, node } = found;
  const directory = path.posix.dirname(module.file);
  const next = (child: Node): string[] => filePaths(program, { module, scope, node: child }, hops + 1);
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
      return [...next(node.consequent), ...next(node.alternate)];
    case "LogicalExpression":
      return [...next(node.left), ...next(node.right)];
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

/** "darwin", or "not darwin", when a test compares process.platform with a literal; null for any other test. */
export function platformOf(program: JsProgram, at: Located, hops = 0): { platform: string; negated: boolean } | null {
  if (hops > MAX_HOPS) return null;
  const found = follow(program, at);
  const { node } = found;
  const recurse = (child: Node) => platformOf(program, { ...found, node: child }, hops + 1);
  if (node.type === "UnaryExpression" && node.operator === "!") {
    const inner = recurse(node.argument);
    return inner && { platform: inner.platform, negated: !inner.negated };
  }
  // In `a && b` the platform part is still required for the whole to hold.
  if (node.type === "LogicalExpression" && node.operator === "&&") return recurse(node.left) ?? recurse(node.right);
  if (node.type !== "BinaryExpression" || !/^[!=]==?$/.test(node.operator) || node.left.type === "PrivateIdentifier") return null;
  for (const [side, other] of [[node.left, node.right], [node.right, node.left]] as const) {
    if (other.type === "Literal" && typeof other.value === "string" && /^(darwin|win32|linux)$/.test(other.value) && isPlatform(program, { ...found, node: side })) {
      return { platform: other.value, negated: node.operator.startsWith("!") };
    }
  }
  return null;
}
