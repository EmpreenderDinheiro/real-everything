/**
 * What code does to a value after it is written: assignments to its properties, and variables that only
 * receive a value on some paths.
 */
import { type JsProgram, propertyName } from "../js/program.ts";
import { type Node, childrenOf } from "../js/parse.ts";
import { type Binding, isFunctionNode, walk } from "../js/scope.ts";
import { COMPUTED, type Located, conditionOf, follow } from "./values.ts";

export interface Write {
  /** Property names from the variable down; null where the name is computed or anything may be written. */
  path: (string | null)[];
  /** Null when the value cannot be seen, as for `delete`. */
  value: Located | null;
  condition: string | null;
}

export interface Writes {
  properties: Map<Binding, Write[]>;
  /** Variables assigned only on some paths, with what that takes. */
  conditional: Map<Binding, string>;
  /** Variables handed to a function, which may write to the object. */
  passed: Set<Binding>;
  /** Assignments to `x.webPreferences` or below it, whatever `x` is. */
  preferences: (Write & { at: Located })[];
}

/** Deeply nested code would otherwise make this quadratic. */
const MAX_CLIMB = 64;
const MAX_WRITES = 256;
const WINDOWS = /^(?:BrowserWindow|BaseWindow|WebContentsView|BrowserView)$/;

/** One test decides many writes, so what it says is remembered. */
const conditions = new WeakMap<Node, [string?, string?]>();
function testCondition(program: JsProgram, at: Located, negate: boolean): string {
  let known = conditions.get(at.node);
  if (!known) conditions.set(at.node, (known = []));
  return (known[negate ? 1 : 0] ??= conditionOf(program, at, negate));
}

/** `helper = (fn) => () => … fn() …`, which runs what it is given once, when first needed. */
function isLazyHelper(program: JsProgram, at: Located, call: Node): boolean {
  if (call.type !== "CallExpression" || call.callee.type !== "Identifier") return false;
  const helper = program.functionOf(at.module, at.scope, call.callee)?.node;
  const given = helper?.params[0];
  if (!helper || given?.type !== "Identifier") return false;
  const returned = helper.body.type === "BlockStatement" ? helper.body.body.find((statement) => statement.type === "ReturnStatement")?.argument : helper.body;
  if (!returned || !isFunctionNode(returned as Node)) return false;
  const pending: Node[] = [returned as Node];
  for (let seen = 0; pending.length > 0 && seen < 500; seen += 1) {
    const current = pending.pop() as Node;
    if (current.type === "CallExpression") {
      let callee = current.callee as Node;
      if (callee.type === "SequenceExpression") callee = callee.expressions.at(-1) as Node;
      if (callee.type === "MemberExpression") callee = callee.object as Node;
      if (callee.type === "Identifier" && callee.name === given.name) return true;
    }
    // A call from inside another function, as a debounce makes, happens at some other time.
    pending.push(...childrenOf(current).filter((child) => !isFunctionNode(child)));
  }
  return false;
}

/** What it takes to reach a node, climbing to `top`. Crossing a function counts only when `top` lies outside it. */
export function reachCondition(program: JsProgram, at: Located, ancestors: readonly Node[], top: Node | null): string | null {
  const found: string[] = [];
  let child = at.node;
  for (let depth = ancestors.length - 1; depth >= 0 && ancestors.length - depth <= MAX_CLIMB; depth -= 1) {
    const parent = ancestors[depth] as Node;
    if (parent === top) break;
    if (parent.type === "IfStatement" || parent.type === "ConditionalExpression") {
      if (child !== parent.test) found.push(testCondition(program, { ...at, node: parent.test }, child === parent.alternate));
    } else if (parent.type === "LogicalExpression") {
      if (child === parent.right) found.push(parent.operator === "&&" ? testCondition(program, { ...at, node: parent.left }, false) : COMPUTED);
    } else if (parent.type === "SwitchCase" || parent.type === "CatchClause" || parent.type === "TryStatement" || /^(?:For|While|DoWhile)/.test(parent.type)) {
      found.push(COMPUTED);
    } else if (isFunctionNode(parent)) {
      if (top === null) break;
      // Bundlers write lazy module initialisers as `helper(() => { x = … })`, or with the function in an object.
      const call = ancestors[depth - 1]?.type === "Property" ? ancestors[depth - 3] : ancestors[depth - 1];
      if (!call || !isLazyHelper(program, at, call)) found.push(COMPUTED);
    }
    child = parent;
  }
  return found.length > 0 ? [...new Set(found.reverse())].join(" and ") : null;
}

export function indexWrites(program: JsProgram): Writes {
  const writes: Writes = { properties: new Map(), conditional: new Map(), passed: new Set(), preferences: [] };
  for (const module of program.modules.values()) {
    walk(module.ast, module.scopes, (node, scope, ancestors) => {
      const here = { module, scope, node };
      const onProperty = (target: Node, value: Node | null, extra: (string | null)[] = []): void => {
        const path: (string | null)[] = [...extra];
        let base = target;
        while (base.type === "MemberExpression" && path.length < 16) {
          path.unshift(propertyName(base));
          base = base.object as Node;
        }
        if (path.length === 0) return;
        // The limit is checked first: working out a condition is the expensive part.
        const targets = (base.type === "Identifier" ? heldBy(base.name) : []).filter((binding) => (writes.properties.get(binding)?.length ?? 0) < MAX_WRITES);
        const preference = path.includes("webPreferences");
        if (targets.length === 0 && !preference) return;
        const write: Write = { path, value: value && { module, scope, node: value }, condition: reachCondition(program, here, ancestors, null) };
        for (const binding of targets) {
          const list = writes.properties.get(binding);
          if (list) list.push(write);
          else writes.properties.set(binding, [write]);
        }
        if (preference) writes.preferences.push({ ...write, at: here });
      };
      /** A name's binding and those it may share an object with: a write through `const q = p` is also a write to p. */
      const heldBy = (name: string): Binding[] => {
        const pending = [program.resolve(module, scope, name)];
        const seen = new Set<Binding>();
        for (let found = pending.pop(); found !== undefined && seen.size < 8; found = pending.pop()) {
          if (!found || seen.has(found.binding)) continue;
          seen.add(found.binding);
          for (const held of found.binding.aliases.slice(0, 8)) {
            for (const other of [...held.names].slice(0, 8)) pending.push(program.resolve(found.module, held.scope, other));
          }
        }
        return [...seen];
      };
      const passRoot = (member: Node): void => {
        let root = member;
        for (let hops = 0; hops < 16 && root.type === "MemberExpression"; hops += 1) root = root.object as Node;
        if (root.type === "Identifier") pass(root, false);
      };
      const pass = (argument: Node, nested: boolean): void => {
        if (argument.type === "Identifier") for (const binding of heldBy(argument.name)) writes.passed.add(binding);
        else if (argument.type === "MemberExpression") {
          // `harden(c.win)` can change what c holds, unless what is passed is plainly not an object.
          const { type } = follow(program, { module, scope, node: argument }).node;
          if (type !== "Literal" && type !== "TemplateLiteral" && type !== "UnaryExpression") passRoot(argument);
        }
        else if (nested && argument.type === "ObjectExpression") for (const item of argument.properties) item.type === "Property" && pass(item.value as Node, false);
        else if (nested && argument.type === "ArrayExpression") for (const item of argument.elements) item && pass(item as Node, false);
      };
      if (node.type === "CallExpression" || node.type === "NewExpression") {
        const builtin = node.callee.type === "MemberExpression" && node.callee.object.type === "Identifier" && node.callee.object.name === "Object";
        // Logging reads its arguments and changes none of them.
        const logging = node.callee.type === "MemberExpression" && node.callee.object.type === "Identifier" && node.callee.object.name === "console" && !scope.lookup("console");
        // A method may change the object it is called on.
        if (!builtin && !logging && node.callee.type === "MemberExpression") passRoot(node.callee as Node);
        if (!builtin && !logging && node.arguments.length > 0 && !WINDOWS.test(program.electronMember(module, scope, node.callee as Node) ?? "")) {
          for (const argument of node.arguments.slice(0, 10)) pass(argument as Node, true);
        }
      }
      const onVariable = (name: string): void => {
        const binding = scope.lookup(name);
        if (!binding || writes.conditional.has(binding)) return;
        const condition = reachCondition(program, here, ancestors, binding.scope.node);
        if (condition) writes.conditional.set(binding, condition);
      };
      if (node.type === "AssignmentExpression") {
        if (node.left.type === "MemberExpression") onProperty(node.left, node.operator === "=" ? node.right : null);
        else if (node.left.type === "Identifier") onVariable(node.left.name);
      } else if (node.type === "UnaryExpression" && node.operator === "delete") {
        onProperty(node.argument, null);
      } else if (node.type === "VariableDeclarator" && node.init && node.id.type === "Identifier") {
        // `if (dev) var x = false` declares x for the whole function but assigns it on one path.
        const declaration = ancestors.at(-1);
        if (declaration?.type === "VariableDeclaration" && declaration.kind === "var") onVariable(node.id.name);
      } else if (node.type === "CallExpression" && node.callee.type === "MemberExpression" && node.callee.object.type === "Identifier" && node.callee.object.name === "Object" && propertyName(node.callee) === "assign") {
        const [target, ...sources] = node.arguments;
        if (!target || target.type === "SpreadElement") return;
        for (const source of sources) {
          if (source.type !== "ObjectExpression") onProperty(target as Node, null, [null]);
          else for (const property of source.properties) {
            if (property.type === "SpreadElement" || property.computed) onProperty(target as Node, null, [null]);
            else onProperty(target as Node, property.value as Node, [property.key.type === "Identifier" ? property.key.name : property.key.type === "Literal" ? String(property.key.value) : null]);
          }
        }
      }
    });
  }
  return writes;
}
