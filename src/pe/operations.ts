import { open, readdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { defineOperation } from "../core/operation.ts";
import { resolveReadable } from "../core/policy.ts";
import { readTarget } from "../core/source.ts";
import { RevError, errorMessage } from "../core/types.ts";
import { capabilitiesOf } from "./capabilities.ts";
import { type PeImage, isPe, parsePe } from "./image.ts";

const MAX_PE_BYTES = 512 * 1024 * 1024;
const MAX_FILES = 200_000;
const MAX_ROWS = 5000;
const MAX_NOTES = 100;
const DEFAULT_SCAN_FILES = 20_000;

const STATIC_LIMITS = [
  "Capabilities are inferred from the import tables: an import is not proof of use, and calls made through COM, GetProcAddress or a child process do not appear.",
  "Only the presence of an Authenticode certificate table is reported and no signature is validated: the table can hold anything, and a file signed through a Windows catalog has none.",
];

type Kind = "exe" | "dll" | "node" | "driver";

function kindOf(file: string, image: PeImage): Kind {
  if (file.toLowerCase().endsWith(".node")) return "node";
  if (image.subsystem === "native" && image.imports.some((row) => /^(?:ntoskrnl|hal)\b/i.test(row.dll))) return "driver";
  return image.isDll ? "dll" : "exe";
}

function nodeAddon(image: PeImage): { napiRegister: boolean; nodeRegisterModules: string[] } {
  const names = image.exports.entries.flatMap((entry) => entry.name ?? []);
  return {
    napiRegister: names.includes("napi_register_module_v1"),
    nodeRegisterModules: names.filter((name) => name.startsWith("node_register_module_")),
  };
}

export const peInspect = defineOperation({
  name: "pe.inspect",
  title: "Inspect a Windows binary",
  description:
    "Reads a .exe, .dll or .node file: machine, mitigations, sections, imports, exports, version and manifest facts, PDB name, certificate and .NET presence, and capabilities inferred from imports. Never runs it.",
  input: { target: z.string().min(1).describe("Path to a .exe, .dll or .node file") },
  positional: ["target"],
  run: async (input, { policy }) => {
    const { file, bytes } = await readTarget(policy, input.target, MAX_PE_BYTES);
    const image = parsePe(bytes);
    const { isDll: _isDll, problems, certificate, exports, ...facts } = image;
    const kind = kindOf(file, image);
    return {
      data: {
        file: path.basename(file),
        bytes: bytes.length,
        kind,
        ...facts,
        exports: { dllName: exports.dllName, total: exports.entries.length, entries: exports.entries },
        certificate: { present: certificate.present, bytes: certificate.bytes, evidence: { file: path.basename(file), offset: certificate.offset } },
        ...(kind === "node" ? { nodeAddon: nodeAddon(image) } : {}),
        capabilities: capabilitiesOf(image.imports),
      },
      limitations: [...STATIC_LIMITS, ...problems],
    };
  },
});

async function startsWithMz(file: string): Promise<{ mz: boolean; size: number }> {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const prefix = Buffer.alloc(2);
    const { bytesRead } = await handle.read(prefix, 0, 2, 0);
    return { mz: isPe(prefix.subarray(0, bytesRead)), size };
  } finally {
    await handle.close();
  }
}

export const peScan = defineOperation({
  name: "pe.scan",
  title: "Scan a directory for Windows binaries",
  description:
    "Lists every PE file under a directory with machine, kind, product name, file version, whether it carries a certificate, import and export counts and inferred capabilities. Links are not followed; nothing is run.",
  input: {
    target: z.string().min(1).describe("Directory to scan"),
    max_files: z.number().int().min(1).max(MAX_FILES).default(DEFAULT_SCAN_FILES).describe("Stop after examining this many files"),
  },
  positional: ["target"],
  run: async (input, { policy }) => {
    const root = await resolveReadable(policy, input.target);
    const notes: string[] = [];
    const rows: {
      path: string;
      machine: string;
      kind: Kind;
      productName: string | null;
      fileVersion: string | null;
      hasCertificateTable: boolean;
      importDlls: number;
      exports: number;
      capabilities: string[];
    }[] = [];
    const pending = [""];
    let seen = 0;
    let found = 0;
    let stopped = false;
    walk: while (pending.length > 0) {
      const relative = pending.pop() as string;
      let entries;
      try {
        entries = await readdir(path.join(root, relative), { withFileTypes: true });
      } catch (error) {
        // The target itself must be a readable directory; anything below it is best effort.
        if (relative === "") throw new RevError("not_a_directory", `Cannot list ${input.target}: ${errorMessage(error)}`);
        notes.push(`Directory not read: ${relative}`);
        continue;
      }
      for (const entry of entries) {
        const name = relative ? `${relative}/${entry.name}` : entry.name;
        // Links could lead out of the target or loop.
        if (entry.isSymbolicLink()) notes.push(`Link not followed: ${name}`);
        else if (entry.isDirectory()) pending.push(name);
        else if (entry.isFile()) {
          if (seen >= input.max_files) {
            stopped = true;
            break walk;
          }
          seen += 1;
          try {
            const full = path.join(root, name);
            const { mz, size } = await startsWithMz(full);
            if (!mz) continue;
            if (size > MAX_PE_BYTES) {
              notes.push(`Skipped, larger than 512 MB: ${name}`);
              continue;
            }
            const image = parsePe((await readTarget(policy, full, MAX_PE_BYTES)).bytes, { entropy: false });
            found += 1;
            if (rows.length >= MAX_ROWS) continue;
            if (image.problems.length > 0) notes.push(`Partly read (see pe inspect): ${name}`);
            rows.push({
              path: name,
              machine: image.machine,
              kind: kindOf(name, image),
              productName: image.version?.strings.ProductName ?? null,
              fileVersion: image.version?.strings.FileVersion ?? image.version?.fileVersion ?? null,
              hasCertificateTable: image.certificate.present,
              importDlls: new Set(image.imports.map((row) => row.dll.toLowerCase())).size,
              exports: image.exports.entries.length,
              capabilities: capabilitiesOf(image.imports).map((capability) => capability.name),
            });
          } catch (error) {
            notes.push(`Not parsed: ${name}: ${errorMessage(error)}`);
          }
        }
      }
    }
    rows.sort((a, b) => (a.path < b.path ? -1 : 1));
    notes.sort();
    if (found > rows.length) notes.unshift(`${found} PE files found; only ${rows.length} are listed.`);
    if (notes.length > MAX_NOTES) notes.splice(MAX_NOTES, notes.length, `${notes.length - MAX_NOTES} further notes left out.`);
    if (stopped) notes.unshift(`Stopped after ${seen} files (max_files); the rest of the directory was not examined.`);
    return { data: { root, filesSeen: seen, peFiles: found, files: rows }, limitations: [...STATIC_LIMITS, ...notes] };
  },
});
