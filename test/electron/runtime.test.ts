import assert from "node:assert/strict";
import { symlink } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { UNRESTRICTED } from "../../src/core/policy.ts";
import { MAX_WIRE_BYTES, SENTINEL, parseWire } from "../../src/electron/fuses.ts";
import { electronRuntime } from "../../src/electron/operations.ts";
import { scanBinary } from "../../src/electron/runtime.ts";
import { packAsar, tempDir, writeTree } from "../support/fixtures.ts";

const context = { policy: UNRESTRICTED };

const wire = (states: string | number[], version = 1): Buffer => {
  const bytes = Buffer.from(states as string);
  return Buffer.concat([Buffer.from(SENTINEL), Buffer.from([version, bytes.length]), bytes]);
};

const binary = (...parts: (string | Buffer)[]): Buffer => Buffer.concat([Buffer.from("MZ"), ...parts.flatMap((part) => [Buffer.alloc(100), Buffer.from(part)]), Buffer.alloc(100)]);

const executable = binary("Electron/40.1.2 ", wire("10r1010"), "Chrome/144.0.7000.10 Safari", "https://nodejs.org/download/release/v24.1.0/node-v24.1.0.tar.gz");

const install = {
  "Demo Notes.exe": executable,
  "Uninstall Demo Notes.exe": Buffer.alloc(executable.length * 2),
  "resources/app.asar": packAsar({ "package.json": JSON.stringify({ name: "demo-notes", productName: "Demo Notes", version: "1.0.0", main: "main.js" }) }),
  "resources/app.asar.unpacked/node_modules/demo-addon/build/demo.node": "x",
  "resources/app.asar.unpacked/node_modules/demo-addon/index.js": "x",
  "resources/app-update.yml": "provider: generic\nurl: https://updates.example.invalid/feed?token=do-not-report\nchannel: 'beta'\n",
};

const run = async (target: string): Promise<{ data: any; limitations: string[] }> => (await electronRuntime.run({ target }, context)) as { data: any; limitations: string[] };

test("describes an installed application", async (t) => {
  const root = await writeTree(await tempDir(t), install);
  const { data, limitations } = await run(root);
  assert.equal(data.executable, "Demo Notes.exe");
  assert.deepEqual(data.versions, { electron: "40.1.2", chrome: "144.0.7000.10", node: "24.1.0" });
  assert.deepEqual(data.fuseWires.map((found: any) => found.fuses.map((fuse: any) => fuse.state)), [["on", "off", "removed", "on", "off", "on", "off"]]);
  assert.equal(data.fuseWires[0].fuses[0].name, "RunAsNode");
  assert.equal(data.fuseWires[0].evidence.offset, executable.indexOf(SENTINEL));
  assert.deepEqual(data.securityNotes.map((note: any) => note.fuse), ["RunAsNode", "EnableCookieEncryption", "EnableNodeCliInspectArguments", "EnableEmbeddedAsarIntegrityValidation"]);
  assert.equal(data.asar, true);
  assert.deepEqual(data.app, { name: "demo-notes", productName: "Demo Notes", version: "1.0.0", main: "main.js" });
  assert.deepEqual(data.unpackedNativeModules, ["node_modules/demo-addon/build/demo.node"]);
  assert.deepEqual(data.update, { provider: "generic", channel: "beta" });
  assert.ok(!JSON.stringify(data).includes("do-not-report"));
  assert.equal(limitations.length, 1);
});

test("accepts the executable itself", async (t) => {
  const root = await writeTree(await tempDir(t), install);
  const { data } = await run(path.join(root, "Demo Notes.exe"));
  assert.equal(data.app.name, "demo-notes");
  assert.equal(data.versions.electron, "40.1.2");
});

test("finds the newest release of a Squirrel install, an app bundle and a Linux build", async (t) => {
  const root = await tempDir(t);
  await writeTree(root, {
    "squirrel/Update.exe": "MZ",
    "squirrel/demo.exe": "MZ",
    "squirrel/app-1.9.0/demo.exe": binary("Electron/1.9.0"),
    "squirrel/app-1.10.0/demo.exe": binary("Electron/1.10.0"),
    "squirrel/app-1.10.0/resources/app/package.json": '{"name":"demo-notes"}',
    "Demo.app/Contents/MacOS/Demo": "launcher",
    "Demo.app/Contents/Frameworks/Electron Framework.framework/Electron Framework": binary(wire("1"), wire("0"), "Electron/41.0.0-beta.2"),
    "linux/demo-notes": Buffer.concat([Buffer.from("\x7fELF"), wire("0")]),
    "linux/chrome-sandbox": Buffer.concat([Buffer.from("\x7fELF"), Buffer.alloc(4096)]),
    "linux/LICENSE": "x".repeat(9000),
  });
  const squirrel = (await run(path.join(root, "squirrel"))).data;
  assert.equal(squirrel.versions.electron, "1.10.0");
  assert.equal(squirrel.app.name, "demo-notes");
  const mac = await run(path.join(root, "Demo.app"));
  assert.equal(mac.data.executable, "Contents/MacOS/Demo");
  assert.equal(mac.data.versions.electron, "41.0.0-beta.2");
  assert.equal(mac.data.fuseWires.length, 2);
  assert.ok(mac.limitations.some((text) => text.includes("differ from each other")));
  const linux = (await run(path.join(root, "linux"))).data;
  assert.equal(linux.executable, "demo-notes");
  assert.equal(linux.fuseWires.length, 1);
});

test("says so when there is no wire, no version or no application", async (t) => {
  const root = await writeTree(await tempDir(t), { "plain/tool.exe": binary("nothing here"), "empty/readme.txt": "x" });
  const { data, limitations } = await run(path.join(root, "plain"));
  assert.deepEqual(data.fuseWires, []);
  assert.deepEqual(data.versions, { electron: null, chrome: null, node: null });
  assert.equal(data.app, null);
  assert.ok(limitations.some((text) => text.startsWith("No fuse wire")));
  await assert.rejects(run(path.join(root, "empty")), { code: "not_found" });
});

test("reports unknown schemas, extra fuses and stray sentinels", async (t) => {
  const root = await writeTree(await tempDir(t), {
    "future/a.exe": binary(wire("11", 9)),
    "extra/a.exe": binary(wire("00000000001"), SENTINEL, wire("0x"), Buffer.from([...Buffer.from(SENTINEL), 1, 200])),
  });
  const future = await run(path.join(root, "future"));
  assert.deepEqual(future.data.fuseWires[0].fuses, [{ index: 0, name: null, state: "on" }, { index: 1, name: null, state: "on" }]);
  assert.ok(future.limitations.some((text) => text.includes("unknown schema")));
  const extra = await run(path.join(root, "extra"));
  assert.equal(extra.data.fuseWires.length, 1);
  assert.deepEqual(extra.data.fuseWires[0].fuses.at(-1), { index: 10, name: null, state: "on" });
  assert.ok(extra.limitations.some((text) => text.includes("3 more time")));
  assert.ok(extra.limitations.some((text) => text.includes("by index only")));
});

test("a linked folder in a bundle does not escape the read roots", async (t) => {
  const root = await writeTree(await tempDir(t), { "in/Demo.app/Contents/Info.plist": "x", "out/Demo": "MZ" });
  await symlink(path.join(root, "out"), path.join(root, "in", "Demo.app", "Contents", "MacOS"), "junction");
  const policy = { readRoots: [path.join(root, "in")], writeRoots: [] };
  await assert.rejects(electronRuntime.run({ target: path.join(root, "in", "Demo.app") }, { policy }), { code: "outside_roots" });
});

test("names all nine fuses of the schema", () => {
  assert.deepEqual(parseWire(wire("111111111"), 0, 0)?.fuses.map((fuse) => fuse.name), [
    "RunAsNode",
    "EnableCookieEncryption",
    "EnableNodeOptionsEnvironmentVariable",
    "EnableNodeCliInspectArguments",
    "EnableEmbeddedAsarIntegrityValidation",
    "OnlyLoadAppFromAsar",
    "LoadBrowserProcessSpecificV8Snapshot",
    "GrantFileProtocolExtraPrivileges",
    "WasmTrapHandlers",
  ]);
});

test("looks past a larger program that is not Electron", async (t) => {
  const root = await writeTree(await tempDir(t), { "big-tool.exe": Buffer.alloc(executable.length * 2), "Demo Notes.exe": executable });
  const { data, limitations } = await run(root);
  assert.equal(data.executable, "Demo Notes.exe");
  assert.deepEqual(data.otherExecutables, ["big-tool.exe"]);
  assert.equal(data.fuseWires.length, 1);
  assert.equal(data.versions.electron, "40.1.2");
  assert.ok(limitations.some((text) => text.startsWith("big-tool.exe has no fuse wire")));
});

test("says when the framework lies outside the read roots", async (t) => {
  const root = await writeTree(await tempDir(t), { "in/Demo.app/Contents/MacOS/Demo": "launcher", "in/Demo.app/Contents/Frameworks/keep": "", "out/Electron Framework": binary(wire("1")) });
  await symlink(path.join(root, "out"), path.join(root, "in", "Demo.app", "Contents", "Frameworks", "Electron Framework.framework"), "junction");
  const policy = { readRoots: [path.join(root, "in")], writeRoots: [] };
  const { data, limitations } = await electronRuntime.run({ target: path.join(root, "in", "Demo.app") }, { policy });
  assert.deepEqual((data as any).fuseWires, []);
  assert.ok(limitations.some((text) => text.startsWith("The Electron framework was not read")));
});

test("reveals nothing through a resources folder that leads outside the roots", async (t) => {
  const root = await writeTree(await tempDir(t), { "in/demo.exe": executable, "out/app.asar": packAsar({ "package.json": "{}" }) });
  await symlink(path.join(root, "out"), path.join(root, "in", "resources"), "junction");
  const policy = { readRoots: [path.join(root, "in")], writeRoots: [] };
  const { data, limitations } = await electronRuntime.run({ target: path.join(root, "in") }, { policy });
  assert.equal((data as any).asar, false);
  assert.equal((data as any).app, null);
  assert.ok(limitations.some((text) => text.startsWith("Resources not read")));
});

test("parses inherit and rejects malformed wires", () => {
  assert.equal(parseWire(wire([0x90]), 0, 0)?.fuses[0]?.state, "inherit");
  for (const bad of [Buffer.from(SENTINEL), wire(""), wire("1", 0), wire("2"), wire("11").subarray(0, -1)]) assert.equal(parseWire(bad, 0, 0), null);
});

test("finds each thing exactly once wherever the chunk seams fall", async (t) => {
  const root = await tempDir(t);
  const chunk = MAX_WIRE_BYTES;
  for (let shift = 0; shift < chunk * 2; shift += 13) {
    const bytes = Buffer.concat([Buffer.alloc(shift), wire("101"), Buffer.from(" Electron/40.0.0 "), Buffer.alloc(700)]);
    await writeTree(root, { "a.exe": bytes });
    const facts = await scanBinary(path.join(root, "a.exe"), chunk);
    assert.deepEqual(facts.wires.map((found) => found.offset), [shift], `shift ${shift}`);
    assert.deepEqual(facts.electron, ["40.0.0"], `shift ${shift}`);
    assert.equal(facts.strayMarkers, 0);
  }
});
