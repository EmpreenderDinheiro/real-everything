import { createHash } from "node:crypto";
import { z } from "zod";
import { type Operation, type OperationContext, defineOperation } from "../core/operation.ts";
import { readTarget, withSource } from "../core/source.ts";
import { RevError, errorMessage } from "../core/types.ts";
import { diffValues } from "../ledger/diff.ts";

export const SNAPSHOT_FORMAT = "real-everything/app-snapshot";

const snapshotSchema = z.strictObject({
  format: z.literal(SNAPSHOT_FORMAT),
  formatVersion: z.literal(1),
  app: z.strictObject({ name: z.string().nullable(), version: z.string().nullable() }),
  files: z.array(z.strictObject({ path: z.string(), size: z.number(), sha256: z.string() })),
  sections: z.record(z.string(), z.unknown()),
});
export type Snapshot = z.output<typeof snapshotSchema>;

const HASHED_AT_ONCE = 4;

/** Positions, sizes and minified names move with every build, so they say nothing about behaviour. */
const POSITION_KEYS = new Set(["evidence", "line", "column", "endLine", "offset", "registrations", "removals", "uses", "via", "files", "file", "bytes", "chunks", "root", "searched", "parsed"]);

/** Bundlers put a content hash in file names; without it the same chunk of two builds has the same name. */
export function stableName(file: string): string {
  return file.replace(/[-.](?=[\w-]*[A-Z0-9_])[\w-]{8}(?=\.[a-z0-9]+$)/, "");
}

async function takeSnapshot(context: OperationContext, target: string, sections: readonly Operation[]): Promise<{ snapshot: Snapshot; limitations: string[] }> {
  const limitations: string[] = [];
  const { app, files } = await withSource(context.policy, target, async (source) => {
    limitations.push(...source.problems);
    const manifest = source.files.some((file) => file.path === "package.json") ? (JSON.parse(await source.readText("package.json")) as { productName?: unknown; name?: unknown; version?: unknown }) : {};
    const text = (...values: unknown[]): string | null => values.find((value) => typeof value === "string") as string | undefined ?? null;
    // Opening a file is slow when a virus scanner looks at it first, so a few are read at a time.
    const digests = new Map<string, string>();
    const queue = source.files.values();
    const worker = async (): Promise<void> => {
      for (const { path } of queue) {
        try {
          digests.set(path, createHash("sha256").update(await source.read(path)).digest("hex"));
        } catch (error) {
          limitations.push(`Not hashed: ${path}: ${errorMessage(error)}`);
        }
      }
    };
    await Promise.all(Array.from({ length: HASHED_AT_ONCE }, worker));
    const rows = source.files.flatMap(({ path, size }) => {
      const sha256 = digests.get(path);
      return sha256 === undefined ? [] : [{ path, size, sha256 }];
    });
    return { app: { name: text(manifest.productName, manifest.name), version: text(manifest.version) }, files: rows };
  });
  const results: Record<string, unknown> = {};
  for (const operation of sections) {
    try {
      const result = await operation.run({ target }, context);
      results[operation.name] = result.data;
      limitations.push(...result.limitations.map((limitation) => `${operation.name}: ${limitation}`));
    } catch (error) {
      limitations.push(`${operation.name} did not run: ${errorMessage(error)}`);
    }
  }
  return { snapshot: { format: SNAPSHOT_FORMAT, formatVersion: 1, app, files, sections: results }, limitations };
}

function diffFiles(before: Snapshot["files"], after: Snapshot["files"]) {
  const group = (files: Snapshot["files"]): Map<string, Snapshot["files"]> => {
    const result = new Map<string, Snapshot["files"]>();
    for (const file of files) result.set(stableName(file.path), [...(result.get(stableName(file.path)) ?? []), file]);
    return result;
  };
  const left = group(before);
  const right = group(after);
  const digest = (files: Snapshot["files"]): string => files.map((file) => file.sha256).sort().join();
  const size = (files: Snapshot["files"]): number => files.reduce((sum, file) => sum + file.size, 0);
  return {
    added: [...right].filter(([name]) => !left.has(name)).map(([name, files]) => ({ path: name, size: size(files) })),
    removed: [...left].filter(([name]) => !right.has(name)).map(([name, files]) => ({ path: name, size: size(files) })),
    changed: [...right].flatMap(([name, files]) => {
      const old = left.get(name);
      return old && digest(old) !== digest(files) ? [{ path: name, before: size(old), after: size(files) }] : [];
    }),
  };
}

/** The sections are passed in, because the registry that lists them also lists these operations. */
export function snapshotOperations(sections: readonly Operation[]): Operation[] {
  const load = async (context: OperationContext, input: string): Promise<{ snapshot: Snapshot; limitations: string[] }> => {
    if (!/\.json$/i.test(input)) return takeSnapshot(context, input, sections);
    const { bytes } = await readTarget(context.policy, input);
    let value: unknown;
    try {
      value = JSON.parse(bytes.toString("utf8"));
    } catch {
      throw new RevError("bad_json", `Not valid JSON: ${input}`);
    }
    // A file saved with --out wraps the snapshot in its envelope.
    const parsed = snapshotSchema.safeParse(value !== null && typeof value === "object" && "data" in value ? value.data : value);
    if (!parsed.success) throw new RevError("bad_snapshot", `Not an application snapshot: ${input}`);
    return { snapshot: parsed.data, limitations: [] };
  };
  return [
    defineOperation({
      name: "app.snapshot",
      title: "Record everything known about an app version",
      description: `Runs the application analyses (${sections.map((operation) => operation.name).join(", ")}) and records the results with a hash of every file. Save it with --out or output_file to compare a later version with it.`,
      input: { target: z.string().min(1).describe("asar archive, installed application or extracted directory") },
      positional: ["target"],
      run: async (input, context) => {
        const { snapshot, limitations } = await takeSnapshot(context, input.target, sections);
        return { data: snapshot, limitations };
      },
    }),
    defineOperation({
      name: "app.diff",
      title: "Compare two versions of an app",
      description: "Compares two applications, or two saved snapshots: files added, removed and changed, and what changed in each analysis (channels, windows, routes, tokens and so on). Positions and content hashes in file names are ignored.",
      input: {
        before: z.string().min(1).describe("Older application, or a snapshot saved as .json"),
        after: z.string().min(1).describe("Newer application, or a snapshot saved as .json"),
      },
      positional: ["before", "after"],
      run: async (input, context) => {
        const before = await load(context, input.before);
        const after = await load(context, input.after);
        const limitations = [...before.limitations.map((text) => `before: ${text}`), ...after.limitations.map((text) => `after: ${text}`)];
        const names = new Set([...Object.keys(before.snapshot.sections), ...Object.keys(after.snapshot.sections)]);
        const changes: Record<string, unknown> = {};
        for (const name of names) {
          const [left, right] = [before.snapshot.sections[name], after.snapshot.sections[name]];
          if (left === undefined || right === undefined) limitations.push(`${name} is missing on one side and was not compared.`);
          else changes[name] = diffValues(left, right, POSITION_KEYS);
        }
        return { data: { before: before.snapshot.app, after: after.snapshot.app, files: diffFiles(before.snapshot.files, after.snapshot.files), changes }, limitations };
      },
    }),
  ];
}
