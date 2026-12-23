/** Builds tiny PE files byte by byte, following the public format description. */

export interface PeOptions {
  bits?: 32 | 64;
  machine?: number;
  characteristics?: number;
  dllCharacteristics?: number;
  subsystem?: number;
  timestamp?: number;
  imports?: { dll: string; functions: (string | number)[] }[];
  delayImports?: { dll: string; functions: (string | number)[] }[];
  /** Delay descriptors in the old form, holding virtual addresses. */
  delayVirtualAddresses?: boolean;
  /** Imports without a lookup table, only the address table. */
  noLookupTable?: boolean;
  exports?: { dll: string; base?: number; entries: ({ name?: string; forwarder?: string } | null)[] };
  version?: { file: [number, number, number, number]; strings: Record<string, string> };
  manifest?: string;
  pdb?: string;
  /** The older CodeView record. */
  nb10?: boolean;
  reproducible?: boolean;
  cet?: boolean;
  certificate?: number;
  dotnet?: boolean;
}

export interface BuiltPe {
  bytes: Buffer;
  /** File offset of an address inside the data section. */
  offset(rva: number): number;
  /** Address of each table that was written, by data directory index. */
  tables: Record<number, number>;
  /** File offset of the data directory entry with this index. */
  directoryEntry(index: number): number;
  /** File offset of section header `n`. */
  sectionHeader(n: number): number;
}

const DATA_RVA = 0x2000;
const DATA_RAW = 0x600;
const TEXT_RAW = 0x400;
const IMAGE_BASE = 0x400000;

const pad4 = (bytes: Buffer): Buffer => Buffer.concat([bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4)]);
const ascii = (text: string): Buffer => Buffer.from(`${text}\0`);
const wide = (text: string): Buffer => Buffer.from(`${text}\0`, "utf16le");

function u32s(...values: number[]): Buffer {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeUInt32LE(value >>> 0, index * 4));
  return bytes;
}

function u16s(...values: number[]): Buffer {
  const bytes = Buffer.alloc(values.length * 2);
  values.forEach((value, index) => bytes.writeUInt16LE(value, index * 2));
  return bytes;
}

/** A VS_VERSIONINFO block. */
function versionBlock(key: string, value: Buffer, text: boolean, children: Buffer[] = []): Buffer {
  const head = pad4(Buffer.concat([Buffer.alloc(6), wide(key)]));
  const body = Buffer.concat([head, pad4(value), ...children.map(pad4)]);
  body.writeUInt16LE(body.length, 0);
  body.writeUInt16LE(text ? value.length / 2 : value.length, 2);
  body.writeUInt16LE(text ? 1 : 0, 4);
  return body;
}

function versionResource({ file, strings }: NonNullable<PeOptions["version"]>): Buffer {
  const quad = [(file[0] << 16) | file[1], (file[2] << 16) | file[3]] as const;
  const fixed = u32s(0xfeef04bd, 0x10000, ...quad, ...quad, 0x3f, 0, 4, 1, 0, 0, 0);
  const entries = Object.entries(strings).map(([key, value]) => versionBlock(key, wide(value), true));
  const table = versionBlock("040904b0", Buffer.alloc(0), true, entries);
  return versionBlock("VS_VERSION_INFO", fixed, false, [versionBlock("StringFileInfo", Buffer.alloc(0), true, [table])]);
}

/** Type, name and language levels, then one data entry each. */
function resourceSection(base: number, items: { type: number; data: Buffer }[]): Buffer {
  const directory = (entries: [number, number][]): Buffer => Buffer.concat([u32s(0, 0, 0), u16s(0, entries.length), ...entries.map(([id, target]) => u32s(id, target))]);
  const rootSize = 16 + items.length * 8;
  const perItem = 24 + 24 + 16;
  let dataAt = rootSize + items.length * perItem;
  const tree: Buffer[] = [];
  const blobs: Buffer[] = [];
  const root = directory(items.map((item, index) => [item.type, 0x8000_0000 + rootSize + index * perItem]));
  items.forEach((item, index) => {
    const at = rootSize + index * perItem;
    tree.push(directory([[1, 0x8000_0000 + at + 24]]), directory([[0x409, at + 48]]), u32s(base + dataAt, item.data.length, 0, 0));
    blobs.push(pad4(item.data));
    dataAt += pad4(item.data).length;
  });
  return Buffer.concat([root, ...tree, ...blobs]);
}

export function buildPe(options: PeOptions = {}): BuiltPe {
  const plus = (options.bits ?? 64) === 64;
  const parts: Buffer[] = [];
  let size = 0;
  const next = (): number => DATA_RVA + size;
  const add = (bytes: Buffer): number => {
    const rva = next();
    parts.push(pad4(bytes));
    size += pad4(bytes).length;
    return rva;
  };
  const directories: [number, number][] = Array.from({ length: 16 }, () => [0, 0]);
  const tables: Record<number, number> = {};
  const table = (index: number, rva: number, length: number): void => {
    directories[index] = [rva, length];
    tables[index] = rva;
  };

  const thunks = (functions: (string | number)[], base = 0): number => {
    const values = functions.map((item) => {
      if (typeof item === "number") return (plus ? 1n << 63n : 1n << 31n) | BigInt(item);
      return BigInt(base + add(Buffer.concat([u16s(0), ascii(item)])));
    });
    const bytes = Buffer.alloc((values.length + 1) * (plus ? 8 : 4));
    values.forEach((value, index) => (plus ? bytes.writeBigUInt64LE(value, index * 8) : bytes.writeUInt32LE(Number(value), index * 4)));
    return add(bytes);
  };
  if (options.imports) {
    const rows = options.imports.map(({ dll, functions }) => ({ name: add(ascii(dll)), lookup: thunks(functions) }));
    const descriptors = Buffer.concat([...rows.map(({ name, lookup }) => u32s(options.noLookupTable ? 0 : lookup, 0, 0, name, lookup)), Buffer.alloc(20)]);
    table(1, add(descriptors), descriptors.length);
  }
  if (options.delayImports) {
    const base = options.delayVirtualAddresses ? IMAGE_BASE : 0;
    const rows = options.delayImports.map(({ dll, functions }) => ({ name: base + add(ascii(dll)), names: base + thunks(functions, base) }));
    const descriptors = Buffer.concat([...rows.map(({ name, names }) => u32s(base ? 0 : 1, name, 0, names, names, 0, 0, 0)), Buffer.alloc(32)]);
    table(13, add(descriptors), descriptors.length);
  }
  if (options.exports) {
    const { dll, base = 1, entries } = options.exports;
    const named = entries.flatMap((entry, slot) => (entry?.name === undefined ? [] : [{ name: entry.name, slot }]));
    const strings = [dll, ...named.map((entry) => entry.name), ...entries.flatMap((entry) => entry?.forwarder ?? [])];
    const start = next();
    const functionsAt = start + 40;
    const pointersAt = functionsAt + entries.length * 4;
    const ordinalsAt = pointersAt + named.length * 4;
    let textAt = ordinalsAt + named.length * 2;
    const addresses = strings.map((text) => {
      const at = textAt;
      textAt += text.length + 1;
      return at;
    });
    let forwarder = 1 + named.length;
    const functions = entries.map((entry) => (entry === null ? 0 : entry.forwarder === undefined ? 0x1000 : (addresses[forwarder++] as number)));
    const directory = Buffer.concat([
      u32s(0, 0, 0, addresses[0] as number, base, entries.length, named.length, functionsAt, pointersAt, ordinalsAt),
      u32s(...functions),
      u32s(...named.map((_, index) => addresses[1 + index] as number)),
      u16s(...named.map((entry) => entry.slot)),
      ...strings.map(ascii),
    ]);
    table(0, add(directory), directory.length);
  }
  const resources = [
    ...(options.version ? [{ type: 16, data: versionResource(options.version) }] : []),
    ...(options.manifest === undefined ? [] : [{ type: 24, data: Buffer.from(options.manifest) }]),
  ];
  if (resources.length > 0) {
    const section = resourceSection(next(), resources);
    table(2, add(section), section.length);
  }
  const debug: { type: number; data: Buffer }[] = [];
  if (options.pdb !== undefined) {
    const head = options.nb10 ? [Buffer.from("NB10"), u32s(0, 0, 1)] : [Buffer.from("RSDS"), Buffer.alloc(16), u32s(1)];
    debug.push({ type: 2, data: Buffer.concat([...head, ascii(options.pdb)]) });
  }
  if (options.reproducible) debug.push({ type: 16, data: Buffer.alloc(0) });
  if (options.cet) debug.push({ type: 20, data: u32s(1) });
  if (debug.length > 0) {
    const entries = debug.map(({ type, data }) => {
      const rva = add(data);
      return u32s(0, 0, 0, type, data.length, rva, DATA_RAW + rva - DATA_RVA);
    });
    table(6, add(Buffer.concat(entries)), entries.length * 28);
  }
  if (options.dotnet) table(14, add(Buffer.concat([u32s(72), u16s(2, 5), u32s(0, 0, 1), Buffer.alloc(52)])), 72);

  const data = Buffer.concat(parts);
  const dataRawSize = Math.ceil(Math.max(data.length, 1) / 0x200) * 0x200;
  const certificate = Buffer.alloc(options.certificate ?? 0, 0x30);
  if (certificate.length > 0) directories[4] = [DATA_RAW + dataRawSize, certificate.length];

  const optionalSize = (plus ? 112 : 96) + 16 * 8;
  const headers = Buffer.alloc(TEXT_RAW);
  headers.write("MZ", 0);
  headers.writeUInt32LE(0x80, 0x3c);
  headers.write("PE\0\0", 0x80);
  const coff = 0x84;
  headers.writeUInt16LE(options.machine ?? (plus ? 0x8664 : 0x14c), coff);
  headers.writeUInt16LE(2, coff + 2);
  headers.writeUInt32LE(options.timestamp ?? 0, coff + 4);
  headers.writeUInt16LE(optionalSize, coff + 16);
  headers.writeUInt16LE(options.characteristics ?? 0x22, coff + 18);
  const optional = coff + 20;
  headers.writeUInt16LE(plus ? 0x20b : 0x10b, optional);
  if (plus) headers.writeBigUInt64LE(BigInt(IMAGE_BASE), optional + 24);
  else headers.writeUInt32LE(IMAGE_BASE, optional + 28);
  // SizeOfImage.
  headers.writeUInt32LE(Math.ceil((DATA_RVA + dataRawSize) / 0x1000) * 0x1000, optional + 56);
  headers.writeUInt32LE(TEXT_RAW, optional + 60);
  headers.writeUInt16LE(options.subsystem ?? 2, optional + 68);
  headers.writeUInt16LE(options.dllCharacteristics ?? 0, optional + 70);
  const directoriesAt = optional + (plus ? 112 : 96);
  headers.writeUInt32LE(16, directoriesAt - 4);
  directories.forEach(([rva, length], index) => {
    headers.writeUInt32LE(rva, directoriesAt + index * 8);
    headers.writeUInt32LE(length, directoriesAt + index * 8 + 4);
  });
  const sectionsAt = optional + optionalSize;
  const section = (index: number, name: string, rva: number, rawSize: number, raw: number, flags: number): void => {
    const at = sectionsAt + index * 40;
    headers.write(name, at);
    headers.set(u32s(rawSize, rva, rawSize, raw), at + 8);
    headers.writeUInt32LE(flags >>> 0, at + 36);
  };
  section(0, ".text", 0x1000, 0x200, TEXT_RAW, 0x6000_0020);
  section(1, ".rdata", DATA_RVA, dataRawSize, DATA_RAW, 0x4000_0040);

  return {
    bytes: Buffer.concat([headers, Buffer.alloc(0x200, 0xcc), data, Buffer.alloc(dataRawSize - data.length), certificate]),
    offset: (rva) => DATA_RAW + rva - DATA_RVA,
    tables,
    directoryEntry: (index) => directoriesAt + index * 8,
    sectionHeader: (index) => sectionsAt + index * 40,
  };
}
