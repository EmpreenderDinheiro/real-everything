import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { type Operation, type OperationContext, defineOperation } from "../core/operation.ts";
import { redact, redactDeep } from "../core/redact.ts";
import { type SourceFile, listFiles, readTarget, withSource } from "../core/source.ts";
import { RevError, errorMessage } from "../core/types.ts";
import { VERSION } from "../core/version.ts";
import { diffValues } from "../ledger/diff.ts";

export const SNAPSHOT_FORMAT = "real-everything/app-snapshot";

/** `sha256` is null for a file that could not be read. */
const fileList = z.array(z.strictObject({ path: z.string(), size: z.number(), sha256: z.string().nullable() }));
const snapshotSchema = z.strictObject({
  format: z.literal(SNAPSHOT_FORMAT),
  formatVersion: z.literal(1),
  /** Version of this toolkit: another one may see more or less in the same application. */
  tool: z.string(),
  app: z.strictObject({ name: z.string().nullable(), version: z.string().nullable() }),
  files: fileList,
  /** The files around the archive of an installed application; null when only an archive or a folder was given. */
  installation: fileList.nullable(),
  sections: z.record(z.string(), z.unknown()),
  /** Kept with the data, so that a later comparison knows what this side could not see. */
  limitations: z.array(z.string()),
});
export type Snapshot = z.output<typeof snapshotSchema>;

type FileList = z.output<typeof fileList>;

const HASHED_AT_ONCE = 4;
const MAX_UNREAD_LISTED = 5;
const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const MAX_SNAPSHOT_VALUES = 3_000_000;
const MAX_CHANGES = 10_000;
/** Describes the program around an archive, so an archive on its own has none. */
const NEEDS_INSTALLATION = "electron.runtime";

/** Positions, sizes and minified names move with every build, so they say nothing about behaviour. */
const POSITION_KEYS = new Set(["evidence", "line", "column", "endLine", "offset", "registrations", "removals", "uses", "via", "files", "file", "bytes", "chunks", "root", "searched", "parsed"]);

const HASH = /[-.]([\w-]{8}|[0-9a-f]{9,64})(?=\.[a-z0-9]+(?:\.map)?$)/;

/** Bundlers put a content hash in file names; without it the same chunk of two builds has the same name. */
export function stableName(file: string): string {
  return file.replace(HASH, (whole, hash: string) => {
    // Dates, sizes such as 1024x768, and words are part of the name.
    const isName = /^[\d_-]+$/.test(hash) || /^\d+x\d+$/.test(hash) || /^(?:[a-z_-]+|[A-Z_-]+|[A-Z]?[a-z]{2,}(?:[A-Z][a-z]{2,})*)$/.test(hash);
    return isName ? whole : "";
  });
}

/** Two names that look like secrets would both be cut to the same text, and one file be taken for the other. */
function distinctName(file: string): string {
  const shown = redact(file);
  return shown === file ? file : `${shown} (${createHash("sha256").update(file).digest("hex").slice(0, 8)})`;
}

async function hashFiles(files: readonly SourceFile[], digest: (file: string) => Promise<string>, limitations: string[]): Promise<FileList> {
  // Opening a file is slow when a virus scanner looks at it first, so a few are read at a time.
  const digests = new Map<string, string>();
  const unread: string[] = [];
  const queue = files.values();
  const worker = async (): Promise<void> => {
    for (const file of queue) {
      try {
        digests.set(file.path, await digest(file.path));
      } catch (error) {
        unread.push(`Not hashed, so only its size is compared: ${file.path}: ${errorMessage(error)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: HASHED_AT_ONCE }, worker));
  limitations.push(...unread.slice(0, MAX_UNREAD_LISTED));
  if (unread.length > MAX_UNREAD_LISTED) limitations.push(`${unread.length - MAX_UNREAD_LISTED} more files were not hashed, so only their size is compared.`);
  return files.map((file) => ({ path: distinctName(file.path), size: file.size, sha256: digests.get(file.path) ?? null }));
}

async function hashOnDisk(file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

async function takeSnapshot(context: OperationContext, target: string, sections: readonly Operation[]): Promise<Snapshot> {
  const limitations: string[] = [];
  const { archiveOnly, ...facts } = await withSource(context.policy, target, async (source) => {
    limitations.push(...source.problems);
    let manifest: Record<string, unknown> = {};
    if (source.files.some((file) => file.path === "package.json")) {
      try {
        const value: unknown = JSON.parse((await source.readText("package.json")).replace(/^\uFEFF/, ""));
        if (value !== null && typeof value === "object") manifest = value as Record<string, unknown>;
      } catch (error) {
        limitations.push(`The name and version are unknown, package.json could not be read: ${errorMessage(error)}`);
      }
    }
    const text = (...keys: string[]): string | null => (keys.map((key) => manifest[key]).find((value) => typeof value === "string") as string | undefined) ?? null;
    const digest = async (file: string): Promise<string> =>
      source.kind === "directory" ? hashOnDisk(path.join(source.location, file)) : createHash("sha256").update(await source.read(file)).digest("hex");
    const files = await hashFiles(source.files, digest, limitations);
    let installation: FileList | null = null;
    const { installRoot } = source;
    if (installRoot === null) {
      if (source.kind === "asar") limitations.push("Only the archive was given: the program, its libraries and other files beside it are not compared.");
    } else {
      try {
        const around = await listFiles(installRoot);
        limitations.push(...around.problems);
        // What is inside the archive is listed file by file.
        const archive = path.relative(installRoot, source.location).split(path.sep).join("/");
        installation = await hashFiles(around.files.filter((file) => file.path !== archive), (file) => hashOnDisk(path.join(installRoot, file)), limitations);
      } catch (error) {
        limitations.push(`The files around the archive are not compared: ${errorMessage(error)}`);
      }
    }
    return { app: { name: text("productName", "name"), version: text("version") }, files, installation, archiveOnly: source.kind === "asar" && installRoot === null };
  });
  const results: Record<string, unknown> = {};
  for (const operation of sections) {
    if (archiveOnly && operation.name === NEEDS_INSTALLATION) {
      limitations.push(`${operation.name} did not run: it needs an installed application, not an archive.`);
      continue;
    }
    try {
      const result = await operation.run({ target }, context);
      results[operation.name] = result.data;
      limitations.push(...result.limitations.map((limitation) => `${operation.name}: ${limitation}`));
    } catch (error) {
      limitations.push(`${operation.name} did not run: ${errorMessage(error)}`);
    }
  }
  return { format: SNAPSHOT_FORMAT, formatVersion: 1, tool: VERSION, ...facts, sections: results, limitations };
}

interface FileChanges {
  added: { path: string; size: number }[];
  removed: { path: string; size: number }[];
  changed: { path: string; from?: string; before: number; after: number }[];
}

/** The same path first; then, for what is left, the same name without its content hash. No file goes unmentioned. */
function diffFiles(before: FileList, after: FileList): FileChanges {
  const result: FileChanges = { added: [], removed: [], changed: [] };
  const newer = new Map(after.map((file) => [file.path, file]));
  const older = new Set(before.map((file) => file.path));
  const gone: FileList = [];
  for (const file of before) {
    const same = newer.get(file.path);
    if (!same) gone.push(file);
    else if (file.sha256 === null || same.sha256 === null ? file.size !== same.size : file.sha256 !== same.sha256) result.changed.push({ path: file.path, before: file.size, after: same.size });
  }
  // The same content under the same stable name is the same file, whatever its hash says.
  const content = (file: FileList[number]): string => `${stableName(file.path)}\n${file.sha256}`;
  const byContent = groups(gone.filter((file) => file.sha256 !== null), content);
  const moved = new Set<FileList[number]>();
  const come: FileList = [];
  for (const file of after) {
    if (older.has(file.path)) continue;
    const old = byContent.get(content(file))?.pop();
    if (old) moved.add(old);
    else come.push(file);
  }
  const left = gone.filter((file) => !moved.has(file));
  const byName = groups(left, (file) => stableName(file.path));
  const replaced = new Set<FileList[number]>();
  for (const file of come) {
    const old = byName.get(stableName(file.path))?.pop();
    if (old) {
      replaced.add(old);
      result.changed.push({ path: file.path, from: old.path, before: old.size, after: file.size });
    } else result.added.push({ path: file.path, size: file.size });
  }
  for (const file of left) if (!replaced.has(file)) result.removed.push({ path: file.path, size: file.size });
  return result;
}

function groups(files: FileList, key: (file: FileList[number]) => string): Map<string, FileList> {
  const result = new Map<string, FileList>();
  // Backwards, because the last of a group is taken first.
  for (const file of files.toReversed()) {
    const group = result.get(key(file));
    if (group) group.push(file);
    else result.set(key(file), [file]);
  }
  return result;
}

/** What could not be seen on one side can look like a change, so it comes first; what holds for both sides comes last. */
function joinLimitations(before: readonly string[], after: readonly string[]): string[] {
  const [left, right] = [new Set(before), new Set(after)];
  const failed = (text: string): boolean => /did not run|could not|not hashed|not analysed|failed|\bonly \d+ of\b|stops? at/i.test(text);
  const only = [...[...left].filter((text) => !right.has(text)).map((text) => ({ side: "before", text })), ...[...right].filter((text) => !left.has(text)).map((text) => ({ side: "after", text }))];
  const lines = (list: typeof only): string[] => {
    const [a, b] = ["before", "after"].map((side) => list.filter((item) => item.side === side).map((item) => `${side}: ${item.text}`)) as [string[], string[]];
    // Alternating, so that a reader who gets only the first lines sees both sides.
    return Array.from({ length: Math.max(a.length, b.length) }, (_, index) => [a[index], b[index]]).flat().filter((line) => line !== undefined);
  };
  const shared = [...left].filter((text) => right.has(text)).map((text) => `both: ${text}`);
  return [...lines(only.filter((item) => failed(item.text))), ...lines(only.filter((item) => !failed(item.text))), ...shared.filter(failed), ...shared.filter((text) => !failed(text))];
}

/** The sections are passed in, because the registry that lists them also lists these operations. */
export function snapshotOperations(sections: readonly Operation[]): Operation[] {
  const load = async (context: OperationContext, input: string): Promise<Snapshot> => {
    // A saved snapshot has been redacted, so a fresh one is too: otherwise the difference would be the redaction.
    if (!/\.json$/i.test(input)) return redactDeep(await takeSnapshot(context, input, sections)) as Snapshot;
    const { bytes } = await readTarget(context.policy, input, MAX_SNAPSHOT_BYTES);
    // Counted first, because millions of tiny values need far more memory than their text.
    let values = 0;
    for (const byte of bytes) if (byte === 0x2c || byte === 0x5b || byte === 0x7b) values += 1;
    if (values > MAX_SNAPSHOT_VALUES) throw new RevError("too_large", `${input} holds more than ${MAX_SNAPSHOT_VALUES} values.`);
    let value: unknown;
    try {
      value = JSON.parse(bytes.toString("utf8"));
    } catch {
      throw new RevError("bad_json", `Not valid JSON: ${input}`);
    }
    // A file saved with --out wraps the snapshot in its envelope.
    const parsed = snapshotSchema.safeParse(value !== null && typeof value === "object" && "data" in value ? value.data : value);
    if (!parsed.success) throw new RevError("bad_snapshot", `Not an application snapshot: ${input}`);
    return parsed.data;
  };
  return [
    defineOperation({
      name: "app.snapshot",
      title: "Record everything known about an app version",
      description: `Runs the application analyses (${sections.map((operation) => operation.name).join(", ")}) and records the results with a hash of every file in the archive or folder and, for an installed application, of the files around it. Save it with --out or output_file to compare a later version with it.`,
      input: { target: z.string().min(1).describe("asar archive, installed application or extracted directory") },
      positional: ["target"],
      run: async (input, context) => {
        const snapshot = await takeSnapshot(context, input.target, sections);
        return { data: snapshot, limitations: snapshot.limitations };
      },
    }),
    defineOperation({
      name: "app.diff",
      title: "Compare two versions of an app",
      description: "Compares two applications, or two saved snapshots: files added, removed and changed, and what changed in each analysis (channels, windows, routes, tokens and so on). Positions, the order of rows and content hashes in file names are ignored. /limitations in the result has the complete list of what could not be seen.",
      input: {
        before: z.string().min(1).describe("Older application, or a snapshot saved as .json"),
        after: z.string().min(1).describe("Newer application, or a snapshot saved as .json"),
      },
      positional: ["before", "after"],
      run: async (input, context) => {
        const before = await load(context, input.before);
        const after = await load(context, input.after);
        const limitations: string[] = [];
        if (before.tool !== after.tool) limitations.push(`The snapshots were made by versions ${before.tool} and ${after.tool} of this toolkit, so some differences may come from the analysis.`);
        const names = new Set([...Object.keys(before.sections), ...Object.keys(after.sections)]);
        const changes: Record<string, unknown> = {};
        for (const name of names) {
          if (!Object.hasOwn(before.sections, name) || !Object.hasOwn(after.sections, name)) {
            limitations.push(`${name} is missing on one side and was not compared.`);
            continue;
          }
          const found = diffValues(before.sections[name], after.sections[name], POSITION_KEYS);
          if (found.length > MAX_CHANGES) limitations.push(`${name} has ${found.length} changes; the first ${MAX_CHANGES} are listed.`);
          changes[name] = found.slice(0, MAX_CHANGES);
        }
        let installation: FileChanges | null = null;
        if (before.installation && after.installation) installation = diffFiles(before.installation, after.installation);
        else if (before.installation || after.installation) limitations.push("Only one side has the files around the archive, so they were not compared.");
        limitations.push(...joinLimitations(before.limitations, after.limitations));
        limitations.push(`Rows that only changed their order are not reported, nor are values under these names, which move with every build: ${[...POSITION_KEYS].join(", ")}.`);
        return { data: { before: before.app, after: after.app, files: diffFiles(before.files, after.files), installation, changes, limitations }, limitations };
      },
    }),
  ];
}
