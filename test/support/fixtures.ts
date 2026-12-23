import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import type { AppSource } from "../../src/core/source.ts";

export async function tempDir(t: TestContext): Promise<string> {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "rev-test-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

export async function writeTree(root: string, files: Record<string, string | Buffer>): Promise<string> {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, ...name.split("/"));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return root;
}

/** Wraps a header object and file data in the asar container. */
export function asarContainer(header: unknown, data: Buffer = Buffer.alloc(0)): Buffer {
  const json = Buffer.from(JSON.stringify(header));
  const padded = Math.ceil(json.length / 4) * 4;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(padded + 8, 4);
  prefix.writeUInt32LE(padded + 4, 8);
  prefix.writeUInt32LE(json.length, 12);
  return Buffer.concat([prefix, json, Buffer.alloc(padded - json.length), data]);
}

/** Packs plain files into an asar archive. */
export function packAsar(files: Record<string, string | Buffer>): Buffer {
  type Directory = { files: Record<string, unknown> };
  const root: Directory = { files: {} };
  const chunks: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const bytes = Buffer.from(content);
    const segments = name.split("/");
    const leaf = segments.pop() as string;
    let directory = root;
    for (const segment of segments) directory = (directory.files[segment] ??= { files: {} }) as Directory;
    directory.files[leaf] = { size: bytes.length, offset: String(offset), integrity: { algorithm: "SHA256", hash: createHash("sha256").update(bytes).digest("hex"), blockSize: 4194304, blocks: [] } };
    chunks.push(bytes);
    offset += bytes.length;
  }
  return asarContainer(root, Buffer.concat(chunks));
}

export function memorySource(files: Record<string, string>): AppSource {
  const read = async (file: string): Promise<Buffer> => {
    const text = files[file];
    if (text === undefined) throw new Error(`No such file: ${file}`);
    return Buffer.from(text);
  };
  return {
    kind: "directory",
    location: "memory",
    installRoot: null,
    files: Object.entries(files).map(([name, text]) => ({ path: name, size: Buffer.byteLength(text) })),
    problems: [],
    read,
    readText: async (file) => (await read(file)).toString("utf8"),
    close: async () => {},
  };
}
