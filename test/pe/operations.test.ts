import assert from "node:assert/strict";
import { open, symlink, truncate } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { UNRESTRICTED } from "../../src/core/policy.ts";
import { runOperation } from "../../src/core/run.ts";
import { peInspect, peScan } from "../../src/pe/operations.ts";
import { tempDir, writeTree } from "../support/fixtures.ts";
import { buildPe } from "../support/pe.ts";

const context = { policy: UNRESTRICTED };

const addon = buildPe({
  characteristics: 0x2022,
  exports: { dll: "addon.node", entries: [{ name: "napi_register_module_v1" }, { name: "node_register_module_v115" }] },
  imports: [{ dll: "winmm.dll", functions: ["waveInOpen"] }],
}).bytes;

test("inspects a native addon", async (t) => {
  const root = await writeTree(await tempDir(t), { "addon.node": addon });
  const { data, limitations } = (await peInspect.run({ target: path.join(root, "addon.node") }, context)) as { data: any; limitations: string[] };
  assert.equal(data.kind, "node");
  assert.deepEqual(data.nodeAddon, { napiRegister: true, nodeRegisterModules: ["node_register_module_v115"] });
  assert.equal(data.exports.total, 2);
  assert.deepEqual(data.capabilities.map((capability: any) => capability.name), ["audio capture"]);
  assert.ok(limitations.some((text) => text.includes("no signature is validated")));
});

test("refuses a file that is not a binary or lies outside the roots", async (t) => {
  const root = await writeTree(await tempDir(t), { "in/a.dll": "hello", "out/b.dll": addon });
  await assert.rejects(peInspect.run({ target: path.join(root, "in", "a.dll") }, context), { code: "not_pe" });
  const policy = { readRoots: [path.join(root, "in")], writeRoots: [] };
  await assert.rejects(peInspect.run({ target: path.join(root, "out", "b.dll") }, { policy }), { code: "outside_roots" });
  await assert.rejects(peScan.run({ target: path.join(root, "out") }, { policy }), { code: "outside_roots" });
  await assert.rejects(peScan.run({ target: path.join(root, "in", "a.dll") }, context), { code: "not_a_directory" });
});

test("keeps C symbols that look like key prefixes", async (t) => {
  const names = ["sk_X509_free", "sk_X509_NAME_ENTRY_pop_free"];
  const root = await writeTree(await tempDir(t), { "a.dll": buildPe({ exports: { dll: "a.dll", entries: names.map((name) => ({ name })) } }).bytes });
  const envelope = await runOperation(peInspect, { target: path.join(root, "a.dll") }, context, { view: { pointer: "/exports/entries" } });
  assert.deepEqual((envelope.value as { name: string }[]).map((entry) => entry.name), names);
});

test("says when the file limit ends a scan", async (t) => {
  const root = await writeTree(await tempDir(t), { "a.dll": addon, "b.dll": addon });
  const limited = (await peScan.run({ target: root, max_files: 1 }, context)) as { data: any; limitations: string[] };
  assert.equal(limited.data.filesSeen, 1);
  assert.equal(limited.data.peFiles, 1);
  assert.ok(limited.limitations.some((text) => text.startsWith("Stopped after 1 files")));
  const whole = await peScan.run({ target: root, max_files: 2 }, context);
  assert.ok(!whole.limitations.some((text) => text.startsWith("Stopped")));
});

test("scans a directory without following links", async (t) => {
  const root = await tempDir(t);
  const app = buildPe({ version: { file: [2, 0, 0, 0], strings: { ProductName: "Demo Notes" } }, certificate: 8 }).bytes;
  await writeTree(root, { "app/Demo Notes.exe": app, "app/native/addon.node": addon, "app/readme.txt": "hi", "app/broken.dll": "MZ but nothing else", "elsewhere/x.dll": addon, "app/huge.dll": "MZ" });
  await truncate(path.join(root, "app", "huge.dll"), 512 * 1024 * 1024 + 1);
  await (await open(path.join(root, "app", "empty"), "w")).close();
  await symlink(path.join(root, "elsewhere"), path.join(root, "app", "door"), "junction");
  const { data, limitations } = (await peScan.run({ target: path.join(root, "app") }, context)) as { data: any; limitations: string[] };
  assert.equal(data.peFiles, 2);
  assert.deepEqual(data.files[0], { path: "Demo Notes.exe", machine: "x64", kind: "exe", productName: "Demo Notes", fileVersion: "2.0.0.0", hasCertificateTable: true, importDlls: 0, exports: 0, capabilities: [] });
  assert.deepEqual(data.files[1], { path: "native/addon.node", machine: "x64", kind: "node", productName: null, fileVersion: null, hasCertificateTable: false, importDlls: 1, exports: 2, capabilities: ["audio capture"] });
  assert.ok(limitations.includes("Link not followed: door"));
  assert.ok(limitations.includes("Skipped, larger than 512 MB: huge.dll"));
  assert.ok(limitations.some((text) => text.startsWith("Not parsed: broken.dll")));
});
