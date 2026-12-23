/**
 * What code does to a value after it is written: assignments to its properties, and variables that only
 * receive a value on some paths.
 */
import { type JsProgram, propertyName } from "../js/program.ts";
import type { Node } from "../js/parse.ts";
import { type Binding, isFunctionNode, walk } from "../js/scope.ts";
import { COMPUTED, type Located, conditionOf } from "./values.ts";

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
  /** Assignments to `x.webPreferences` or below it, whatever `x` is. */
  preferences: (Write & { at: Located })[];
}

/** Deeply nested code would otherwise make this quadratic. */
const MAX_CLIMB = 64;

/** What it takes to reach a node, climbing to `top`. Crossing a function counts only when `top` lies outside it. */
export function reachCondition(program: JsProgram, at: Located, ancestors: readonly Node[], top: Node | null): string | null {
  const found: string[] = [];
  let child = at.node;
  for (let depth = ancestors.length - 1; depth >= 0 && ancestors.length - depth <= MAX_CLIMB; depth -= 1) {
    const parent = ancestors[depth] as Node;
    if (parent === top) break;
    if (parent.type === "IfStatement" || parent.type === "ConditionalExpression") {
      if (child !== parent.test) found.push(conditionOf(program, { ...at, node: parent.test }, child === parent.alternate));
    } else if (parent.type === "LogicalExpression") {
      if (child === parent.right) found.push(parent.operator === "&&" ? conditionOf(program, { ...at, node: parent.left }) : COMPUTED);
    } else if (parent.type === "SwitchCase" || parent.type === "CatchClause" || parent.type === "TryStatement" || /^(?:For|While|DoWhile)/.test(parent.type)) {
      found.push(COMPUTED);
    } else if (isFunctionNode(parent)) {
      if (top === null) break;
      // `var init = helper(() => { x = … })` is how bundlers write lazy module initialisers, not a choice.
      const lazy = ancestors[depth - 1]?.type === "CallExpression" && ancestors[depth - 2]?.type === "VariableDeclarator";
      if (!lazy) found.push(COMPUTED);
    }
    child = parent;
  }
  return found.length > 0 ? [...new Set(found.reverse())].join(" and ") : null;
}

export function indexWrites(program: JsProgram): Writes {
  const writes: Writes = { properties: new Map(), conditional: new Map(), preferences: [] };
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
        const write: Write = { path, value: value && { module, scope, node: value }, condition: reachCondition(program, here, ancestors, null) };
        // A write through `const q = p` is also a write to p.
        const pending = base.type === "Identifier" ? [program.resolve(module, scope, base.name)] : [];
        const seen = new Set<Binding>();
        for (let found = pending.pop(); found !== undefined && seen.size < 8; found = pending.pop()) {
          if (!found || seen.has(found.binding)) continue;
          seen.add(found.binding);
          const list = writes.properties.get(found.binding);
          if (!list) writes.properties.set(found.binding, [write]);
          else if (list.length < 256) list.push(write);
          for (const alias of found.binding.aliases.slice(0, 8)) pending.push(program.resolve(found.module, alias.scope, alias.name));
        }
        if (path.includes("webPreferences")) writes.preferences.push({ ...write, at: here });
      };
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
