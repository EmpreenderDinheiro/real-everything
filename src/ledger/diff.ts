export interface Change {
  path: string;
  before?: unknown;
  after?: unknown;
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** Rows are matched by identity, not position, so an insertion does not shift everything after it. */
function identity(value: unknown): string | null {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (!isObject(value)) return null;
  for (const key of ["id", "path", "channel", "name", "file"]) if (typeof value[key] === "string") return value[key];
  return null;
}

function keyed(list: readonly unknown[]): Map<string, unknown> | null {
  const result = new Map<string, unknown>();
  for (const item of list) {
    const key = identity(item);
    if (key === null || result.has(key)) return null;
    result.set(key, item);
  }
  return result;
}

/** Structural difference of two JSON values. `ignore` names keys that change without meaning, such as line numbers. */
export function diffValues(before: unknown, after: unknown, ignore: ReadonlySet<string> = new Set(), path = ""): Change[] {
  if (Array.isArray(before) && Array.isArray(after)) {
    const left = keyed(before);
    const right = keyed(after);
    if (!left || !right) return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ path, before, after }];
    return diffMaps(left, right, ignore, path);
  }
  if (isObject(before) && isObject(after)) {
    const entries = (value: Record<string, unknown>): Map<string, unknown> => new Map(Object.entries(value).filter(([key, item]) => !ignore.has(key) && item !== undefined));
    return diffMaps(entries(before), entries(after), ignore, path);
  }
  return Object.is(before, after) ? [] : [{ path, before, after }];
}

function diffMaps(before: Map<string, unknown>, after: Map<string, unknown>, ignore: ReadonlySet<string>, path: string): Change[] {
  const changes: Change[] = [];
  const at = (key: string): string => `${path}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
  for (const [key, value] of before) {
    // Not push(...list), which overflows the stack on long lists.
    if (after.has(key)) for (const change of diffValues(value, after.get(key), ignore, at(key))) changes.push(change);
    else changes.push({ path: at(key), before: value });
  }
  for (const [key, value] of after) if (!before.has(key)) changes.push({ path: at(key), after: value });
  return changes;
}
