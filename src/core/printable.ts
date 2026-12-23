import type { Evidence } from "./types.ts";
import { excerpt, looksLikeSecret } from "./redact.ts";

/** A value as it may appear in a report: a short excerpt, or null when it looks like a secret. */
export function printable(text: string, max = 80): string | null {
  return looksLikeSecret(text) ? null : excerpt(text, max);
}

export interface Row<T> {
  value: T;
  count: number;
  evidence: Evidence[];
}

/** Deduplicates observations and counts them. A Map, because names such as `__proto__` come from the analysed file. */
export class Tally<T extends object> {
  private readonly rows = new Map<string, Row<T>>();
  occurrences = 0;

  add(key: string, value: T, evidence: Evidence): T {
    this.occurrences += 1;
    let row = this.rows.get(key);
    if (!row) this.rows.set(key, (row = { value, count: 0, evidence: [] }));
    row.count += 1;
    if (row.evidence.length < 3) row.evidence.push(evidence);
    return row.value;
  }

  get size(): number {
    return this.rows.size;
  }

  /** Most frequent first. */
  list(limit = Number.POSITIVE_INFINITY): (T & { count: number; evidence: Evidence[] })[] {
    return [...this.rows]
      .sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : 1))
      .slice(0, limit)
      .map(([, row]) => ({ ...row.value, count: row.count, evidence: row.evidence }));
  }
}
