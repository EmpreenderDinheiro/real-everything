import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { RevError } from "./types.ts";

/** Which parts of the disk an operation may touch. `null` means no restriction (the CLI, where the person typed the path). */
export interface Policy {
  readRoots: readonly string[] | null;
  writeRoots: readonly string[] | null;
}

export const UNRESTRICTED: Policy = { readRoots: null, writeRoots: null };

export function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

async function realRoots(roots: readonly string[]): Promise<string[]> {
  return Promise.all(roots.map(async (root) => realpath(root).catch(() => path.resolve(root))));
}

/** Resolves links first, so a link inside an allowed root cannot point outside it. */
export async function resolveReadable(policy: Policy, input: string): Promise<string> {
  let real: string;
  try {
    real = await realpath(path.resolve(input));
  } catch {
    throw new RevError("not_found", `No such file or directory: ${input}`);
  }
  if (policy.readRoots && !(await realRoots(policy.readRoots)).some((root) => isInside(root, real))) {
    throw new RevError("outside_roots", `Path is outside the allowed read roots: ${input}`);
  }
  return real;
}

/** The target may not exist yet, so the nearest existing ancestor is what gets resolved. */
export async function resolveWritable(policy: Policy, input: string): Promise<string> {
  const absolute = path.resolve(input);
  const missing: string[] = [];
  let existing = absolute;
  let real: string | undefined;
  while (real === undefined) {
    try {
      real = await realpath(existing);
    } catch {
      // A link whose target is missing also fails to resolve, and writing through it would create that target.
      if (await lstat(existing).then(() => true, () => false)) throw new RevError("outside_roots", `Not writable through a broken link: ${input}`);
      const parent = path.dirname(existing);
      if (parent === existing) throw new RevError("not_found", `No existing ancestor for ${input}`);
      missing.unshift(path.basename(existing));
      existing = parent;
    }
  }
  const resolved = path.join(real, ...missing);
  if (policy.writeRoots && !(await realRoots(policy.writeRoots)).some((root) => isInside(root, resolved))) {
    throw new RevError("outside_roots", `Path is outside the allowed write roots: ${input}`);
  }
  return resolved;
}
