/**
 * One budget for everything an analysis lists. A few kilobytes of code that refers to itself can otherwise
 * describe hundreds of megabytes.
 */
export const LIMITS = { values: 50_000, members: 5000, channels: 5000 };

export class Output {
  private readonly left = { ...LIMITS };
  private readonly spent = new Set<keyof typeof LIMITS>();

  take(kind: keyof typeof LIMITS = "values"): boolean {
    if (this.left[kind] <= 0) {
      this.spent.add(kind);
      return false;
    }
    this.left[kind] -= 1;
    return true;
  }

  add<T>(list: T[], item: T): void {
    if (this.take()) list.push(item);
  }

  limitations(): string[] {
    return [...this.spent].map((kind) => `The analysis reached its limit of ${LIMITS[kind]} listed ${kind}; the rest is not shown.`);
  }
}
