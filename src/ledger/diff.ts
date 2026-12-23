export interface Change {
  path: string;
  before?: unknown;
  after?: unknown;
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

const IDENTITY_KEYS = ["path", "channel", "direction", "scope", "name", "table", "change", "column", "from", "to", "kind", "method", "scheme", "host", "prop", "text", "key", "store", "code", "event", "handler", "accelerator", "global", "fuse", "source"];

/** Rows are matched by identity, not position, so an insertion does not shift everything after it. */
function identity(value: unknown): string | null {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (!isObject(value)) return null;
  if (typeof value.id === "string") return value.id;
  // One field may repeat, such as a channel used in both directions, so all that tell rows apart are joined.
  const parts = IDENTITY_KEYS.flatMap((key) => (typeof value[key] === "string" ? [value[key]] : []));
  // A value tells unnamed rows apart; in a named row it is what changes.
  if (typeof value.name !== "string" && typeof value.value === "string") parts.push(value.value);
  return parts.length > 0 ? parts.join(" ") : null;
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
    if (left && right) return diffMaps(left, right, ignore, path);
    return diffBags(before, after, ignore, path);
  }
  if (isObject(before) && isObject(after)) {
    const entries = (value: Record<string, unknown>): Map<string, unknown> => new Map(Object.entries(value).filter(([key, item]) => !ignore.has(key) && item !== undefined));
    return diffMaps(entries(before), entries(after), ignore, path);
  }
  return Object.is(before, after) ? [] : [{ path, before, after }];
}

/** Lists whose rows cannot be told apart by name: what is on both sides cancels out, and the rest is reported. */
function diffBags(before: readonly unknown[], after: readonly unknown[], ignore: ReadonlySet<string>, path: string): Change[] {
  const text = (value: unknown): string => JSON.stringify(value, (key, item: unknown) => (ignore.has(key) ? undefined : item));
  const left = new Map<string, unknown[]>();
  for (const item of before) left.set(text(item), [...(left.get(text(item)) ?? []), item]);
  const taken = (items: unknown[] | undefined): boolean => items !== undefined && items.length > 0 && (items.pop(), true);
  const added = after.filter((item) => !taken(left.get(text(item))));
  const removed = [...left.values()].flat();
  return [...removed.map((item) => ({ path, before: item })), ...added.map((item) => ({ path, after: item }))];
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
