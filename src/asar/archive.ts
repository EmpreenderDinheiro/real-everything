import { type FileHandle, open, realpath } from "node:fs/promises";
import path from "node:path";
import { isInside } from "../core/policy.ts";
import { RevError } from "../core/types.ts";

/** Upstream format notes: https://github.com/electron/asar#format. Written from the format description. */
const MAX_HEADER_BYTES = 128 * 1024 * 1024;
const MAX_ENTRIES = 1_000_000;
const MAX_DEPTH = 256;
const MAX_SEGMENT_BYTES = 255;
const MAX_PATH_LENGTH = 4096;
/** Every entry repeats its parents' names, so a small header could otherwise expand to gigabytes. */
const MAX_TOTAL_PATH_LENGTH = 256 * 1024 * 1024;
const MAX_PROBLEMS = 1000;

export interface AsarEntry {
  path: string;
  type: "file" | "link";
  size: number;
  /** Absolute position in the archive; null for links and unpacked files. */
  position: number | null;
  unpacked: boolean;
  executable: boolean;
  link?: string;
  sha256?: string;
}

export interface AsarArchive {
  file: string;
  size: number;
  headerSize: number;
  entries: AsarEntry[];
  /** Grows when reading finds something wrong; each unpacked file adds at most one. */
  problems: string[];
  read(entry: AsarEntry, maxBytes?: number): Promise<Buffer>;
  close(): Promise<void>;
}

/** Entry names come from an untrusted file; only plain relative names are accepted. */
export function isSafeSegment(name: string): boolean {
  return (
    name.length > 0 &&
    Buffer.byteLength(name) <= MAX_SEGMENT_BYTES &&
    name !== "." &&
    name !== ".." &&
    !/[\\/:*?"<>|\u0000-\u001f]/.test(name) &&
    !/[. ]$/.test(name) &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name)
  );
}

async function readExactly(handle: FileHandle, length: number, position: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(buffer, done, length - done, position + done);
    if (bytesRead === 0) throw new RevError("truncated", "Archive ends before the declared data.");
    done += bytesRead;
  }
  return buffer;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function collect(root: unknown, dataStart: number, archiveSize: number): { entries: AsarEntry[]; problems: string[] } {
  const entries: AsarEntry[] = [];
  const problems: string[] = [];
  let pathLength = 0;
  let unreported = 0;
  const report = (problem: string): void => {
    if (problems.length < MAX_PROBLEMS) problems.push(problem);
    else unreported += 1;
  };
  const visit = (node: unknown, segments: string[]): void => {
    if (!isRecord(node) || !isRecord(node.files)) throw new RevError("bad_asar", "Header directory has no file table.");
    if (segments.length > MAX_DEPTH) throw new RevError("bad_asar", "Header directories are nested too deeply.");
    for (const [name, child] of Object.entries(node.files)) {
      if (!isSafeSegment(name)) {
        report(`Skipped an entry with an unsafe name: ${JSON.stringify(name.slice(0, 100))}, ${segments.length} directories deep`);
        continue;
      }
      const here = [...segments, name];
      const label = here.join("/");
      pathLength += label.length;
      if (label.length > MAX_PATH_LENGTH || pathLength > MAX_TOTAL_PATH_LENGTH) throw new RevError("bad_asar", "Header paths are too long.");
      if (!isRecord(child)) {
        report(`Skipped a malformed entry: ${label}`);
        continue;
      }
      if ("files" in child) {
        visit(child, here);
        continue;
      }
      if (entries.length >= MAX_ENTRIES) throw new RevError("bad_asar", `More than ${MAX_ENTRIES} entries.`);
      const unpacked = child.unpacked === true;
      if (typeof child.link === "string") {
        if (child.link.length > MAX_PATH_LENGTH) {
          report(`Skipped a link with an overlong target: ${label}`);
          continue;
        }
        entries.push({ path: label, type: "link", size: 0, position: null, unpacked, executable: false, link: child.link });
        continue;
      }
      const size = child.size;
      const offset = typeof child.offset === "string" && /^\d{1,16}$/.test(child.offset) ? Number(child.offset) : null;
      if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || (!unpacked && (offset === null || dataStart + offset + size > archiveSize))) {
        report(`Skipped an entry whose range is outside the archive: ${label}`);
        continue;
      }
      const integrity = isRecord(child.integrity) && child.integrity.algorithm === "SHA256" ? child.integrity.hash : undefined;
      entries.push({
        path: label,
        type: "file",
        size,
        position: unpacked ? null : dataStart + (offset ?? 0),
        unpacked,
        executable: child.executable === true,
        ...(typeof integrity === "string" && /^[0-9a-f]{64}$/i.test(integrity) ? { sha256: integrity.toLowerCase() } : {}),
      });
    }
  };
  visit(root, []);
  if (unreported > 0) problems.push(`${unreported} more entries were skipped.`);
  return { entries, problems };
}

export async function openAsar(input: string): Promise<AsarArchive> {
  const file = await realpath(input);
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    if (size < 16) throw new RevError("bad_asar", "File is too small to be an asar archive.");
    const prefix = await readExactly(handle, 16, 0);
    const headerSize = prefix.readUInt32LE(4);
    const jsonLength = prefix.readUInt32LE(12);
    if (prefix.readUInt32LE(0) !== 4 || headerSize < 8 || headerSize > MAX_HEADER_BYTES || 8 + headerSize > size || jsonLength > headerSize - 8) {
      throw new RevError("bad_asar", "Not an asar archive: the header sizes do not agree.");
    }
    let header: unknown;
    try {
      header = JSON.parse((await readExactly(handle, jsonLength, 16)).toString("utf8"));
    } catch (error) {
      if (error instanceof RevError) throw error;
      throw new RevError("bad_asar", "Not an asar archive: the header is not JSON.");
    }
    const { entries, problems } = collect(header, 8 + headerSize, size);
    const mismatched = new Set<string>();
    return {
      file,
      size,
      headerSize,
      entries,
      problems,
      read: async (entry, maxBytes = Number.POSITIVE_INFINITY) => {
        if (entry.type === "link") throw new RevError("is_link", `${entry.path} is a link.`);
        const checkSize = (bytes: number): void => {
          if (bytes > maxBytes) throw new RevError("too_large", `${entry.path} holds ${bytes} bytes, more than the ${maxBytes} allowed.`);
        };
        checkSize(entry.size);
        if (entry.position !== null) return readExactly(handle, entry.size, entry.position);
        // A link planted beside the archive must not lead the reader elsewhere.
        const unpackedRoot = `${file}.unpacked`;
        if (path.relative(await realpath(unpackedRoot), unpackedRoot) !== "") throw new RevError("outside_roots", "The unpacked directory is a link.");
        const unpackedPath = await realpath(path.join(unpackedRoot, ...entry.path.split("/")));
        if (!isInside(unpackedRoot, unpackedPath)) throw new RevError("outside_roots", `${entry.path} leads outside the unpacked directory.`);
        const unpackedFile = await open(unpackedPath, "r");
        try {
          // Signing after packing makes binaries grow, so the header may be wrong about them.
          const { size: actual } = await unpackedFile.stat();
          checkSize(actual);
          const mismatch = `${entry.path} has ${actual} bytes on disk, but the archive says ${entry.size}.`;
          if (actual !== entry.size && !mismatched.has(entry.path)) {
            mismatched.add(entry.path);
            problems.push(mismatch);
          }
          return await readExactly(unpackedFile, actual, 0);
        } finally {
          await unpackedFile.close();
        }
      },
      close: () => handle.close(),
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}
