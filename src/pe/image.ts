import { excerpt } from "../core/redact.ts";
import { RevError, errorMessage } from "../core/types.ts";

/**
 * PE32 and PE32+ reader, written from Microsoft's "PE Format" documentation and the Win32 resource structure pages:
 * https://learn.microsoft.com/windows/win32/debug/pe-format
 * The input is hostile until proven otherwise: every read is range-checked and every table walk has a ceiling.
 */

// The Windows loader refuses more sections than this.
const MAX_SECTIONS = 96;
const MAX_IMPORT_DLLS = 4096;
const MAX_IMPORTS = 200_000;
const MAX_EXPORTS = 100_000;
const MAX_RESOURCE_ENTRIES = 20_000;
const MAX_DEBUG_ENTRIES = 32;
const MAX_VERSION_NODES = 2000;
const MAX_NAME_BYTES = 4096;
// Many table entries can point at one long name, so the total is bounded too.
const MAX_STRING_BYTES = 16 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;

export interface PeSection {
  name: string;
  virtualAddress: number;
  virtualSize: number;
  rawOffset: number;
  rawSize: number;
  /** Some of `r`, `w`, `x`. */
  permissions: string;
  /** Shannon entropy of the bytes on disk, 0 to 8; null when not computed. */
  entropy: number | null;
}

export interface PeImport {
  dll: string;
  delayed: boolean;
  /** Names, or `#n` for an import by ordinal. */
  functions: string[];
}

export interface PeExport {
  name: string | null;
  ordinal: number;
  forwarder?: string;
}

export interface PeVersion {
  fileVersion: string | null;
  productVersion: string | null;
  strings: Record<string, string>;
}

export interface PeManifest {
  requestedExecutionLevel: string | null;
  uiAccess: boolean | null;
  dpiAware: string | null;
  dpiAwareness: string | null;
  supportedOs: string[];
}

export interface PeImage {
  format: "PE32" | "PE32+";
  machine: string;
  characteristics: string[];
  isDll: boolean;
  timestamp: { raw: number; iso: string | null; reproducibleBuild: boolean };
  subsystem: string;
  mitigations: {
    aslr: boolean;
    highEntropyAslr: boolean;
    dep: boolean;
    controlFlowGuard: boolean;
    cetShadowStack: boolean;
    forceIntegrity: boolean;
    appContainer: boolean;
    noSeh: boolean;
  };
  sections: PeSection[];
  imports: PeImport[];
  exports: { dllName: string | null; entries: PeExport[] };
  version: PeVersion | null;
  manifest: PeManifest | null;
  pdb: string | null;
  certificate: { present: boolean; offset: number; bytes: number };
  dotnet: { runtimeVersion: string; ilOnly: boolean } | null;
  problems: string[];
}

const MACHINES: Record<number, string> = {
  0x0: "unknown",
  0x14c: "x86",
  0x1c0: "arm",
  0x1c4: "armnt",
  0x200: "ia64",
  0x5032: "riscv32",
  0x5064: "riscv64",
  0x8664: "x64",
  0xa641: "arm64ec",
  0xa64e: "arm64x",
  0xaa64: "arm64",
};

const SUBSYSTEMS: Record<number, string> = {
  1: "native",
  2: "windows-gui",
  3: "windows-console",
  5: "os2-console",
  7: "posix-console",
  9: "windows-ce-gui",
  10: "efi-application",
  11: "efi-boot-service-driver",
  12: "efi-runtime-driver",
  13: "efi-rom",
  14: "xbox",
  16: "windows-boot-application",
};

const CHARACTERISTICS: readonly (readonly [number, string])[] = [
  [0x0001, "relocations-stripped"],
  [0x0002, "executable-image"],
  [0x0020, "large-address-aware"],
  [0x0100, "32-bit-machine"],
  [0x0200, "debug-stripped"],
  [0x1000, "system"],
  [0x2000, "dll"],
];

const SUPPORTED_OS: Record<string, string> = {
  "e2011457-1546-43c5-a5fe-008deee3d3f0": "Windows Vista",
  "35138b9a-5d96-4fbd-8e2d-a2440225f93a": "Windows 7",
  "4a2f28e3-53b9-4441-ba9c-d69d4a4a6e38": "Windows 8",
  "1f676c76-80e1-4239-95bb-83d0f6d0da78": "Windows 8.1",
  "8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a": "Windows 10 or 11",
};

interface Directory {
  rva: number;
  size: number;
}

/** Range-checked little-endian reads over the whole file. */
class Reader {
  readonly bytes: Buffer;
  private stringBytes = 0;

  constructor(bytes: Buffer) {
    this.bytes = bytes;
  }

  check(offset: number, length: number): void {
    if (!Number.isSafeInteger(offset) || offset < 0 || length < 0 || offset + length > this.bytes.length) {
      throw new RevError("truncated", `Data at offset ${offset} runs past the end of the file.`);
    }
  }

  u16(offset: number): number {
    this.check(offset, 2);
    return this.bytes.readUInt16LE(offset);
  }

  u32(offset: number): number {
    this.check(offset, 4);
    return this.bytes.readUInt32LE(offset);
  }

  slice(offset: number, length: number): Buffer {
    this.check(offset, length);
    return this.bytes.subarray(offset, offset + length);
  }

  /** A NUL-terminated name. */
  text(offset: number): string {
    this.check(offset, 1);
    const window = this.bytes.subarray(offset, offset + MAX_NAME_BYTES);
    const end = window.indexOf(0);
    if (end < 0) throw new RevError("bad_pe", `Unterminated name at offset ${offset}.`);
    this.stringBytes += end + 1;
    if (this.stringBytes > MAX_STRING_BYTES) throw new RevError("too_large", "The names in this file add up to more than the parser reads.");
    return window.toString("utf8", 0, end);
  }
}

function entropy(bytes: Buffer): number {
  if (bytes.length === 0) return 0;
  const counts = new Uint32Array(256);
  for (let index = 0; index < bytes.length; index += 1) counts[bytes[index] as number]! += 1;
  let sum = 0;
  for (const count of counts) {
    if (count > 0) sum -= (count / bytes.length) * Math.log2(count / bytes.length);
  }
  return Math.round(sum * 100) / 100;
}

const hex = (value: number): string => `0x${value.toString(16)}`;

interface Layout {
  reader: Reader;
  sections: PeSection[];
  headerSize: number;
  plus: boolean;
  imageBase: bigint;
  /** Set for images aligned below a page, which Windows maps as they lie in the file: the size of that mapping. */
  flatSize: number | null;
}

const PAGE = 4096;
const SECTOR = 512;

/**
 * Where an address falls once loaded, following the Windows loader: a section spans its virtual size rounded up to a
 * page, only that much of its raw data is mapped, the raw offset is rounded down to a sector and the rest is zeros.
 * Images aligned below a page are one flat mapping of the file, where the section table moves nothing.
 */
function locate({ reader, sections, headerSize, flatSize }: Layout, rva: number): { offset: number; onDisk: number; mapped: number } | null {
  if (flatSize !== null) {
    if (rva < 0 || rva >= flatSize) return null;
    return { offset: rva, onDisk: Math.max(0, Math.min(flatSize, reader.bytes.length) - rva), mapped: flatSize - rva };
  }
  for (const section of sections) {
    const delta = rva - section.virtualAddress;
    const span = Math.ceil((section.virtualSize || section.rawSize) / PAGE) * PAGE;
    if (delta < 0 || delta >= span) continue;
    const start = section.rawOffset - (section.rawOffset % SECTOR);
    return { offset: start + delta, onDisk: Math.max(0, Math.min(section.rawSize, span) - delta), mapped: span - delta };
  }
  return rva >= 0 && rva < headerSize ? { offset: rva, onDisk: headerSize - rva, mapped: headerSize - rva } : null;
}

const outside = (rva: number): RevError => new RevError("bad_pe", `Address ${hex(rva)} is outside every section.`);

/** File offset of an address. Only bytes that exist on disk can be reached. */
function offsetOf(layout: Layout, rva: number): number {
  const place = locate(layout, rva);
  if (!place || place.onDisk === 0) throw outside(rva);
  return place.offset;
}

/** A table entry as it looks in memory, where whatever the file does not supply is zero. */
function loaded(layout: Layout, rva: number, length: number): Buffer {
  const bytes = Buffer.alloc(length);
  // An entry can run from one section into the next, as it would in memory.
  for (let done = 0; done < length; ) {
    const place = locate(layout, rva + done);
    if (!place) {
      if (done === 0) throw outside(rva);
      break;
    }
    const present = Math.min(length - done, place.onDisk);
    if (present > 0) layout.reader.slice(place.offset, present).copy(bytes, done);
    done += place.mapped;
  }
  return bytes;
}

const textAt = (layout: Layout, rva: number): string => layout.reader.text(offsetOf(layout, rva));

function readThunks(layout: Layout, tableRva: number, toRva: (value: bigint) => number, into: string[], budget: { left: number }): void {
  const { plus } = layout;
  const width = plus ? 8 : 4;
  const ordinalFlag = plus ? 1n << 63n : 1n << 31n;
  for (let index = 0; ; index += 1) {
    const entry = loaded(layout, tableRva + index * width, width);
    const value = plus ? entry.readBigUInt64LE(0) : BigInt(entry.readUInt32LE(0));
    if (value === 0n) return;
    if (budget.left <= 0) throw new RevError("too_large", `More than ${MAX_IMPORTS} imported functions.`);
    budget.left -= 1;
    // A hint word precedes the name.
    into.push(value >= ordinalFlag ? `#${value & 0xffffn}` : textAt(layout, toRva(value) + 2));
  }
}

function readImports(layout: Layout, directory: Directory, into: PeImport[], budget: { left: number }): void {
  for (let index = 0; ; index += 1) {
    const descriptor = loaded(layout, directory.rva + index * 20, 20);
    const lookup = descriptor.readUInt32LE(0);
    const name = descriptor.readUInt32LE(12);
    const address = descriptor.readUInt32LE(16);
    // The loader stops at the first descriptor without a name, whatever else it holds.
    if (name === 0) return;
    if (index >= MAX_IMPORT_DLLS) throw new RevError("too_large", `More than ${MAX_IMPORT_DLLS} imported DLLs.`);
    const row: PeImport = { dll: textAt(layout, name), delayed: false, functions: [] };
    into.push(row);
    // Old linkers leave the lookup table empty; the address table holds the same entries on disk.
    const table = lookup || address;
    if (table !== 0) readThunks(layout, table, Number, row.functions, budget);
  }
}

function readDelayImports(layout: Layout, directory: Directory, into: PeImport[], budget: { left: number }): void {
  for (let index = 0; ; index += 1) {
    const descriptor = loaded(layout, directory.rva + index * 32, 32);
    const attributes = descriptor.readUInt32LE(0);
    const name = descriptor.readUInt32LE(4);
    const names = descriptor.readUInt32LE(16);
    if (name === 0) return;
    if (index >= MAX_IMPORT_DLLS) throw new RevError("too_large", `More than ${MAX_IMPORT_DLLS} delay-loaded DLLs.`);
    // Without the RVA bit, the descriptor and its name table hold virtual addresses.
    const toRva = (value: bigint): number => Number((attributes & 1) === 1 ? value : value - layout.imageBase);
    const row: PeImport = { dll: textAt(layout, toRva(BigInt(name))), delayed: true, functions: [] };
    into.push(row);
    if (names !== 0) readThunks(layout, toRva(BigInt(names)), toRva, row.functions, budget);
  }
}

function readExports(layout: Layout, directory: Directory, result: PeImage["exports"]): void {
  const { reader } = layout;
  const offset = offsetOf(layout, directory.rva);
  reader.check(offset, 40);
  const nameRva = reader.u32(offset + 12);
  const base = reader.u32(offset + 16);
  const functionCount = reader.u32(offset + 20);
  const nameCount = reader.u32(offset + 24);
  if (functionCount > MAX_EXPORTS || nameCount > MAX_EXPORTS) throw new RevError("too_large", `The export table declares more than ${MAX_EXPORTS} entries.`);
  if (nameRva) result.dllName = textAt(layout, nameRva);
  if (functionCount === 0) return;
  const functions = offsetOf(layout, reader.u32(offset + 28));
  const names = new Map<number, string[]>();
  if (nameCount > 0) {
    const pointers = offsetOf(layout, reader.u32(offset + 32));
    const ordinals = offsetOf(layout, reader.u32(offset + 36));
    for (let index = 0; index < nameCount; index += 1) {
      const slot = reader.u16(ordinals + index * 2);
      const name = textAt(layout, reader.u32(pointers + index * 4));
      const known = names.get(slot);
      if (known) known.push(name);
      else names.set(slot, [name]);
    }
  }
  for (let slot = 0; slot < functionCount; slot += 1) {
    const rva = reader.u32(functions + slot * 4);
    if (rva === 0) continue;
    // An address inside the export directory is the text "OTHERDLL.Function", not code.
    const forwarder = rva >= directory.rva && rva < directory.rva + directory.size ? textAt(layout, rva) : undefined;
    for (const name of names.get(slot) ?? [null]) {
      if (result.entries.length >= MAX_EXPORTS) throw new RevError("too_large", `More than ${MAX_EXPORTS} exports.`);
      result.entries.push({ name, ordinal: base + slot, ...(forwarder === undefined ? {} : { forwarder }) });
    }
  }
}

const RT_VERSION = 16;
const RT_MANIFEST = 24;

/** The tree is type, then name, then language. Returns the first data entry found under each wanted type. */
function readResources(layout: Layout, directory: Directory, problems: string[]): Map<number, Buffer> {
  const { reader } = layout;
  const root = offsetOf(layout, directory.rva);
  const found = new Map<number, Buffer>();
  const ancestors = new Set<number>();
  let budget = MAX_RESOURCE_ENTRIES;
  const walk = (relative: number, depth: number, type: number): void => {
    ancestors.add(relative);
    const offset = root + relative;
    const count = reader.u16(offset + 12) + reader.u16(offset + 14);
    for (let index = 0; index < count; index += 1) {
      if (budget <= 0) throw new RevError("too_large", `More than ${MAX_RESOURCE_ENTRIES} resource entries.`);
      budget -= 1;
      const entry = offset + 16 + index * 8;
      const id = reader.u32(entry);
      const target = reader.u32(entry + 4);
      // Named types (the high bit) are never the ones wanted here.
      const kind = depth === 0 ? id : type;
      if (kind !== RT_VERSION && kind !== RT_MANIFEST) continue;
      if (found.has(kind)) continue;
      if (target >= 0x8000_0000) {
        const child = target - 0x8000_0000;
        if (ancestors.has(child)) problems.push("The resource directory refers back to itself.");
        else if (depth >= 2) problems.push("The resource directory is nested deeper than three levels.");
        else walk(child, depth + 1, kind);
      } else {
        const data = root + target;
        const size = reader.u32(data + 4);
        found.set(kind, reader.slice(offsetOf(layout, reader.u32(data)), size));
      }
    }
    ancestors.delete(relative);
  };
  walk(0, 0, 0);
  return found;
}

interface VersionNode {
  key: string;
  valueStart: number;
  valueLength: number;
  childrenStart: number;
  end: number;
}

const align = (value: number): number => (value + 3) & ~3;

/** Every VS_VERSIONINFO block is: length, value length, type, UTF-16 key, padding, value, padding, children. */
function versionNode(data: Buffer, start: number, limit: number): VersionNode | null {
  if (start + 6 > limit) return null;
  const length = data.readUInt16LE(start);
  const valueLength = data.readUInt16LE(start + 2);
  const isText = data.readUInt16LE(start + 4) === 1;
  const end = start + length;
  if (length < 6 || end > limit) return null;
  let cursor = start + 6;
  while (cursor + 2 <= end && data.readUInt16LE(cursor) !== 0) cursor += 2;
  const key = data.toString("utf16le", start + 6, cursor);
  const valueStart = Math.min(align(cursor + 2), end);
  return { key, valueStart, valueLength, childrenStart: align(valueStart + valueLength * (isText ? 2 : 1)), end };
}

function versionChildren(data: Buffer, parent: VersionNode, budget: { left: number }): VersionNode[] {
  const children: VersionNode[] = [];
  let cursor = parent.childrenStart;
  while (cursor < parent.end && budget.left > 0) {
    const child = versionNode(data, cursor, parent.end);
    if (!child) break;
    budget.left -= 1;
    children.push(child);
    cursor = align(child.end);
  }
  return children;
}

const quad = (high: number, low: number): string => `${high >>> 16}.${high & 0xffff}.${low >>> 16}.${low & 0xffff}`;

function readVersion(data: Buffer): PeVersion | null {
  const root = versionNode(data, 0, data.length);
  if (!root || root.key !== "VS_VERSION_INFO") return null;
  const result: PeVersion = { fileVersion: null, productVersion: null, strings: {} };
  const value = root.valueStart;
  if (root.valueLength >= 52 && value + 52 <= root.end && data.readUInt32LE(value) === 0xfeef04bd) {
    result.fileVersion = quad(data.readUInt32LE(value + 8), data.readUInt32LE(value + 12));
    result.productVersion = quad(data.readUInt32LE(value + 16), data.readUInt32LE(value + 20));
  }
  const budget = { left: MAX_VERSION_NODES };
  for (const block of versionChildren(data, root, budget)) {
    if (block.key !== "StringFileInfo") continue;
    // StringFileInfo and StringTable have no value of their own.
    for (const table of versionChildren(data, block, budget)) {
      for (const entry of versionChildren(data, table, budget)) {
        // Compilers disagree on the unit of a string's value length, so the block's own end bounds it.
        const text = data.toString("utf16le", entry.valueStart, entry.end).split("\0", 1)[0] ?? "";
        const key = excerpt(entry.key, 64);
        if (key && !Object.hasOwn(result.strings, key)) result.strings[key] = excerpt(text, 200);
      }
    }
  }
  return result;
}

function decodeXml(data: Buffer): string {
  if (data[0] === 0xff && data[1] === 0xfe) return data.toString("utf16le", 2);
  if (data[0] === 0xfe && data[1] === 0xff) return Buffer.from(data.subarray(2, data.length - (data.length % 2))).swap16().toString("utf16le");
  return data.toString("utf8");
}

/** Picks a few facts out of an application manifest without a full XML parser. Every repetition is bounded. */
export function readManifest(data: Buffer): PeManifest {
  const xml = decodeXml(data).replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  const tag = (name: string): string | undefined => new RegExp(`<(?:[\\w.-]{1,40}:)?${name}\\b([^<>]{0,500})>`).exec(xml)?.[1];
  const content = (name: string): string | null => {
    const match = new RegExp(`<(?:[\\w.-]{1,40}:)?${name}\\b[^<>]{0,500}>([^<]{0,200})<`).exec(xml);
    return match ? excerpt(match[1] as string, 80) : null;
  };
  const attribute = (attributes: string | undefined, name: string): string | null => {
    const match = attributes === undefined ? null : new RegExp(`\\b${name}\\s{0,8}=\\s{0,8}["']([^"']{0,100})["']`).exec(attributes);
    return match ? (match[1] as string) : null;
  };
  const level = tag("requestedExecutionLevel");
  const uiAccess = attribute(level, "uiAccess");
  const supported = new Set<string>();
  for (const match of xml.matchAll(/<(?:[\w.-]{1,40}:)?supportedOS\b[^<>]{0,100}?\bId\s{0,8}=\s{0,8}["']\{([0-9a-fA-F-]{36})\}["']/g)) {
    const id = (match[1] as string).toLowerCase();
    supported.add(SUPPORTED_OS[id] ?? `{${id}}`);
    if (supported.size >= 16) break;
  }
  return {
    requestedExecutionLevel: attribute(level, "level"),
    uiAccess: uiAccess === null ? null : uiAccess.toLowerCase() === "true",
    dpiAware: content("dpiAware"),
    dpiAwareness: content("dpiAwareness"),
    supportedOs: [...supported],
  };
}

interface Debug {
  pdb: string | null;
  reproducible: boolean;
  cet: boolean;
}

function readDebug(layout: Layout, directory: Directory, into: Debug): void {
  const { reader } = layout;
  const offset = offsetOf(layout, directory.rva);
  const count = Math.min(Math.floor(directory.size / 28), MAX_DEBUG_ENTRIES);
  for (let index = 0; index < count; index += 1) {
    const entry = offset + index * 28;
    reader.check(entry, 28);
    const type = reader.u32(entry + 12);
    const size = reader.u32(entry + 16);
    const pointer = reader.u32(entry + 24);
    // IMAGE_DEBUG_TYPE_REPRO: the header timestamp is a hash of the build, not a date.
    if (type === 16) into.reproducible = true;
    // IMAGE_DEBUG_TYPE_EX_DLLCHARACTERISTICS carries the shadow stack bit.
    else if (type === 20 && size >= 4) into.cet = (reader.u32(pointer) & 1) === 1;
    else if (type === 2 && size > 16) {
      const record = reader.slice(pointer, Math.min(size, MAX_NAME_BYTES));
      const signature = record.toString("latin1", 0, 4);
      const start = signature === "RSDS" ? 24 : signature === "NB10" ? 16 : null;
      if (start === null) continue;
      const full = record.subarray(start).toString("utf8").split("\0", 1)[0] ?? "";
      // The directory part names the machine and often the person who built the file.
      into.pdb = excerpt(full.split(/[\\/]/).pop() ?? "", 200) || null;
    }
  }
}

export function isPe(prefix: Buffer): boolean {
  return prefix.length >= 2 && prefix[0] === 0x4d && prefix[1] === 0x5a;
}

/** Throws RevError when the headers cannot be read; damage further in is reported in `problems`. */
export function parsePe(bytes: Buffer, options: { entropy?: boolean } = {}): PeImage {
  const reader = new Reader(bytes);
  if (bytes.length < 0x40 || !isPe(bytes)) throw new RevError("not_pe", "Not a PE file: there is no MZ header.");
  const signature = reader.u32(0x3c);
  if (signature + 24 > bytes.length || reader.u32(signature) !== 0x4550) throw new RevError("not_pe", "Not a PE file: there is no PE signature.");
  const coff = signature + 4;
  const sectionCount = reader.u16(coff + 2);
  const rawTimestamp = reader.u32(coff + 4);
  const optionalSize = reader.u16(coff + 16);
  const flags = reader.u16(coff + 18);
  const optional = coff + 20;
  const magic = reader.u16(optional);
  if (magic !== 0x10b && magic !== 0x20b) throw new RevError("bad_pe", `Unknown optional header magic ${hex(magic)}.`);
  const plus = magic === 0x20b;
  const directoriesAt = plus ? 112 : 96;
  if (optionalSize < directoriesAt) throw new RevError("bad_pe", "The optional header is too small.");
  reader.check(optional, optionalSize);
  const problems: string[] = [];
  const imageBase = plus ? bytes.readBigUInt64LE(optional + 24) : BigInt(reader.u32(optional + 28));
  const headerSize = reader.u32(optional + 60);
  const subsystem = reader.u16(optional + 68);
  const dll = reader.u16(optional + 70);
  const declared = reader.u32(optional + directoriesAt - 4);
  const directoryCount = Math.min(declared, 16, Math.floor((optionalSize - directoriesAt) / 8));
  if (declared > directoryCount) problems.push(`The header declares ${declared} data directories; ${directoryCount} were read.`);
  const directory = (index: number): Directory | null => {
    if (index >= directoryCount) return null;
    const at = optional + directoriesAt + index * 8;
    const entry = { rva: reader.u32(at), size: reader.u32(at + 4) };
    return entry.rva !== 0 && entry.size !== 0 ? entry : null;
  };

  if (sectionCount > MAX_SECTIONS) problems.push(`The header declares ${sectionCount} sections; ${MAX_SECTIONS} were read.`);
  const sections: PeSection[] = [];
  // Overlapping sections must not multiply the work.
  let entropyBudget = bytes.length * 2;
  for (let index = 0; index < Math.min(sectionCount, MAX_SECTIONS); index += 1) {
    const at = optional + optionalSize + index * 40;
    if (at + 40 > bytes.length) {
      problems.push("The section table runs past the end of the file.");
      break;
    }
    const name = bytes.toString("utf8", at, at + 8).split("\0", 1)[0] ?? "";
    const virtualSize = reader.u32(at + 8);
    const rawSize = reader.u32(at + 16);
    const rawOffset = reader.u32(at + 20);
    const access = reader.u32(at + 36);
    const available = Math.max(0, Math.min(rawSize, bytes.length - rawOffset));
    if (available < rawSize) problems.push(`Section ${name} is cut off by the end of the file.`);
    const measure = options.entropy !== false && available <= entropyBudget;
    if (measure) entropyBudget -= available;
    else if (options.entropy !== false) problems.push(`Entropy not computed for section ${name}: sections overlap.`);
    sections.push({
      name,
      virtualAddress: reader.u32(at + 12),
      virtualSize,
      rawOffset,
      rawSize,
      permissions: `${access & 0x4000_0000 ? "r" : ""}${access & 0x8000_0000 ? "w" : ""}${access & 0x2000_0000 ? "x" : ""}`,
      entropy: measure ? entropy(bytes.subarray(rawOffset, rawOffset + available)) : null,
    });
  }

  const sectionAlignment = reader.u32(optional + 32);
  const flatSize = sectionAlignment > 0 && sectionAlignment < PAGE ? reader.u32(optional + 56) : null;
  if (flatSize !== null) {
    for (const section of sections) {
      if (section.rawOffset !== section.virtualAddress) {
        problems.push(`Windows refuses this image: it is aligned below a page, but section ${section.name} has a file offset that differs from its address.`);
      }
    }
  }
  const layout: Layout = { reader, sections, headerSize: Math.min(headerSize, bytes.length), plus, imageBase, flatSize };
  /** A damaged table costs that table, not the report. */
  const attempt = (what: string, index: number, read: (entry: Directory) => void): void => {
    const entry = directory(index);
    if (!entry) return;
    try {
      read(entry);
    } catch (error) {
      problems.push(`${what}: ${errorMessage(error)}`);
    }
  };

  const exports: PeImage["exports"] = { dllName: null, entries: [] };
  attempt("Export table", 0, (entry) => readExports(layout, entry, exports));
  const imports: PeImport[] = [];
  const budget = { left: MAX_IMPORTS };
  attempt("Import table", 1, (entry) => readImports(layout, entry, imports, budget));
  attempt("Delay import table", 13, (entry) => readDelayImports(layout, entry, imports, budget));
  let version: PeVersion | null = null;
  let manifest: PeManifest | null = null;
  attempt("Resources", 2, (entry) => {
    const resources = readResources(layout, entry, problems);
    const versionData = resources.get(RT_VERSION);
    if (versionData) {
      version = readVersion(versionData);
      if (!version) problems.push("The version resource is malformed.");
    }
    const manifestData = resources.get(RT_MANIFEST);
    if (manifestData && manifestData.length > MAX_MANIFEST_BYTES) problems.push("The manifest is too large to read.");
    else if (manifestData) manifest = readManifest(manifestData);
  });
  const debug: Debug = { pdb: null, reproducible: false, cet: false };
  attempt("Debug directory", 6, (entry) => readDebug(layout, entry, debug));

  // The certificate table is the one directory addressed by file offset.
  const security = directory(4);
  const certificate = { present: false, offset: security?.rva ?? 0, bytes: security?.size ?? 0 };
  if (security) {
    certificate.present = security.rva + security.size <= bytes.length;
    if (!certificate.present) problems.push("The certificate table lies outside the file.");
  }
  let dotnet: PeImage["dotnet"] = null;
  attempt(".NET header", 14, (entry) => {
    const at = offsetOf(layout, entry.rva);
    dotnet = { runtimeVersion: `${reader.u16(at + 4)}.${reader.u16(at + 6)}`, ilOnly: (reader.u32(at + 16) & 1) === 1 };
  });

  // Without relocations the image cannot move, whatever the flag says.
  const aslr = (dll & 0x40) !== 0 && (flags & 0x0001) === 0;

  return {
    format: plus ? "PE32+" : "PE32",
    machine: MACHINES[reader.u16(coff)] ?? hex(reader.u16(coff)),
    characteristics: CHARACTERISTICS.filter(([bit]) => (flags & bit) !== 0).map(([, name]) => name),
    isDll: (flags & 0x2000) !== 0,
    timestamp: {
      raw: rawTimestamp,
      iso: debug.reproducible || rawTimestamp === 0 ? null : new Date(rawTimestamp * 1000).toISOString(),
      reproducibleBuild: debug.reproducible,
    },
    subsystem: SUBSYSTEMS[subsystem] ?? `unknown (${subsystem})`,
    mitigations: {
      aslr,
      highEntropyAslr: aslr && plus && (dll & 0x20) !== 0,
      dep: (dll & 0x100) !== 0,
      controlFlowGuard: (dll & 0x4000) !== 0,
      cetShadowStack: debug.cet,
      forceIntegrity: (dll & 0x80) !== 0,
      appContainer: (dll & 0x1000) !== 0,
      noSeh: (dll & 0x400) !== 0,
    },
    sections,
    imports,
    exports,
    version,
    manifest,
    pdb: debug.pdb,
    certificate,
    dotnet,
    problems,
  };
}
