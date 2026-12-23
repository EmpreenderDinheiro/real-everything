import { createHash } from "node:crypto";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { defineOperation } from "../core/operation.ts";
import { resolveReadable, resolveWritable } from "../core/policy.ts";
import { findInstalledArchive } from "../core/source.ts";
import { RevError, errorMessage } from "../core/types.ts";
import { openAsar } from "./archive.ts";

const target = z.string().min(1).describe("Path to an .asar archive or to an installed Electron application directory");

async function locate(policy: Parameters<typeof resolveReadable>[0], input: string): Promise<string> {
  const real = await resolveReadable(policy, input);
  const nested = await findInstalledArchive(real);
  return nested ? resolveReadable(policy, nested) : real;
}

/** `*` stays inside a path segment, `**` crosses segments. */
export function globToRegExp(glob: string): RegExp {
  const source = glob.split(/(\*\*\/|\*\*|\*|\?)/).map((part) => {
    if (part === "**/") return "(?:.*/)?";
    if (part === "**") return ".*";
    if (part === "*") return "[^/]*";
    if (part === "?") return "[^/]";
    return part.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  });
  return new RegExp(`^${source.join("")}$`);
}

export const asarList = defineOperation({
  name: "asar.list",
  title: "List an asar archive",
  description: "Lists the files in an Electron asar archive with sizes, unpacked and link flags, and a size breakdown by extension. Does not extract anything.",
  input: { target, glob: z.string().optional().describe("Only entries whose path matches this glob, for example dist/**/*.js") },
  positional: ["target"],
  run: async (input, { policy }) => {
    const archive = await openAsar(await locate(policy, input.target));
    try {
      const pattern = input.glob === undefined ? null : globToRegExp(input.glob);
      const entries = archive.entries.filter((entry) => pattern?.test(entry.path) ?? true);
      const byExtension = new Map<string, { files: number; bytes: number }>();
      for (const entry of entries) {
        const key = path.posix.extname(entry.path).toLowerCase() || "(none)";
        const row = byExtension.get(key) ?? { files: 0, bytes: 0 };
        row.files += 1;
        row.bytes += entry.size;
        byExtension.set(key, row);
      }
      return {
        data: {
          archive: { file: archive.file, bytes: archive.size, headerBytes: archive.headerSize, entries: archive.entries.length },
          byExtension: Object.fromEntries([...byExtension].sort((a, b) => b[1].bytes - a[1].bytes)),
          entries: entries.map(({ position: _position, ...entry }) => entry),
        },
        limitations: archive.problems,
      };
    } finally {
      await archive.close();
    }
  },
});

export const asarExtract = defineOperation({
  name: "asar.extract",
  title: "Extract an asar archive",
  description: "Extracts files from an asar archive into a new or empty directory. Links are not created, unsafe names are skipped, and recorded SHA-256 hashes are checked. Extracted files are never executed.",
  input: {
    target,
    output: z.string().min(1).describe("Directory to create; it must not exist or must be empty"),
    glob: z.string().optional().describe("Only entries whose path matches this glob"),
    max_bytes: z.number().int().positive().default(4 * 1024 ** 3).describe("Refuse to write more than this many bytes in total"),
  },
  positional: ["target", "output"],
  writes: true,
  run: async (input, { policy }) => {
    const archive = await openAsar(await locate(policy, input.target));
    try {
      const output = await resolveWritable(policy, input.output);
      if ((await readdir(output).catch(() => [])).length > 0) throw new RevError("not_empty", `Output directory is not empty: ${input.output}`);
      const pattern = input.glob === undefined ? null : globToRegExp(input.glob);
      const selected = archive.entries.filter((entry) => pattern?.test(entry.path) ?? true);
      const total = selected.reduce((sum, entry) => sum + entry.size, 0);
      if (total > input.max_bytes) throw new RevError("too_large", `Selected files hold ${total} bytes, more than max_bytes.`);
      const limitations: string[] = [];
      const written = new Set<string>();
      let bytes = 0;
      await mkdir(output, { recursive: true });
      for (const entry of selected) {
        if (entry.type === "link") {
          limitations.push(`Link not created: ${entry.path}`);
          continue;
        }
        // Two names that differ only by case are one file on Windows and macOS.
        const key = entry.path.toLowerCase();
        if (written.has(key)) {
          limitations.push(`Name collides with another entry: ${entry.path}`);
          continue;
        }
        let content: Buffer;
        try {
          content = await archive.read(entry, input.max_bytes - bytes);
        } catch (error) {
          limitations.push(`Could not read ${entry.path}: ${errorMessage(error)}`);
          continue;
        }
        if (entry.sha256 && createHash("sha256").update(content).digest("hex") !== entry.sha256) {
          limitations.push(`Hash differs from the archive header: ${entry.path}`);
        }
        try {
          const destination = path.join(output, ...entry.path.split("/"));
          await mkdir(path.dirname(destination), { recursive: true });
          await writeFile(destination, content, { flag: "wx" });
        } catch (error) {
          limitations.push(`Could not write ${entry.path}: ${errorMessage(error)}`);
          continue;
        }
        written.add(key);
        bytes += content.length;
      }
      return { data: { output, files: written.size, bytes }, limitations: [...archive.problems, ...limitations] };
    } finally {
      await archive.close();
    }
  },
});
