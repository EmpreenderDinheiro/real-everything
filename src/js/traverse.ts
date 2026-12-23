import { type Node, childrenOf } from "./parse.ts";
import { propertyName } from "./program.ts";

/** Depth-first in source order without building scopes. An explicit stack, because bundles nest deeply. The ancestors array is reused. */
export function traverse(root: Node, visit: (node: Node, ancestors: readonly Node[]) => void): void {
  const ancestors: Node[] = [];
  const stack: { node: Node; depth: number }[] = [{ node: root, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop() as { node: Node; depth: number };
    ancestors.length = depth;
    visit(node, ancestors);
    ancestors.push(node);
    const children = childrenOf(node);
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push({ node: children[index] as Node, depth: depth + 1 });
  }
}

/** Stands for a part of a string that is only known at run time. */
export const GAP = "\u0000";

/** Text of a literal, template or concatenation, with gaps; null when no part of it is written down. */
export function literalText(node: Node | null | undefined): string | null {
  if (!node) return null;
  const parts: string[] = [];
  let written = false;
  // An explicit stack: a concatenation nests once per part, and none may be lost.
  const pending: Node[] = [node];
  while (pending.length > 0) {
    const part = pending.pop() as Node;
    if (part.type === "BinaryExpression" && part.operator === "+" && part.left.type !== "PrivateIdentifier") {
      pending.push(part.right, part.left);
      continue;
    }
    let text: string | null = null;
    if (part.type === "Literal") text = typeof part.value === "string" ? part.value : null;
    else if (part.type === "TemplateLiteral") text = part.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join(GAP);
    written ||= text !== null;
    parts.push(text ?? GAP);
  }
  return written ? parts.join("") : null;
}

export function keyName(property: Node): string | null {
  if (property.type !== "Property" || property.computed) return null;
  return property.key.type === "Identifier" ? property.key.name : property.key.type === "Literal" ? String(property.key.value) : null;
}

/** Plainly named properties of an object literal. */
export function properties(node: Node): Map<string, Node> {
  const result = new Map<string, Node>();
  if (node.type !== "ObjectExpression") return result;
  for (const property of node.properties) {
    const key = keyName(property);
    if (key !== null && property.type === "Property") result.set(key, property.value);
  }
  return result;
}

/** The last name of what is called: `track` for `track()`, `a.b.track()` and `(0, m.track)()`. */
export function calleeName(node: Node): string | null {
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression") return propertyName(node);
  if (node.type === "SequenceExpression") return calleeName(node.expressions.at(-1) as Node);
  if (node.type === "ChainExpression" || node.type === "ParenthesizedExpression") return calleeName(node.expression);
  return null;
}

/** "window.localStorage" for a plain member chain, null for anything else. */
export function dotted(node: Node, depth = 0): string | null {
  if (depth > 8) return null;
  if (node.type === "Identifier") return node.name;
  if (node.type === "MetaProperty") return `${node.meta.name}.${node.property.name}`;
  if (node.type === "ThisExpression") return "this";
  if (node.type === "ChainExpression") return dotted(node.expression, depth + 1);
  if (node.type !== "MemberExpression" || node.object.type === "Super") return null;
  const base = dotted(node.object, depth + 1);
  const key = propertyName(node);
  return base === null || key === null ? null : `${base}.${key}`;
}
