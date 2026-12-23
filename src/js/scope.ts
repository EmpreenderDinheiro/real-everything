import type { AnonymousFunctionDeclaration, ArrowFunctionExpression, AssignmentExpression, FunctionDeclaration, FunctionExpression, Pattern, Program } from "acorn";
import { type Node, childrenOf } from "./parse.ts";

export type FunctionNode = FunctionDeclaration | AnonymousFunctionDeclaration | FunctionExpression | ArrowFunctionExpression;

export type BindingKind = "import" | "const" | "let" | "var" | "function" | "class" | "param" | "catch";

export interface Binding {
  name: string;
  kind: BindingKind;
  /** The declaring identifier. */
  declaration: Node;
  /** The value the binding holds when it is only ever given one; null when unknown or reassigned. */
  value: Node | null;
  /** Where `value` is written: names inside it are looked up from here, not from the declaration. */
  valueScope: Scope;
  /** True once the binding may hold something that `value` does not describe. */
  uncertain: boolean;
  /** Other names whose object it has held at some time. */
  aliases: Held[];
  /** True when some code assigns to a property of the object it holds. */
  mutated: boolean;
  /** Property path from `value` for destructured bindings: `const { app: { on } } = x` gives ["app", "on"]. */
  path: string[];
  /** For function parameters, the function and the position. */
  parameter: { function: FunctionNode; index: number } | null;
  imported: { source: string; name: string } | null;
  scope: Scope;
}

/** Names whose object an expression may evaluate to, and where they are looked up. Shared by every binding of a pattern. */
export interface Held {
  names: ReadonlySet<string>;
  scope: Scope;
}

/** `a`, `b || {}`, `c = a`, `test ? a : b` and `(0, a)` may all evaluate to the object of `a`. */
function heldNames(value: Node): Set<string> {
  const names = new Set<string>();
  const pending: (Node | null | undefined)[] = [value];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node?.type === "Identifier") names.add(node.name);
    else if (node?.type === "LogicalExpression") pending.push(node.left, node.right);
    else if (node?.type === "ConditionalExpression") pending.push(node.consequent, node.alternate);
    else if (node?.type === "AssignmentExpression") pending.push(node.right);
    else if (node?.type === "SequenceExpression") pending.push(node.expressions.at(-1));
  }
  return names;
}

export class Scope {
  readonly node: Node;
  readonly parent: Scope | null;
  readonly isFunction: boolean;
  readonly bindings = new Map<string, Binding>();

  constructor(node: Node, parent: Scope | null, isFunction: boolean) {
    this.node = node;
    this.parent = parent;
    this.isFunction = isFunction;
  }

  lookup(name: string): Binding | null {
    for (let scope: Scope | null = this; scope; scope = scope.parent) {
      const binding = scope.bindings.get(name);
      if (binding) return binding;
    }
    return null;
  }
}

export interface ScopeTree {
  root: Scope;
  /** Scope opened by a node, if it opens one. */
  byNode: Map<Node, Scope>;
}

export function isFunctionNode(node: Node): node is FunctionNode {
  return node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression";
}

function opensScope(node: Node): boolean {
  return (
    isFunctionNode(node) ||
    node.type === "BlockStatement" ||
    node.type === "ForStatement" ||
    node.type === "ForInStatement" ||
    node.type === "ForOfStatement" ||
    node.type === "SwitchStatement" ||
    node.type === "CatchClause" ||
    node.type === "ClassExpression" ||
    node.type === "StaticBlock"
  );
}

/** Every name a pattern binds, with the property path that leads to it. A null path means it cannot be followed. */
function* patternNames(pattern: Pattern, path: string[] | null = []): Generator<{ node: Node & { name: string }; path: string[] | null }> {
  switch (pattern.type) {
    case "Identifier":
      yield { node: pattern, path };
      break;
    case "AssignmentPattern":
      // The default may be used instead, so the path is not certain.
      yield* patternNames(pattern.left, null);
      break;
    case "RestElement":
      yield* patternNames(pattern.argument, null);
      break;
    case "ArrayPattern":
      for (const element of pattern.elements) if (element) yield* patternNames(element, null);
      break;
    case "ObjectPattern":
      for (const property of pattern.properties) {
        if (property.type === "RestElement") yield* patternNames(property.argument, null);
        else {
          const key = !property.computed && property.key.type === "Identifier" ? property.key.name : property.key.type === "Literal" ? String(property.key.value) : null;
          yield* patternNames(property.value, path && key !== null ? [...path, key] : null);
        }
      }
      break;
    case "MemberExpression":
      break;
  }
}

/** Every property a pattern writes to: `[a.b, c.d] = x` writes a.b and c.d. */
function* patternMembers(pattern: Pattern): Generator<Node & { type: "MemberExpression" }> {
  switch (pattern.type) {
    case "MemberExpression":
      yield pattern;
      break;
    case "AssignmentPattern":
      yield* patternMembers(pattern.left);
      break;
    case "RestElement":
      yield* patternMembers(pattern.argument);
      break;
    case "ArrayPattern":
      for (const element of pattern.elements) if (element) yield* patternMembers(element);
      break;
    case "ObjectPattern":
      for (const property of pattern.properties) yield* patternMembers(property.type === "RestElement" ? property.argument : property.value);
      break;
  }
}

/** Built-in functions that write to their first argument. */
function changesArgument(callee: Node): boolean {
  if (callee.type !== "MemberExpression" || callee.object.type !== "Identifier" || callee.property.type !== "Identifier") return false;
  return /^(?:Object|Reflect)$/.test(callee.object.name) && /^(?:assign|defineProperty|defineProperties|set|setPrototypeOf|deleteProperty)$/.test(callee.property.name);
}

/** Builds lexical scopes and finds the single value of each binding, so minified names resolve to what they stand for. */
export function buildScopes(ast: Program): ScopeTree {
  const root = new Scope(ast, null, true);
  const byNode = new Map<Node, Scope>([[ast, root]]);
  const assignments: { name: string; value: Node | null; path: string[]; scope: Scope; valueScope: Scope }[] = [];

  const heldBy = new Map<Node, Held[]>();
  const held = (value: Node | null, scope: Scope): Held[] => {
    if (value === null) return [];
    let found = heldBy.get(value);
    if (!found) {
      const names = heldNames(value);
      heldBy.set(value, (found = names.size > 0 ? [{ names, scope }] : []));
    }
    return [...found];
  };
  const declare = (scope: Scope, declaration: Node & { name: string }, kind: BindingKind, value: Node | null, extra: Partial<Binding> = {}): void => {
    const existing = scope.bindings.get(declaration.name);
    if (existing) {
      // A redeclaration without a value, `var x`, changes nothing; any other is an assignment.
      if (value || extra.uncertain) assignments.push({ name: declaration.name, value: extra.uncertain ? null : value, path: extra.path ?? [], scope, valueScope: extra.valueScope ?? scope });
      return;
    }
    scope.bindings.set(declaration.name, { name: declaration.name, kind, declaration, value, valueScope: scope, uncertain: false, mutated: false, path: [], parameter: null, imported: null, scope, ...extra, aliases: held(value, extra.valueScope ?? scope) });
  };
  const functionScope = (scope: Scope): Scope => {
    let current = scope;
    while (!current.isFunction && current.parent) current = current.parent;
    return current;
  };

  const loops = new Set<Node>();
  const mutations: { name: string; scope: Scope }[] = [];
  const recordMutation = (target: Node, scope: Scope): void => {
    let base = target;
    while (base.type === "MemberExpression") base = base.object as Node;
    if (base.type === "Identifier") mutations.push({ name: base.name, scope });
  };

  // An explicit stack: bundles nest deeper than the call stack allows.
  const stack: { node: Node; scope: Scope }[] = [{ node: ast, scope: root }];
  while (stack.length > 0) {
    const { node, scope: outer } = stack.pop() as { node: Node; scope: Scope };
    let scope = outer;
    if (node !== ast && opensScope(node)) {
      scope = new Scope(node, outer, isFunctionNode(node) || node.type === "StaticBlock");
      byNode.set(node, scope);
    }
    switch (node.type) {
      case "ImportDeclaration": {
        const source = String(node.source.value);
        for (const item of node.specifiers) {
          const name = item.type === "ImportNamespaceSpecifier" ? "*" : item.type === "ImportDefaultSpecifier" ? "default" : item.imported.type === "Identifier" ? item.imported.name : String(item.imported.value);
          declare(root, item.local, "import", null, { imported: { source, name } });
        }
        break;
      }
      case "VariableDeclaration": {
        const target = node.kind === "var" ? functionScope(scope) : scope;
        const kind = node.kind === "var" || node.kind === "let" ? node.kind : "const";
        for (const item of node.declarations) {
          for (const { node: name, path } of patternNames(item.id)) {
            // Without an initialiser the name is empty, unless a for-in or for-of loop fills it.
            const uncertain = path === null || (!item.init && loops.has(node));
            declare(target, name, kind, uncertain ? null : (item.init ?? null), { path: path ?? [], uncertain, valueScope: scope });
          }
        }
        break;
      }
      case "FunctionDeclaration":
        if (node.id) declare(outer, node.id, "function", node);
        break;
      case "FunctionExpression":
        if (node.id) declare(scope, node.id, "function", node);
        break;
      case "ClassDeclaration":
        if (node.id) declare(outer, node.id, "class", node);
        break;
      case "ClassExpression":
        if (node.id) declare(scope, node.id, "class", node);
        break;
      case "CatchClause":
        if (node.param) for (const { node: name } of patternNames(node.param)) declare(scope, name, "catch", null, { uncertain: true });
        break;
      case "AssignmentExpression":
        recordAssignment(node, scope);
        for (const member of patternMembers(node.left)) recordMutation(member, scope);
        break;
      case "CallExpression": {
        const [first] = node.arguments;
        if (first && changesArgument(node.callee)) recordMutation(first, scope);
        break;
      }
      case "UnaryExpression":
        if (node.operator === "delete" && node.argument.type === "MemberExpression") recordMutation(node.argument, scope);
        break;
      case "UpdateExpression":
        if (node.argument.type === "MemberExpression") recordMutation(node.argument, scope);
        if (node.argument.type === "Identifier") assignments.push({ name: node.argument.name, value: null, path: [], scope, valueScope: scope });
        break;
      case "ForInStatement":
      case "ForOfStatement":
        if (node.left.type === "VariableDeclaration") loops.add(node.left);
        else {
          for (const { node: name } of patternNames(node.left)) assignments.push({ name: name.name, value: null, path: [], scope, valueScope: scope });
          for (const member of patternMembers(node.left)) recordMutation(member, scope);
        }
        break;
    }
    if (isFunctionNode(node)) {
      node.params.forEach((param, index) => {
        for (const { node: name, path } of patternNames(param)) {
          declare(scope, name, "param", null, { path: path ?? [], uncertain: true, parameter: { function: node, index } });
        }
      });
    }
    const children = childrenOf(node);
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push({ node: children[index] as Node, scope });
  }

  function recordAssignment(node: AssignmentExpression, scope: Scope): void {
    if (node.left.type === "Identifier") {
      assignments.push({ name: node.left.name, value: node.operator === "=" ? node.right : null, path: [], scope, valueScope: scope });
    } else if (node.left.type !== "MemberExpression") {
      for (const { node: name, path } of patternNames(node.left)) assignments.push({ name: name.name, value: path ? node.right : null, path: path ?? [], scope, valueScope: scope });
    }
  }

  // Bundlers often declare first and assign inside an initialiser; exactly one assignment still means one value.
  for (const { name, value, path, scope, valueScope } of assignments) {
    const binding = scope.lookup(name);
    if (!binding) continue;
    binding.aliases.push(...held(value, valueScope));
    if (binding.uncertain) continue;
    if (value === null || binding.value !== null || binding.imported) {
      binding.uncertain = true;
      binding.value = null;
      binding.path = [];
    } else {
      binding.value = value;
      binding.valueScope = valueScope;
      binding.path = path;
    }
  }
  for (const { name, scope } of mutations) {
    const binding = scope.lookup(name);
    if (binding) binding.mutated = true;
  }
  return { root, byNode };
}

/** Depth-first walk that hands each node its scope and its ancestors, outermost first. The ancestors array is reused. */
export function walk(ast: Program, scopes: ScopeTree, visit: (node: Node, scope: Scope, ancestors: readonly Node[]) => void): void {
  const ancestors: Node[] = [];
  const stack: { node: Node; scope: Scope; depth: number }[] = [{ node: ast, scope: scopes.root, depth: 0 }];
  while (stack.length > 0) {
    const { node, scope: outer, depth } = stack.pop() as { node: Node; scope: Scope; depth: number };
    const scope = scopes.byNode.get(node) ?? outer;
    ancestors.length = depth;
    visit(node, scope, ancestors);
    ancestors.push(node);
    const children = childrenOf(node);
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push({ node: children[index] as Node, scope, depth: depth + 1 });
  }
}
