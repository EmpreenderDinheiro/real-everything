import { lstat, open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { type Policy, resolveReadable } from "../core/policy.ts";
import { excerpt } from "../core/redact.ts";
import { readTarget, withSource } from "../core/source.ts";
import { RevError, errorMessage } from "../core/types.ts";
import { type FuseWire, MAX_WIRE_BYTES, SENTINEL, parseWire } from "./fuses.ts";

const MAX_BINARY_BYTES = 1024 ** 3;
const CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_WIRES = 32;
const MAX_VERSIONS = 20;
const MAX_WALK = 200_000;
const MAX_PACKAGE_BYTES = 1024 * 1024;

export interface BinaryFacts {
  wires: FuseWire[];
  /** Places where the sentinel appears without a readable wire after it. */
  strayMarkers: number;
  /** Distinct version strings, most frequent first. */
  electron: string[];
  chrome: string[];
  node: string[];
}

const VERSION_PATTERNS = [
  { key: "electron", prefix: "Electron/", pattern: /^(\d{1,3}\.\d{1,3}\.\d{1,3}(?:-[a-z]{1,10}\.\d{1,4})?)/ },
  { key: "chrome", prefix: "Chrome/", pattern: /^(\d{2,3}\.\d{1,5}\.\d{1,5}\.\d{1,5})/ },
  // Node records where its own headers can be downloaded.
  { key: "node", prefix: "node-v", pattern: /^(\d{1,3}\.\d{1,3}\.\d{1,3})/ },
  { key: "node", prefix: "/download/release/v", pattern: /^(\d{1,3}\.\d{1,3}\.\d{1,3})/ },
] as const;

/** One pass in chunks; the tail of each is carried over so nothing is missed or counted twice at a seam. */
export async function scanBinary(file: string, chunkBytes = CHUNK_BYTES): Promise<BinaryFacts> {
  const overlap = MAX_WIRE_BYTES;
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    if (size > MAX_BINARY_BYTES) throw new RevError("too_large", `The executable is larger than ${MAX_BINARY_BYTES} bytes.`);
    const wires: FuseWire[] = [];
    let strayMarkers = 0;
    const versions = { electron: new Map<string, number>(), chrome: new Map<string, number>(), node: new Map<string, number>() };
    const buffer = Buffer.alloc(chunkBytes + overlap);
    let held = 0;
    let start = 0;
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, held, chunkBytes, position);
      position += bytesRead;
      const last = bytesRead === 0;
      const data = buffer.subarray(0, held + bytesRead);
      // Matches starting in the tail wait for the next round, which sees them whole.
      const limit = last ? data.length : Math.max(0, data.length - overlap);
      for (let at = data.indexOf(SENTINEL); at >= 0 && at < limit; at = data.indexOf(SENTINEL, at + 1)) {
        const wire = parseWire(data, at, start + at);
        if (wire && wires.length < MAX_WIRES) wires.push(wire);
        else if (!wire) strayMarkers += 1;
      }
      for (const { key, prefix, pattern } of VERSION_PATTERNS) {
        for (let at = data.indexOf(prefix); at >= 0 && at < limit; at = data.indexOf(prefix, at + 1)) {
          const from = at + prefix.length;
          const version = pattern.exec(data.toString("latin1", from, from + 32))?.[1];
          const counts = versions[key];
          if (version && (counts.has(version) || counts.size < MAX_VERSIONS)) counts.set(version, (counts.get(version) ?? 0) + 1);
        }
      }
      if (last) break;
      data.copy(buffer, 0, limit);
      held = data.length - limit;
      start += limit;
    }
    const ranked = (counts: Map<string, number>): string[] => [...counts].sort((a, b) => b[1] - a[1]).map(([version]) => version);
    return { wires, strayMarkers, electron: ranked(versions.electron), chrome: ranked(versions.chrome), node: ranked(versions.node) };
  } finally {
    await handle.close();
  }
}

export interface Installation {
  root: string;
  executable: string;
  /** Other programs beside the main one. */
  others: string[];
  /** Binaries that may carry the fuse wire: the executable, and on macOS the framework. */
  binaries: string[];
  resources: string;
  /** What could not be looked at while locating them. */
  notes: string[];
}

const HELPERS = /^(?:unins|elevate|update\.exe|squirrel|notification_helper|chrome-sandbox)|crashpad/i;

const isDirectory = (target: string): Promise<boolean> => stat(target).then((info) => info.isDirectory(), () => false);

async function hasElfMagic(file: string): Promise<boolean> {
  const handle = await open(file, "r");
  try {
    const prefix = Buffer.alloc(4);
    await handle.read(prefix, 0, 4, 0);
    return prefix.toString("latin1") === "\x7fELF";
  } finally {
    await handle.close();
  }
}

/** Largest first: the Electron executable dwarfs the helpers shipped with it. */
async function programs(directory: string, accept: (name: string, file: string) => Promise<boolean>): Promise<string[]> {
  const found: { file: string; size: number }[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || HELPERS.test(entry.name)) continue;
    const file = path.join(directory, entry.name);
    if (await accept(entry.name, file)) found.push({ file, size: (await stat(file)).size });
  }
  return found.sort((a, b) => b.size - a.size).map(({ file }) => file);
}

async function describeBundle(policy: Policy, root: string, chosen: string | null): Promise<Installation> {
  // Resolved first: a linked folder inside the bundle must not lead outside the read roots.
  const found = await programs(await resolveReadable(policy, path.join(root, "Contents", "MacOS")), async () => true);
  const executable = chosen ?? found[0];
  if (!executable) throw new RevError("not_found", "The application bundle has no executable.");
  const framework = path.join(root, "Contents", "Frameworks", "Electron Framework.framework", "Electron Framework");
  const notes: string[] = [];
  // The framework path is a link; resolving it applies the read roots to wherever it leads.
  const resolved = await resolveReadable(policy, framework).catch((error: unknown) => {
    if (!(error instanceof RevError && error.code === "not_found")) notes.push(`The Electron framework was not read: ${errorMessage(error)}`);
    return null;
  });
  return {
    root,
    executable,
    others: found.filter((file) => file !== executable),
    binaries: resolved ? [executable, resolved] : [executable],
    resources: path.join(root, "Contents", "Resources"),
    notes,
  };
}

const versionOrder = new Intl.Collator("en", { numeric: true });

/** Accepts an installed application directory or its executable. */
export async function findInstallation(policy: Policy, target: string): Promise<Installation> {
  const real = await resolveReadable(policy, target);
  if ((await stat(real)).isFile()) {
    const directory = path.dirname(real);
    if (path.basename(directory) === "MacOS" && path.basename(path.dirname(directory)) === "Contents") {
      return describeBundle(policy, path.dirname(path.dirname(directory)), real);
    }
    return { root: directory, executable: real, others: [], binaries: [real], resources: path.join(directory, "resources"), notes: [] };
  }
  if (await isDirectory(path.join(real, "Contents", "MacOS"))) return describeBundle(policy, real, null);
  let root = real;
  if (!(await isDirectory(path.join(root, "resources")))) {
    // Squirrel installers keep each release in its own app-x.y.z directory.
    const releases = (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory() && /^app-\d/.test(entry.name));
    const newest = releases.map((entry) => entry.name).sort(versionOrder.compare).pop();
    if (newest) root = path.join(root, newest);
  }
  let found = await programs(root, async (name) => name.toLowerCase().endsWith(".exe"));
  if (found.length === 0) found = await programs(root, async (name, file) => !name.includes(".") && hasElfMagic(file));
  const [executable, ...others] = found;
  if (!executable) throw new RevError("not_found", `No executable found in ${target}.`);
  return { root, executable, others, binaries: [executable], resources: path.join(root, "resources"), notes: [] };
}

export interface AppInfo {
  name: string | null;
  productName: string | null;
  version: string | null;
  main: string | null;
}

function appInfo(text: string): AppInfo {
  const parsed: unknown = JSON.parse(text);
  const field = (key: string): string | null => {
    const value = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>)[key] : undefined;
    return typeof value === "string" ? excerpt(value.slice(0, 500), 120) : null;
  };
  return { name: field("name"), productName: field("productName"), version: field("version"), main: field("main") };
}

/** Never follows a link: what it points to is not part of the installation. */
async function kindAt(target: string): Promise<"file" | "directory" | "link" | null> {
  const info = await lstat(target).catch(() => null);
  if (!info) return null;
  if (info.isSymbolicLink()) return "link";
  return info.isDirectory() ? "directory" : info.isFile() ? "file" : null;
}

async function nativeModules(root: string, limitations: string[]): Promise<string[]> {
  const modules: string[] = [];
  const pending = [""];
  let seen = 0;
  while (pending.length > 0) {
    const relative = pending.pop() as string;
    for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (++seen > MAX_WALK) {
        limitations.push("app.asar.unpacked is too large to list completely.");
        return modules.sort();
      }
      if (entry.isSymbolicLink()) limitations.push(`Link not followed in app.asar.unpacked: ${name}`);
      else if (entry.isDirectory()) pending.push(name);
      else if (entry.isFile() && name.toLowerCase().endsWith(".node")) modules.push(name);
    }
  }
  return modules.sort();
}

export interface Resources {
  asar: boolean;
  app: AppInfo | null;
  unpackedNativeModules: string[];
  /** From app-update.yml. Its addresses and tokens are deliberately not read out. */
  update: { provider: string | null; channel: string | null } | null;
}

export async function readResources(policy: Policy, directory: string, limitations: string[]): Promise<Resources> {
  const result: Resources = { asar: false, app: null, unpackedNativeModules: [], update: null };
  /** One unreadable part is a gap in the report, not a failure. */
  const attempt = async (what: string, read: () => Promise<void>): Promise<void> => {
    try {
      await read();
    } catch (error) {
      limitations.push(`${what} not read: ${errorMessage(error)}`);
    }
  };
  // Resolved before anything is looked at, so a linked folder cannot reveal what lies outside the read roots.
  const resolved = await resolveReadable(policy, directory).catch((error: unknown) => {
    const missing = error instanceof RevError && error.code === "not_found";
    limitations.push(missing ? "No resources folder was found, so the application's own name and version are unknown." : `Resources not read: ${errorMessage(error)}`);
    return null;
  });
  if (resolved === null) return result;
  const asar = path.join(resolved, "app.asar");
  result.asar = (await kindAt(asar)) === "file";
  await attempt("package.json", async () => {
    if (result.asar) {
      await withSource(policy, asar, async (source) => {
        const manifest = source.files.find((file) => file.path === "package.json");
        if (manifest && manifest.size > MAX_PACKAGE_BYTES) throw new RevError("too_large", "It is larger than any real package.json.");
        result.app = appInfo(await source.readText("package.json"));
      });
    } else if ((await kindAt(path.join(resolved, "app"))) === "directory") {
      result.app = appInfo((await readTarget(policy, path.join(resolved, "app", "package.json"), MAX_PACKAGE_BYTES)).bytes.toString("utf8"));
    } else limitations.push("No app.asar or app directory was found, so the application's own name and version are unknown.");
  });
  await attempt("app.asar.unpacked", async () => {
    const unpacked = path.join(resolved, "app.asar.unpacked");
    if ((await kindAt(unpacked)) === "directory") result.unpackedNativeModules = await nativeModules(await resolveReadable(policy, unpacked), limitations);
  });
  await attempt("app-update.yml", async () => {
    const file = path.join(resolved, "app-update.yml");
    if ((await kindAt(file)) !== "file") return;
    const text = (await readTarget(policy, file, 64 * 1024)).bytes.toString("utf8");
    const value = (key: string): string | null => new RegExp(`^${key}:[ \\t]{0,80}["']?([\\w.-]{1,40})["']?[ \\t\\r]{0,80}$`, "m").exec(text)?.[1] ?? null;
    result.update = { provider: value("provider"), channel: value("channel") };
  });
  return result;
}
