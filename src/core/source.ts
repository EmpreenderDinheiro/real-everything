import { open, readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { type AsarEntry, openAsar } from "../asar/archive.ts";
import { type Policy, resolveReadable } from "./policy.ts";
import { RevError } from "./types.ts";

export interface SourceFile {
  /** Relative to the source, with forward slashes. */
  path: string;
  size: number;
}

/** One way to read application files, whether they sit in an asar archive or a directory. */
export interface AppSource {
  kind: "asar" | "directory";
  location: string;
  /** Set when the target was an installed application rather than its archive. */
  installRoot: string | null;
  files: SourceFile[];
  problems: string[];
  read(file: string): Promise<Buffer>;
  readText(file: string): Promise<string>;
  close(): Promise<void>;
}

const MAX_FILES = 200_000;
export const MAX_FILE_BYTES = 256 * 1024 * 1024;

async function isFile(candidate: string): Promise<boolean> {
  return stat(candidate).then((info) => info.isFile(), () => false);
}

/** Windows and Linux keep the archive in resources/, macOS bundles in Contents/Resources/. */
export async function findInstalledArchive(directory: string): Promise<string | null> {
  for (const parts of [["resources", "app.asar"], ["Contents", "Resources", "app.asar"], ["app.asar"]]) {
    const candidate = path.join(directory, ...parts);
    if (await isFile(candidate)) return candidate;
  }
  return null;
}

async function openAsarSource(file: string, installRoot: string | null): Promise<AppSource> {
  const archive = await openAsar(file);
  const byPath = new Map<string, AsarEntry>(archive.entries.filter((entry) => entry.type === "file").map((entry) => [entry.path, entry]));
  const read = async (name: string): Promise<Buffer> => {
    const entry = byPath.get(name);
    if (!entry) throw new RevError("not_found", `No such file in the archive: ${name}`);
    return archive.read(entry, MAX_FILE_BYTES);
  };
  return {
    kind: "asar",
    location: file,
    installRoot,
    files: [...byPath.values()].map(({ path: name, size }) => ({ path: name, size })),
    problems: archive.problems,
    read,
    readText: async (name) => (await read(name)).toString("utf8"),
    close: archive.close,
  };
}

/** Every file under a directory, in order of name. */
export async function listFiles(root: string): Promise<{ files: SourceFile[]; problems: string[] }> {
  const files: SourceFile[] = [];
  const problems: string[] = [];
  const pending = [""];
  while (pending.length > 0) {
    const relative = pending.pop() as string;
    for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      // Links are not followed: they could lead out of the target or loop.
      if (entry.isSymbolicLink()) problems.push(`Link not followed: ${name}`);
      else if (entry.isDirectory()) pending.push(name);
      else if (entry.isFile()) {
        if (files.length >= MAX_FILES) throw new RevError("too_large", `More than ${MAX_FILES} files under ${root}.`);
        files.push({ path: name, size: (await stat(path.join(root, name))).size });
      }
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  return { files, problems };
}

async function openDirectorySource(root: string): Promise<AppSource> {
  const { files, problems } = await listFiles(root);
  const known = new Map(files.map((file) => [file.path, file.size]));
  const read = async (name: string): Promise<Buffer> => {
    const size = known.get(name);
    if (size === undefined) throw new RevError("not_found", `No such file: ${name}`);
    if (size > MAX_FILE_BYTES) throw new RevError("too_large", `${name} is larger than ${MAX_FILE_BYTES} bytes.`);
    return readFile(path.join(root, name));
  };
  return {
    kind: "directory",
    location: root,
    installRoot: null,
    files,
    problems,
    read,
    readText: async (name) => (await read(name)).toString("utf8"),
    close: async () => {},
  };
}

/** Accepts an asar archive, an installed Electron application, or a directory of extracted files. */
export async function openSource(policy: Policy, target: string): Promise<AppSource> {
  const real = await resolveReadable(policy, target);
  const info = await stat(real);
  if (info.isFile()) return openAsarSource(real, null);
  const archive = await findInstalledArchive(real);
  if (archive) return openAsarSource(await resolveReadable(policy, archive), real);
  return openDirectorySource(real);
}

export async function withSource<T>(policy: Policy, target: string, use: (source: AppSource) => Promise<T>): Promise<T> {
  const source = await openSource(policy, target);
  try {
    return await use(source);
  } finally {
    await source.close();
  }
}

/** Reads a whole file named by the caller, bounded in size. */
export async function readTarget(policy: Policy, target: string, maxBytes = 1024 * 1024 * 1024): Promise<{ file: string; bytes: Buffer }> {
  const file = await resolveReadable(policy, target);
  const handle = await open(file, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new RevError("not_a_file", `Not a file: ${target}`);
    if (info.size > maxBytes) throw new RevError("too_large", `${target} is larger than ${maxBytes} bytes.`);
    return { file, bytes: await handle.readFile() };
  } finally {
    await handle.close();
  }
}
