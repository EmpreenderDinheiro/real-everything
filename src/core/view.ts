import { z } from "zod";
import { RevError } from "./types.ts";

/** Narrows a large result: pick a part by JSON pointer, keep matching rows, then page. */
export const viewSchema = z.strictObject({
  pointer: z.string().optional().describe("JSON pointer into the result, for example /entries; the first slash is optional"),
  contains: z.string().optional().describe("Keep only list rows whose JSON contains this text, ignoring case"),
  offset: z.int().min(0).optional().describe("Rows to skip"),
  limit: z.int().min(1).optional().describe("Rows to return at most"),
});
export type View = z.output<typeof viewSchema>;

export interface Page {
  value: unknown;
  /** Present when the selected value is a list. */
  page?: { total: number; matched: number; offset: number; returned: number; nextOffset: number | null };
}

export function isEmptyView(view: View): boolean {
  return Object.values(view).every((value) => value === undefined);
}

export function applyView(data: unknown, view: View): Page {
  let value = data;
  const pointer = view.pointer ?? "";
  // Git Bash on Windows rewrites arguments that start with a slash, so the first one may be left out.
  for (const raw of pointer === "" ? [] : pointer.replace(/^\//, "").split("/")) {
    const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) {
      const available = value !== null && typeof value === "object" && !Array.isArray(value) ? ` Available: ${Object.keys(value).slice(0, 40).join(", ")}` : "";
      throw new RevError("bad_pointer", `Nothing at "${view.pointer}" (missing "${key}").${available}`);
    }
    value = (value as Record<string, unknown>)[key];
  }
  if (!Array.isArray(value)) {
    if (view.contains !== undefined || view.offset !== undefined || view.limit !== undefined) {
      throw new RevError("not_a_list", "contains, offset and limit need a pointer to a list.");
    }
    return { value };
  }
  const needle = view.contains?.toLowerCase();
  const matched = needle === undefined ? value : value.filter((row) => JSON.stringify(row).toLowerCase().includes(needle));
  const offset = view.offset ?? 0;
  const rows = matched.slice(offset, view.limit === undefined ? undefined : offset + view.limit);
  const end = offset + rows.length;
  return { value: rows, page: { total: value.length, matched: matched.length, offset, returned: rows.length, nextOffset: end < matched.length ? end : null } };
}

/** Shape of a result without its rows, for when the full value is too large to deliver. */
export function outline(value: unknown, depth = 3): unknown {
  if (Array.isArray(value)) return `list of ${value.length}`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value);
    if (depth === 0) return `object with ${entries.length} keys`;
    return Object.fromEntries(entries.slice(0, 60).map(([key, item]) => [key, outline(item, depth - 1)]));
  }
  return typeof value === "string" && value.length > 120 ? `${value.slice(0, 119)}…` : value;
}
