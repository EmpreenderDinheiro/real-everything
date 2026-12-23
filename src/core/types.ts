/** Where in the analysed artifact an observation was made. Paths are relative to the analysed target. */
export interface Evidence {
  file: string;
  line?: number;
  column?: number;
  /** Byte offset for binary files, UTF-16 offset for text files. */
  offset?: number;
  note?: string;
}

/**
 * confirmed: read directly from the artifact at the evidence pointer.
 * inferred: a conclusion drawn from one or more observations.
 * unverified: reported by something other than the artifact, or not checked yet.
 */
export type Confidence = "confirmed" | "inferred" | "unverified";

export interface OperationResult<T> {
  data: T;
  /** What the operation could not see or decide. An empty list means full coverage of the stated scope. */
  limitations: string[];
}

export class RevError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "RevError";
    this.code = code;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
