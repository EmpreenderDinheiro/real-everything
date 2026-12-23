/**
 * Follows an argument backwards through wrapper functions. Real applications rarely call `ipcMain.handle`
 * with a literal: they call a minified helper, often from another chunk, that passes its parameter on.
 */
import type { CallExpression, NewExpression } from "acorn";
import { type JsProgram, type Module, type StaticText, propertyName } from "../js/program.ts";
import type { Node } from "../js/parse.ts";
import { type Binding, type FunctionNode, type Scope, isFunctionNode, walk } from "../js/scope.ts";
import { type Located, follow, nameKey, textOf, unwrap } from "./values.ts";

export interface Site {
  module: Module;
  scope: Scope;
  node: CallExpression | NewExpression;
}

export interface Index {
  program: JsProgram;
  sites: Site[];
  siteOf: Map<Node, Site>;
  /** Call sites of each function that could be identified. */
  callers: Map<FunctionNode, Site[]>;
  names: Map<FunctionNode, string>;
  reassigned: Set<Binding>;
  /** Collections a callback parameter or loop variable runs over, keyed by the function or the declaring name. */
  iterated: Map<Node, Located>;
  functionAt(at: Located): FunctionNode | null;
}

/** A call known to take the value of interest at `argument`. */
export interface Sink {
  verb: string;
  argument: number;
  /** The call was recognised by its shape, not proven. */
  inferred?: boolean;
}

export interface Wrapper {
  argument: number;
  verb: string;
  prefix: StaticText;
  suffix: StaticText;
  /** Names of the functions the value passes through, outermost first. */
  via: string[];
  inferred: boolean;
  /** The parameter's default, used by callers that pass nothing. */
  fallback?: Located | undefined;
}

export interface Hit {
  /** Where the value is supplied: the outermost call when wrappers are involved. */
  site: Site;
  verb: string;
  /** The supplying expression; null when it cannot be seen. */
  value: Located | null;
  /** Read when wanted: a hundred thousand long texts would not fit in memory. */
  text: () => StaticText;
  inferred: boolean;
  via: string[];
  /** Set when a function forwards its parameter and no caller of it was found. */
  forwarder: FunctionNode | null;
}

const MAX_DEPTH = 8;
const MAX_ITEMS = 100_000;
const MAX_WRAPPERS = 32;
const MAX_ELEMENTS = 1000;
const MAX_AFFIX = 16;

const commonExportsOf = new WeakMap<Module, Map<string, Node>>();

/** `exports.name = value` and `module.exports = { name }` at the top level of a CommonJS file. */
function commonExports(module: Module): Map<string, Node> {
  const known = commonExportsOf.get(module);
  if (known) return known;
  const found = new Map<string, Node>();
  const isExports = (node: Node): boolean =>
    (node.type === "Identifier" && node.name === "exports") || (node.type === "MemberExpression" && node.object.type === "Identifier" && node.object.name === "module" && propertyName(node) === "exports");
  for (const statement of module.ast.body) {
    if (statement.type !== "ExpressionStatement") continue;
    const expressions = statement.expression.type === "SequenceExpression" ? statement.expression.expressions : [statement.expression];
    for (const expression of expressions) {
      if (expression.type !== "AssignmentExpression" || expression.left.type !== "MemberExpression") continue;
      const key = propertyName(expression.left);
      if (key !== null && isExports(expression.left.object as Node)) found.set(key, expression.right);
      else if (isExports(expression.left) && expression.right.type === "ObjectExpression") {
        for (const property of expression.right.properties) {
          if (property.type === "Property" && !property.computed && property.key.type === "Identifier") found.set(property.key.name, property.value);
        }
      }
    }
  }
  commonExportsOf.set(module, found);
  return found;
}

/** The relative module behind `require("./x")`, also through interop helpers. */
function requiredModule(program: JsProgram, module: Module, node: Node): Module | null {
  if (node.type !== "CallExpression" || node.callee.type !== "Identifier") return null;
  const [first] = node.arguments;
  if (first?.type === "Literal" && typeof first.value === "string") return node.callee.name === "require" ? program.resolveSpecifier(module, first.value) : null;
  return first?.type === "CallExpression" ? requiredModule(program, module, first) : null;
}

function exportedFunction(index: Index, module: Module, name: string, hops = 0): FunctionNode | null {
  if (hops > MAX_DEPTH) return null;
  const target = module.exports.get(name);
  if (target) {
    if ("local" in target) return index.functionAt({ module, scope: module.scopes.root, node: { type: "Identifier", name: target.local, start: 0, end: 0 } });
    const next = index.program.resolveSpecifier(module, target.source);
    return next && exportedFunction(index, next, target.name, hops + 1);
  }
  const common = commonExports(module).get(name);
  return common ? index.functionAt({ module, scope: module.scopes.root, node: common }) : null;
}

function functionAt(index: Index, at: Located, hops = 0): FunctionNode | null {
  const node = unwrap(at.node);
  if (hops > MAX_DEPTH) return null;
  if (isFunctionNode(node)) return node;
  const { program } = index;
  if (node.type === "Identifier") {
    const found = program.functionOf(at.module, at.scope, node);
    if (found) return found.node;
    const resolved = program.resolve(at.module, at.scope, node.name);
    const value = resolved?.binding.value;
    if (!resolved || !value || value === node) return null;
    const [key, ...deeper] = resolved.binding.path;
    const required = requiredModule(program, resolved.module, value);
    if (required) return key !== undefined && deeper.length === 0 ? exportedFunction(index, required, key) : null;
    const followed = follow(program, at);
    return followed.node !== node && followed.node.type !== "Identifier" ? functionAt(index, followed, hops + 1) : null;
  }
  if (node.type === "MemberExpression" && node.object.type !== "Super") {
    const key = propertyName(node);
    if (key === null) return null;
    if (node.object.type === "Identifier") {
      const resolved = program.resolve(at.module, at.scope, node.object.name);
      const imported = resolved?.binding.imported;
      if (resolved && imported?.name === "*") {
        const target = program.resolveSpecifier(resolved.module, imported.source);
        return target && exportedFunction(index, target, key);
      }
      const required = resolved?.binding.value && requiredModule(program, resolved.module, resolved.binding.value);
      if (required) return exportedFunction(index, required, key);
    }
    const followed = follow(program, at);
    return followed.node !== node && followed.node.type !== "MemberExpression" ? functionAt(index, followed, hops + 1) : null;
  }
  return null;
}

export function indexProgram(program: JsProgram): Index {
  const index: Index = {
    program,
    sites: [],
    siteOf: new Map(),
    callers: new Map(),
    names: new Map(),
    reassigned: new Set(),
    iterated: new Map(),
    functionAt: (at) => functionAt(index, at),
  };
  const nameOf = (node: Node): string | null => (node.type === "Identifier" ? node.name : node.type === "Literal" ? String(node.value) : node.type === "MemberExpression" ? propertyName(node) : null);
  for (const module of program.modules.values()) {
    walk(module.ast, module.scopes, (node, scope, ancestors) => {
      if (node.type === "CallExpression" || node.type === "NewExpression") {
        const site = { module, scope, node };
        index.sites.push(site);
        index.siteOf.set(node, site);
        const [callback] = node.arguments;
        if (node.type === "CallExpression" && node.callee.type === "MemberExpression" && node.callee.object.type !== "Super" && /^(forEach|map)$/.test(propertyName(node.callee) ?? "") && callback && isFunctionNode(callback as Node)) {
          index.iterated.set(callback as Node, { module, scope, node: node.callee.object });
        }
      } else if (node.type === "AssignmentExpression" || node.type === "UpdateExpression") {
        const target = node.type === "AssignmentExpression" ? node.left : node.argument;
        const binding = target.type === "Identifier" ? scope.lookup(target.name) : null;
        if (binding) index.reassigned.add(binding);
      } else if (node.type === "ForOfStatement" && node.left.type === "VariableDeclaration") {
        const id = node.left.declarations[0]?.id;
        if (id?.type === "Identifier") index.iterated.set(id, { module, scope, node: node.right });
      }
      if (isFunctionNode(node)) {
        const parent = ancestors.at(-1);
        const holder =
          parent?.type === "VariableDeclarator" ? parent.id : parent?.type === "Property" || parent?.type === "MethodDefinition" ? parent.key : parent?.type === "AssignmentExpression" ? parent.left : null;
        const name = ("id" in node && node.id?.name) || (holder ? nameOf(holder as Node) : null);
        if (name) index.names.set(node, name);
      }
    });
  }
  for (const site of index.sites) {
    if (site.node.type !== "CallExpression" || site.node.callee.type === "Super") continue;
    const target = functionAt(index, { module: site.module, scope: site.scope, node: site.node.callee });
    if (!target) continue;
    const list = index.callers.get(target);
    if (list) list.push(site);
    else index.callers.set(target, [site]);
  }
  return index;
}

interface Parameter {
  function: FunctionNode;
  index: number;
  rest: boolean;
  binding: Binding;
}

/** The parameter an expression is, unchanged: the binding itself, or a constant copy of it. */
function parameterOf(index: Index, at: Located, hops = 0): Parameter | null {
  const node = unwrap(at.node);
  if (node.type !== "Identifier" || hops > MAX_DEPTH) return null;
  const binding = at.scope.lookup(node.name);
  if (!binding || index.reassigned.has(binding) || binding.path.length > 0) return null;
  if (binding.parameter) {
    const shape = binding.parameter.function.params[binding.parameter.index];
    const rest = shape?.type === "RestElement" && shape.argument.type === "Identifier" && shape.argument.name === binding.name;
    const plain = shape?.type === "Identifier" || (shape?.type === "AssignmentPattern" && shape.left.type === "Identifier");
    return rest || plain ? { ...binding.parameter, rest, binding } : null;
  }
  return binding.value && binding.kind !== "function" ? parameterOf(index, { module: at.module, scope: binding.valueScope, node: binding.value }, hops + 1) : null;
}

/** A concatenation or template, cut into its pieces. */
function pieces(node: Node): (Node | string)[] {
  if (node.type === "TemplateLiteral") {
    return node.quasis.flatMap((quasi, position) => {
      const expression = node.expressions[position];
      return [quasi.value.cooked ?? quasi.value.raw, ...(expression ? [expression as Node] : [])];
    });
  }
  if (node.type === "BinaryExpression" && node.operator === "+" && node.left.type !== "PrivateIdentifier") return [...pieces(node.left), ...pieces(node.right)];
  return [node];
}

/** The literal elements of a collection that is iterated, when all of it can be seen. */
function elements(program: JsProgram, at: Located): Located[] | null {
  const found = follow(program, at);
  if (found.node.type !== "ArrayExpression" || found.node.elements.length > MAX_ELEMENTS) return null;
  const result: Located[] = [];
  for (const element of found.node.elements) {
    if (!element || element.type === "SpreadElement") return null;
    result.push({ ...found, node: element });
  }
  return result;
}

export function trace(index: Index, sinkOf: (site: Site) => Sink | null): { hits: Hit[]; wrappers: Map<FunctionNode, Wrapper[]>; truncated: boolean } {
  const { program } = index;
  const hits: Hit[] = [];
  const wrappers = new Map<FunctionNode, Wrapper[]>();
  const queue: (Wrapper & { site: Site })[] = [];
  const affixes = new WeakMap<Wrapper, string>();
  const affixOf = (wrapper: Wrapper): string => {
    let found = affixes.get(wrapper);
    if (found === undefined) affixes.set(wrapper, (found = nameKey(JSON.stringify([wrapper.prefix, wrapper.suffix]))));
    return found;
  };
  const seen = new Set<string>();
  for (const site of index.sites) {
    const sink = sinkOf(site);
    if (sink) queue.push({ site, argument: sink.argument, verb: sink.verb, inferred: sink.inferred ?? false, prefix: [], suffix: [], via: [] });
  }
  // The queue grows while it is read; the bound keeps mutually recursive wrappers from running away.
  let position = 0;
  let dropped = false;
  for (; position < queue.length && position < MAX_ITEMS && hits.length < MAX_ITEMS; position += 1) {
    const item = queue[position] as Wrapper & { site: Site };
    const { site, argument, verb, prefix, suffix, via, inferred } = item;
    const hit = (value: Located | null, text: () => StaticText, forwarder: FunctionNode | null = null): void => {
      hits.push({ site, verb, value, text: () => [...prefix, ...text(), ...suffix], inferred, via, forwarder });
    };
    const forward = (parameter: Parameter, at: number, before: StaticText, after: StaticText): void => {
      const target = parameter.function;
      const shape = target.params[parameter.index];
      const fallback = shape?.type === "AssignmentPattern" ? { module: site.module, scope: parameter.binding.scope, node: shape.right as Node } : undefined;
      const wrapper: Wrapper = { argument: at, verb, inferred, fallback, prefix: [...prefix, ...before], suffix: [...after, ...suffix], via: [(index.names.get(target) ?? "(anonymous)").slice(0, 80), ...via] };
      const known = wrappers.get(target) ?? [];
      const affix = affixOf(wrapper);
      const same = (other: Wrapper) => other.argument === at && other.verb === verb && affixOf(other) === affix;
      // A function that forwards in endlessly many ways, as mutual recursion does, is cut off.
      if (wrapper.prefix.length + wrapper.suffix.length > MAX_AFFIX) return;
      if (!known.some(same)) {
        if (known.length >= MAX_WRAPPERS) {
          dropped = true;
          return;
        }
        wrappers.set(target, [...known, wrapper]);
      }
      const callers = index.callers.get(target) ?? [];
      if (callers.length === 0 || wrapper.via.length > MAX_DEPTH) {
        hits.push({ site, verb, value: null, text: () => [...wrapper.prefix, null, ...wrapper.suffix], inferred, via, forwarder: target });
      }
      for (const caller of wrapper.via.length > MAX_DEPTH ? [] : callers) {
        const key = `${caller.module.file}:${caller.node.start}:${caller.node.end}:${at}:${verb}:${affix}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (queue.length >= MAX_ITEMS) {
          dropped = true;
          break;
        }
        queue.push({ ...wrapper, site: caller });
      }
    };

    const given = site.node.arguments;
    const spread = given.findIndex((node) => node.type === "SpreadElement");
    if (spread !== -1 && spread <= argument) {
      const element = given[spread] as Node & { type: "SpreadElement" };
      const parameter = parameterOf(index, { module: site.module, scope: site.scope, node: element.argument });
      if (parameter?.rest) forward(parameter, parameter.index + argument - spread, [], []);
      else hit(null, () => [null]);
      continue;
    }
    const node = given[argument] as Node | undefined;
    if (!node || (node.type === "Identifier" && node.name === "undefined") || (node.type === "UnaryExpression" && node.operator === "void")) {
      const { fallback } = item;
      if (fallback) hit(fallback, () => textOf(program, fallback));
      continue;
    }
    const at: Located = { module: site.module, scope: site.scope, node };

    const parts = pieces(unwrap(node));
    const parameters = parts.map((part) => (typeof part === "string" ? null : parameterOf(index, { ...at, node: part })));
    const found = parameters.flatMap((parameter, piece) => (parameter && !parameter.rest ? [{ parameter, piece }] : []));
    const [only] = found;
    if (only && found.length === 1) {
      const render = (list: (Node | string)[]): StaticText => list.flatMap((part) => (typeof part === "string" ? (part ? [part] : []) : textOf(program, { ...at, node: part })));
      const before = render(parts.slice(0, only.piece));
      const after = render(parts.slice(only.piece + 1));
      const collection = only.parameter.index === 0 ? index.iterated.get(only.parameter.function) : undefined;
      const list = collection && elements(program, collection);
      if (list) for (const element of list) hit(element, () => [...before, ...textOf(program, element), ...after]);
      else forward(only.parameter, only.parameter.index, before, after);
      continue;
    }
    const loop = node.type === "Identifier" ? site.scope.lookup(node.name) : null;
    const collection = loop && index.iterated.get(loop.declaration);
    const list = collection && elements(program, collection);
    if (list) for (const element of list) hit(element, () => textOf(program, element));
    else hit(at, () => textOf(program, at));
  }
  return { hits, wrappers, truncated: dropped || position < queue.length };
}
