import { type AnyNode, type Program, parse } from "acorn";
import type { Evidence } from "../core/types.ts";

export type Node = AnyNode;

export interface ParsedFile {
  file: string;
  code: string;
  ast: Program;
  /** Turns a character offset into an evidence pointer. */
  at(offset: number, note?: string): Evidence;
}

/** Throws a SyntaxError when the text is neither a module nor a script. */
export function parseFile(file: string, code: string): ParsedFile {
  const options = { ecmaVersion: "latest", allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true } as const;
  let ast: Program;
  try {
    ast = parse(code, { ...options, sourceType: "module" });
  } catch {
    ast = parse(code, { ...options, sourceType: "script" });
  }
  const at = lineIndex(code);
  return { file, code, ast, at: (offset, note) => ({ file, ...at(offset), offset, ...(note === undefined ? {} : { note }) }) };
}

export function lineIndex(text: string): (offset: number) => { line: number; column: number } {
  const starts = [0];
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) starts.push(index + 1);
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if ((starts[middle] as number) <= offset) low = middle;
      else high = middle - 1;
    }
    return { line: low + 1, column: offset - (starts[low] as number) + 1 };
  };
}

function isNode(value: unknown): value is Node {
  return value !== null && typeof value === "object" && typeof (value as { type?: unknown }).type === "string";
}

export function childrenOf(node: Node): Node[] {
  const result: Node[] = [];
  for (const key in node) {
    if (key === "type" || key === "start" || key === "end") continue;
    const value = (node as unknown as Record<string, unknown>)[key];
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) result.push(item);
    } else if (isNode(value)) result.push(value);
  }
  return result;
}

export function isJavaScript(file: string): boolean {
  return /\.(?:js|mjs|cjs)$/i.test(file);
}
