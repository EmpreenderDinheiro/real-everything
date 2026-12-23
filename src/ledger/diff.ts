export interface Change {
  path: string;
  before?: unknown;
  after?: unknown;
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

const IDENTITY_KEYS = ["path", "channel", "direction", "scope", "name", "table", "change", "column", "from", "to", "kind", "method", "scheme", "host", "prop", "text", "key", "store", "code", "event", "handler", "accelerator", "global", "fuse", "source"];

/** Rows are matched by identity, not position, so an insertion does not shift everything after it. */
function identity(value: unknown): string | null {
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

/** The same text for the same data, whatever the order of its keys. */
function canonical(value: unknown, ignore: ReadonlySet<string>): string {
  return JSON.stringify(value, (_, item: unknown) =>
    isObject(item)
      ? Object.fromEntries(
          Object.entries(item)
            .filter(([key]) => !ignore.has(key))
            .sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : item,
  );
}

function matcher(list: readonly string[]): (item: string) => boolean {
  const left = new Map<string, number>();
  for (const item of list) left.set(item, (left.get(item) ?? 0) + 1);
  return (item) => {
    const count = left.get(item) ?? 0;
    if (count > 0) left.set(item, count - 1);
    return count > 0;
  };
}

/** Texts that came or went are listed one by one. When those that stayed are in another order, both lists are given. */
function diffStrings(before: readonly string[], after: readonly string[], path: string): Change[] {
  const [inAfter, inBefore] = [matcher(after), matcher(before)];
  const stayed: string[] = [];
  const changes: Change[] = [];
  for (const item of before) {
    if (inAfter(item)) stayed.push(item);
    else changes.push({ path: pathTo(path, item), before: item });
  }
  let next = 0;
  for (const item of after) {
    if (!inBefore(item)) changes.push({ path: pathTo(path, item), after: item });
    else if (item !== stayed[next++]) return [{ path, before, after }];
  }
  return changes;
}

const pathTo = (path: string, key: string): string => `${path}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;

/** Structural difference of two JSON values. Rows are compared without their order. `ignore` names keys that change without meaning, such as line numbers. */
export function diffValues(before: unknown, after: unknown, ignore: ReadonlySet<string> = new Set(), path = ""): Change[] {
  if (Array.isArray(before) && Array.isArray(after)) {
    const all = (test: (item: unknown) => boolean): boolean => before.every(test) && after.every(test);
    if (all((item) => typeof item === "string")) return diffStrings(before as string[], after as string[], path);
    // Numbers, flags and mixed lists, such as a size or the arguments of a call, mean something by their position.
    if (!all(isObject)) return canonical(before, ignore) === canonical(after, ignore) ? [] : [{ path, before, after }];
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
  const text = (value: unknown): string => canonical(value, ignore);
  const left = new Map<string, unknown[]>();
  for (const item of before) {
    const key = text(item);
    const same = left.get(key);
    if (same) same.push(item);
    else left.set(key, [item]);
  }
  const taken = (items: unknown[] | undefined): boolean => items !== undefined && items.length > 0 && (items.pop(), true);
  const added = after.filter((item) => !taken(left.get(text(item))));
  const removed = [...left.values()].flat();
  return [...removed.map((item) => ({ path, before: item })), ...added.map((item) => ({ path, after: item }))];
}

function diffMaps(before: Map<string, unknown>, after: Map<string, unknown>, ignore: ReadonlySet<string>, path: string): Change[] {
  const changes: Change[] = [];
  const at = (key: string): string => pathTo(path, key);
  for (const [key, value] of before) {
    // Not push(...list), which overflows the stack on long lists.
    if (after.has(key)) for (const change of diffValues(value, after.get(key), ignore, at(key))) changes.push(change);
    else changes.push({ path: at(key), before: value });
  }
  for (const [key, value] of after) if (!before.has(key)) changes.push({ path: at(key), after: value });
  return changes;
}
