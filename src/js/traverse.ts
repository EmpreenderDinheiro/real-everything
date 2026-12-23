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
export function literalText(node: Node | null | undefined, depth = 0): string | null {
  if (!node || depth > 40) return null;
  if (node.type === "Literal") return typeof node.value === "string" ? node.value : null;
  if (node.type === "TemplateLiteral") return node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join(GAP);
  if (node.type === "BinaryExpression" && node.operator === "+" && node.left.type !== "PrivateIdentifier") {
    const left = literalText(node.left, depth + 1);
    const right = literalText(node.right, depth + 1);
    return left === null && right === null ? null : (left ?? GAP) + (right ?? GAP);
  }
  return null;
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
