import assert from "node:assert/strict";
import { test } from "node:test";
import { RevError } from "../../src/core/types.ts";
import { capabilitiesOf } from "../../src/pe/capabilities.ts";
import { parsePe, readManifest } from "../../src/pe/image.ts";
import { type PeOptions, buildPe } from "../support/pe.ts";

const manifest = `<?xml version="1.0"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1">
  <!-- <requestedExecutionLevel level="requireAdministrator"/> -->
  <trustInfo><security><requestedPrivileges><requestedExecutionLevel level="asInvoker" uiAccess="false"/></requestedPrivileges></security></trustInfo>
  <application><windowsSettings><ws2:dpiAwareness xmlns:ws2="x">PerMonitorV2</ws2:dpiAwareness><dpiAware>true</dpiAware></windowsSettings></application>
  <compatibility><application><supportedOS Id="{8e0f7a12-bfb3-4fe8-b9a5-48fd50a15a9a}"/><supportedOS Id="{00000000-0000-0000-0000-000000000001}"/></application></compatibility>
</assembly>`;

const full: PeOptions = {
  dllCharacteristics: 0x4160,
  characteristics: 0x2022,
  timestamp: 1_700_000_000,
  imports: [
    { dll: "USER32.dll", functions: ["SetWindowsHookExW", "OpenClipboard", "MessageBoxW"] },
    { dll: "WS2_32.dll", functions: [115] },
  ],
  delayImports: [{ dll: "ole32.dll", functions: ["CoCreateInstance"] }],
  exports: { dll: "demo.dll", base: 5, entries: [{ name: "napi_register_module_v1" }, null, {}, { name: "Old", forwarder: "OTHER.New" }] },
  version: { file: [1, 2, 3, 4], strings: { ProductName: "Demo Notes", FileVersion: "1.2.3" } },
  manifest,
  pdb: "C:\\Users\\someone\\demo-notes\\out\\demo.pdb",
  cet: true,
  certificate: 64,
  dotnet: true,
};

for (const bits of [32, 64] as const) {
  test(`reads every table of a ${bits}-bit image`, () => {
    const image = parsePe(buildPe({ ...full, bits }).bytes);
    assert.deepEqual(image.problems, []);
    assert.equal(image.format, bits === 64 ? "PE32+" : "PE32");
    assert.equal(image.machine, bits === 64 ? "x64" : "x86");
    assert.equal(image.isDll, true);
    assert.equal(image.subsystem, "windows-gui");
    assert.deepEqual(image.timestamp, { raw: 1_700_000_000, iso: "2023-11-14T22:13:20.000Z", reproducibleBuild: false });
    assert.deepEqual(image.mitigations, { aslr: true, highEntropyAslr: bits === 64, dep: true, controlFlowGuard: true, cetShadowStack: true, forceIntegrity: false, appContainer: false, noSeh: false });
    assert.deepEqual(image.sections.map((section) => [section.name, section.permissions]), [[".text", "rx"], [".rdata", "r"]]);
    assert.equal(image.sections[0]?.entropy, 0);
    assert.ok((image.sections[1]?.entropy as number) > 1);
    assert.deepEqual(image.imports, [
      { dll: "USER32.dll", delayed: false, functions: ["SetWindowsHookExW", "OpenClipboard", "MessageBoxW"] },
      { dll: "WS2_32.dll", delayed: false, functions: ["#115"] },
      { dll: "ole32.dll", delayed: true, functions: ["CoCreateInstance"] },
    ]);
    assert.deepEqual(image.exports, {
      dllName: "demo.dll",
      entries: [
        { name: "napi_register_module_v1", ordinal: 5 },
        { name: null, ordinal: 7 },
        { name: "Old", ordinal: 8, forwarder: "OTHER.New" },
      ],
    });
    assert.deepEqual(image.version, { fileVersion: "1.2.3.4", productVersion: "1.2.3.4", strings: { ProductName: "Demo Notes", FileVersion: "1.2.3" } });
    assert.deepEqual(image.manifest, {
      requestedExecutionLevel: "asInvoker",
      uiAccess: false,
      dpiAware: "true",
      dpiAwareness: "PerMonitorV2",
      supportedOs: ["Windows 10 or 11", "{00000000-0000-0000-0000-000000000001}"],
    });
    assert.equal(image.pdb, "demo.pdb");
    assert.equal(image.certificate.present, true);
    assert.equal(image.certificate.bytes, 64);
    assert.deepEqual(image.dotnet, { runtimeVersion: "2.5", ilOnly: true });
  });
}

test("a reproducible build has a hash where the date would be", () => {
  const image = parsePe(buildPe({ reproducible: true, timestamp: 0xdeadbeef }).bytes);
  assert.deepEqual(image.timestamp, { raw: 0xdeadbeef, iso: null, reproducibleBuild: true });
});

test("ASLR needs relocations", () => {
  assert.equal(parsePe(buildPe({ dllCharacteristics: 0x40, characteristics: 0x23 }).bytes).mitigations.aslr, false);
});

test("high-entropy ASLR needs ASLR", () => {
  assert.equal(parsePe(buildPe({ dllCharacteristics: 0x20 }).bytes).mitigations.highEntropyAslr, false);
  assert.equal(parsePe(buildPe({ dllCharacteristics: 0x60, characteristics: 0x23 }).bytes).mitigations.highEntropyAslr, false);
  assert.equal(parsePe(buildPe({ dllCharacteristics: 0x60 }).bytes).mitigations.highEntropyAslr, true);
});

const one: PeOptions = { imports: [{ dll: "a.dll", functions: ["One"] }] };
const oneImport = [{ dll: "a.dll", delayed: false, functions: ["One"] }];

test("raw data beyond a section's virtual size does not shadow the next section", () => {
  const built = buildPe(one);
  // .text claims raw data far past the page it occupies, over the addresses of the data section.
  built.bytes.writeUInt32LE(0x3000, built.sectionHeader(0) + 16);
  assert.deepEqual(parsePe(built.bytes).imports, oneImport);
});

test("a raw offset is rounded down to a sector", () => {
  const built = buildPe(one);
  built.bytes.writeUInt32LE(0x601, built.sectionHeader(1) + 20);
  assert.deepEqual(parsePe(built.bytes).imports, oneImport);
});

/** Lays a built image out as it is loaded, with the data section at its own address, and aligns it below a page. */
function flatten(options: PeOptions): Buffer {
  const built = buildPe(options);
  const data = built.bytes.subarray(0x600);
  const bytes = Buffer.alloc(0x2000 + data.length);
  built.bytes.copy(bytes, 0, 0, 0x600);
  data.copy(bytes, 0x2000);
  bytes.writeUInt32LE(0x200, 0x98 + 32);
  for (const [index, address] of [0x1000, 0x2000].entries()) {
    const header = built.sectionHeader(index);
    // Both sizes are far smaller than what the tables occupy, which a flat mapping does not care about.
    bytes.writeUInt32LE(0x10, header + 8);
    bytes.writeUInt32LE(0x10, header + 16);
    bytes.writeUInt32LE(address, header + 20);
  }
  return bytes;
}

test("an image aligned below a page is mapped flat, whatever its section sizes say", () => {
  const image = parsePe(flatten({ imports: [{ dll: "real.dll", functions: ["One"] }] }));
  assert.deepEqual(image.imports, [{ dll: "real.dll", delayed: false, functions: ["One"] }]);
  assert.deepEqual(image.problems, []);
});

test("an image aligned below a page whose sections move is reported", () => {
  const bytes = flatten(one);
  bytes.writeUInt32LE(0x600, buildPe().sectionHeader(1) + 20);
  const { problems } = parsePe(bytes);
  assert.equal(problems.length, 1);
  assert.match(problems[0] as string, /Windows refuses this image.*\.rdata/);
});

test("a flat image maps nothing past its declared size", () => {
  const bytes = flatten(one);
  bytes.writeUInt32LE(0x1000, 0x98 + 56);
  assert.match(parsePe(bytes).problems[0] as string, /outside every section/);
});

test("debug data is found by its file offset, mapped or not", () => {
  const built = buildPe({ pdb: "demo.pdb", cet: true });
  const entries = built.offset(built.tables[6] as number);
  // The address fields lead nowhere, as for data that is never loaded.
  for (const index of [0, 1]) built.bytes.writeUInt32LE(0x0900_0000, entries + index * 28 + 20);
  const image = parsePe(built.bytes);
  assert.equal(image.pdb, "demo.pdb");
  assert.equal(image.mitigations.cetShadowStack, true);
  assert.deepEqual(image.problems, []);
});

test("reads no more of a debug record than a name needs", () => {
  // The padding keeps the capped read inside the file.
  const built = buildPe({ pdb: "demo.pdb", certificate: 8192 });
  built.bytes.writeUInt32LE(0xffff_ffff, built.offset(built.tables[6] as number) + 16);
  const image = parsePe(built.bytes);
  assert.equal(image.pdb, "demo.pdb");
  assert.deepEqual(image.problems, []);
});

test("an import table may end in zero-filled memory", () => {
  const built = buildPe(one);
  const onDisk = built.offset(built.tables[1] as number) - 0x600 + 20;
  built.bytes.writeUInt32LE(onDisk, built.sectionHeader(1) + 16);
  const image = parsePe(built.bytes);
  assert.deepEqual(image.imports, oneImport);
  assert.deepEqual(image.problems, []);
});

test("a table entry can run from one section into the next", () => {
  const built = buildPe(one);
  // Twelve bytes of the first descriptor lie in the zeros after .text, the other eight open the data section.
  built.bytes.writeUInt32LE(0x1ff4, built.directoryEntry(1));
  built.bytes.writeUInt32LE(0x200a, built.offset(0x2000));
  built.bytes.writeUInt32LE(0x2010, built.offset(0x2004));
  const image = parsePe(built.bytes);
  assert.deepEqual(image.imports, [{ dll: "One", delayed: false, functions: ["One"] }]);
  assert.deepEqual(image.problems, []);
});

test("raw data past a section's last page is not part of memory", () => {
  const built = buildPe({ manifest: " ".repeat(8192) });
  // The data section occupies one page, and a descriptor's name field falls just after it.
  built.bytes.writeUInt32LE(0x10, built.sectionHeader(1) + 8);
  built.bytes.writeUInt32LE(0x2ff4, built.directoryEntry(1));
  built.bytes.writeUInt32LE(20, built.directoryEntry(1) + 4);
  const image = parsePe(built.bytes);
  assert.deepEqual(image.imports, []);
  assert.ok(!image.problems.some((problem) => problem.startsWith("Import table")));
});

test("an import table ends at the first descriptor without a name", () => {
  const built = buildPe(one);
  built.bytes.writeUInt32LE(0x0900_0000, built.offset(built.tables[1] as number) + 20 + 16);
  const image = parsePe(built.bytes);
  assert.deepEqual(image.imports, oneImport);
  assert.deepEqual(image.problems, []);
});

test("reads delay descriptors that hold virtual addresses", () => {
  for (const bits of [32, 64] as const) {
    const image = parsePe(buildPe({ bits, delayImports: [{ dll: "old.dll", functions: ["Late", 7] }], delayVirtualAddresses: true }).bytes);
    assert.deepEqual(image.imports, [{ dll: "old.dll", delayed: true, functions: ["Late", "#7"] }]);
    assert.deepEqual(image.problems, []);
  }
});

test("falls back to the address table when there is no lookup table", () => {
  assert.deepEqual(parsePe(buildPe({ ...one, noLookupTable: true }).bytes).imports, oneImport);
});

test("only addresses inside the export directory are forwarders", () => {
  const built = buildPe({ exports: { dll: "a.dll", entries: [{ name: "f" }] } });
  const rva = built.tables[0] as number;
  const size = built.bytes.readUInt32LE(built.directoryEntry(0) + 4);
  const slot = built.offset(rva) + 40;
  const forwarderAt = (address: number): string | undefined => {
    built.bytes.writeUInt32LE(address, slot);
    return parsePe(built.bytes).exports.entries[0]?.forwarder;
  };
  assert.equal(forwarderAt(rva + size - 1), "");
  assert.equal(forwarderAt(rva + size), undefined);
  assert.equal(forwarderAt(rva - 1), undefined);
});

test("reads the name from an NB10 record", () => {
  assert.equal(parsePe(buildPe({ pdb: "old-name.pdb", nb10: true }).bytes).pdb, "old-name.pdb");
});

test("screen capture needs more than copying bitmaps", () => {
  const found = (functions: string[]): string[] => capabilitiesOf([{ dll: "gdi32.dll", delayed: false, functions }]).flatMap((capability) => capability.symbols);
  assert.deepEqual(found(["BitBlt"]), []);
  assert.deepEqual(found(["GetWindowDC"]), []);
  assert.deepEqual(found(["BitBlt", "GetWindowDC"]), ["gdi32.dll!BitBlt", "gdi32.dll!GetWindowDC"]);
  assert.deepEqual(found(["PrintWindow"]), ["gdi32.dll!PrintWindow"]);
});

test("stops at 4096 imported DLLs", () => {
  const read = (count: number) => parsePe(buildPe({ imports: Array.from({ length: count }, () => ({ dll: "a.dll", functions: [] })) }).bytes);
  assert.deepEqual(read(4096).problems, []);
  const over = read(4097);
  assert.equal(over.imports.length, 4096);
  assert.match(over.problems[0] as string, /More than 4096 imported DLLs/);
});

test("stops at 200000 imported functions", () => {
  const read = (count: number) => parsePe(buildPe({ imports: [{ dll: "a.dll", functions: Array<number>(count).fill(1) }] }).bytes, { entropy: false });
  assert.deepEqual(read(200_000).problems, []);
  const over = read(200_001);
  assert.equal(over.imports[0]?.functions.length, 200_000);
  assert.match(over.problems[0] as string, /More than 200000 imported functions/);
});

test("bounds one name and all names together", () => {
  const read = (length: number, count: number) => parsePe(buildPe({ imports: [{ dll: "a.dll", functions: Array<string>(count).fill("n".repeat(length)) }] }).bytes, { entropy: false });
  assert.deepEqual(read(4095, 1).problems, []);
  assert.match(read(4096, 1).problems[0] as string, /Unterminated name/);
  assert.match(read(4095, 4200).problems[0] as string, /add up to more/);
});

test("does not measure overlapping sections over and over", () => {
  const built = buildPe();
  built.bytes.writeUInt16LE(5, 0x84 + 2);
  for (let index = 2; index < 5; index += 1) {
    // Each extra section covers the whole file.
    built.bytes.writeUInt32LE(built.bytes.length, built.sectionHeader(index) + 16);
  }
  const image = parsePe(built.bytes);
  assert.deepEqual(image.sections.map((section) => section.entropy === null), [false, false, false, true, true]);
  assert.equal(image.problems.filter((problem) => problem.includes("sections overlap")).length, 2);
});

test("stops at 20000 resource entries", () => {
  const read = (declared: number) => {
    const built = buildPe({ manifest: " ".repeat(200_000) });
    built.bytes.writeUInt16LE(declared, built.offset(built.tables[2] as number) + 14);
    return parsePe(built.bytes, { entropy: false }).problems;
  };
  // The name and language levels below the manifest count too.
  assert.deepEqual(read(19_998), []);
  assert.match(read(19_999)[0] as string, /More than 20000 resource entries/);
});

test("capabilities come with the symbols that justify them", () => {
  const found = capabilitiesOf(parsePe(buildPe(full).bytes).imports);
  assert.deepEqual(
    found.map((capability) => [capability.name, capability.symbols]),
    [
      ["keyboard and mouse monitoring", ["user32.dll!SetWindowsHookExW"]],
      ["clipboard", ["user32.dll!OpenClipboard"]],
      ["networking", ["ws2_32.dll!#115"]],
      ["COM and WinRT", ["ole32.dll!CoCreateInstance"]],
    ],
  );
  assert.ok(found.every((capability) => capability.confidence === "inferred"));
  assert.deepEqual(capabilitiesOf([{ dll: "USER32.dll", delayed: false, functions: ["RegisterClassW"] }]), []);
});

test("manifests in UTF-16 are read", () => {
  const xml = '<requestedExecutionLevel level="requireAdministrator" uiAccess="true"/>';
  const facts = readManifest(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, "utf16le")]));
  assert.equal(facts.requestedExecutionLevel, "requireAdministrator");
  assert.equal(facts.uiAccess, true);
});

test("hostile manifests are read in linear time", { timeout: 10_000 }, () => {
  const size = 1024 * 1024;
  for (const piece of ["<!--", "<a:", "<dpiAware", "<supportedOS Id", "<requestedExecutionLevel level ", " "]) {
    readManifest(Buffer.from(piece.repeat(Math.ceil(size / piece.length))));
  }
  readManifest(Buffer.from(`<supportedOS Id${" ".repeat(size)}<requestedExecutionLevel level${" ".repeat(size)}`));
});

test("rejects what is not a PE file", () => {
  for (const bytes of [Buffer.alloc(0), Buffer.from("MZ"), Buffer.alloc(128), Buffer.concat([Buffer.from("MZ"), Buffer.alloc(126, 0xff)])]) {
    assert.throws(() => parsePe(bytes), { code: "not_pe" });
  }
});

/** Anything the parser cannot do with a file must surface as a RevError or a problem. */
function survives(bytes: Buffer): void {
  try {
    parsePe(bytes);
  } catch (error) {
    assert.ok(error instanceof RevError, String(error));
  }
}

test("survives truncation at any length", () => {
  const { bytes } = buildPe(full);
  for (let length = 0; length < bytes.length; length += 7) survives(bytes.subarray(0, length));
});

test("survives random damage", () => {
  const { bytes } = buildPe(full);
  // A fixed seed keeps a failure reproducible.
  let seed = 1;
  const random = (below: number): number => {
    seed = (Math.imul(seed, 48271) >>> 0) % 0x7fffffff;
    return seed % below;
  };
  for (let round = 0; round < 3000; round += 1) {
    const copy = Buffer.from(bytes);
    for (let change = 0; change < 1 + random(4); change += 1) {
      const at = random(copy.length - 4);
      if (random(2) === 0) copy[at] = random(256);
      else copy.writeUInt32LE(random(2) === 0 ? 0xffffffff : random(0x4000), at);
    }
    survives(copy);
  }
});

test("reports addresses outside every section", () => {
  const built = buildPe(full);
  for (const index of [0, 1, 2, 6, 13, 14]) built.bytes.writeUInt32LE(0x0900_0000, built.directoryEntry(index));
  const image = parsePe(built.bytes);
  assert.equal(image.problems.length, 6);
  assert.ok(image.problems.every((problem) => problem.includes("outside every section")));
  assert.deepEqual(image.imports, []);
});

test("stops at a resource directory that loops", () => {
  const built = buildPe({ manifest: "<a/>" });
  const root = built.offset(built.tables[2] as number);
  // The name level points back at the root.
  built.bytes.writeUInt32LE(0x8000_0000, root + 24 + 16 + 4);
  const image = parsePe(built.bytes);
  assert.deepEqual(image.problems, ["The resource directory refers back to itself."]);
  assert.equal(image.manifest, null);
});

test("bounds huge counts", () => {
  const built = buildPe(full);
  const exports = built.offset(built.tables[0] as number);
  built.bytes.writeUInt32LE(0xffff_ffff, exports + 20);
  const resources = built.offset(built.tables[2] as number);
  built.bytes.writeUInt16LE(0xffff, resources + 14);
  built.bytes.writeUInt16LE(0xffff, 0x84 + 2);
  built.bytes.writeUInt32LE(0xffff_ffff, built.directoryEntry(0) - 4);
  const image = parsePe(built.bytes);
  assert.ok(image.problems.some((problem) => problem.startsWith("Export table:")));
  assert.ok(image.problems.some((problem) => problem.includes("sections")));
  assert.ok(image.problems.some((problem) => problem.includes("data directories")));
  assert.ok(image.sections.length <= 96);
});

test("keeps what was read before an import table breaks off", () => {
  const built = buildPe({ imports: [{ dll: "a.dll", functions: ["One"] }] });
  const descriptors = built.offset(built.tables[1] as number);
  // The terminator becomes a second entry that names nothing readable.
  built.bytes.writeUInt32LE(0x0900_0000, descriptors + 20 + 12);
  const image = parsePe(built.bytes);
  assert.deepEqual(image.imports, [{ dll: "a.dll", delayed: false, functions: ["One"] }]);
  assert.equal(image.problems.length, 1);
});

test("flags a certificate table that lies outside the file", () => {
  const built = buildPe({ certificate: 16 });
  built.bytes.writeUInt32LE(0x7fff_ffff, built.directoryEntry(4) + 4);
  const image = parsePe(built.bytes);
  assert.equal(image.certificate.present, false);
  assert.equal(image.problems.length, 1);
});
