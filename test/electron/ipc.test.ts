import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { UNRESTRICTED } from "../../src/core/policy.ts";
import { analyseIpc, electronIpc } from "../../src/electron/ipc.ts";
import { memorySource, packAsar, tempDir } from "../support/fixtures.ts";
import { commonjs, esm, hostile } from "./demo.ts";

type Data = Awaited<ReturnType<typeof analyseIpc>>["data"];

const channel = (data: Data, name: string) => {
  const found = data.channels.find((item) => item.channel === name);
  assert.ok(found, `no channel ${name} among ${data.channels.map((item) => item.channel).join(", ")}`);
  return found;
};
const member = (data: Data, global: string, name: string) => {
  const found = data.exposed.find((item) => item.global === global)?.members.find((item) => item.path === name);
  assert.ok(found, `no member ${global}.${name}`);
  return found;
};

test("classifies files and follows wrappers across chunks", async () => {
  const { data } = await analyseIpc(memorySource(esm));
  assert.deepEqual(data.files, { entry: "dist/main/index.js", main: 2, preload: ["dist/preload/preload.js"], utility: [], renderer: 1 });

  const read = channel(data, "notes:read");
  assert.equal(read.kind, "request-response");
  assert.equal(read.registrations.length, 1);
  assert.equal(read.registrations[0]?.file, "dist/main/index.js");
  assert.equal(read.uses[0]?.exposedAs, "demo.read");
  assert.equal(read.uses[0]?.side, "preload");

  const save = channel(data, "notes:save");
  assert.deepEqual([save.registrations.length, save.uses.length], [1, 1]);
  assert.equal(save.uses[0]?.exposedAs, "demo.save");
  assert.equal(channel(data, "notes:log").kind, "one-way");
  for (const name of ["bulk:a", "bulk:b", "each:a"]) assert.equal(channel(data, name).registrations.length, 1);
});

test("finds senders behind a window variable and says when the receiver is only assumed", async () => {
  const { data } = await analyseIpc(memorySource(esm));
  const changed = channel(data, "notes:changed");
  assert.equal(changed.direction, "main-to-renderer");
  assert.equal(changed.uses[0]?.side, "main");
  assert.equal(changed.registrations[0]?.file, "dist/preload/preload.js");
  // `win` is assigned a BrowserWindow, but inside the wrapper it is only a parameter.
  assert.equal(changed.uses[0]?.confidence, "inferred");
  assert.equal(channel(data, "note:${…}:saved").uses[0]?.confidence, undefined);
  assert.equal(channel(data, "note:${…}:saved").dynamic, true);
  assert.equal(channel(data, "file:${…}").uses[0]?.exposedAs, "demo.files.open");
  // The renderer's own argument completes the name.
  assert.equal(channel(data, "file:3").uses[0]?.side, "renderer");
});

test("does not mistake a shadowing name for the wrapper or for electron", async () => {
  const { data } = await analyseIpc(memorySource(esm));
  assert.ok(!data.channels.some((item) => item.channel.startsWith("never:")));
});

test("lists exposed members with arity, channels and renderer calls", async () => {
  const { data } = await analyseIpc(memorySource(esm));
  assert.deepEqual(member(data, "demo", "read"), { path: "read", kind: "function", arity: 1, channels: [{ channel: "notes:read", verb: "ipcRenderer.invoke" }], calls: 2 });
  assert.equal(member(data, "demo", "save").arity, 2);
  assert.equal(member(data, "demo", "save").calls, 1);
  assert.equal(member(data, "demo", "platform").kind, "value");
  assert.equal(member(data, "demo", "files.open").calls, 1);
  assert.equal(member(data, "demo", "onChanged").arity, 1);
  assert.equal(member(data, "demo", "onChanged").calls, 1);
  assert.equal(member(data, "demo", "log").calls, 1);
});

test("reports channels with only one end", async () => {
  const { data } = await analyseIpc(memorySource(esm));
  const orphans = Object.fromEntries(data.orphans.map((orphan) => [orphan.channel, orphan.problem]));
  assert.equal(orphans["notes:missing"], "used but never registered");
  assert.equal(orphans["notes:unused"], "registered but never used");
  assert.equal(orphans["notes:read"], undefined);
  assert.ok(data.orphans.every((orphan) => orphan.confidence === "inferred" && orphan.explanation));
});

test("reads CommonJS output, passthrough bridges and files that do not parse", async () => {
  const { data, limitations } = await analyseIpc(memorySource(commonjs));
  assert.equal(channel(data, "cfg:get").registrations.length, 1);
  assert.equal(channel(data, "cfg:set").registrations.length, 1);
  assert.equal(channel(data, "cfg:get").uses[0]?.exposedAs, "bridge.invoke");
  assert.equal(channel(data, "cfg:get").uses[0]?.side, "renderer");
  assert.equal(channel(data, "boot:late").uses.length, 1);
  assert.equal(channel(data, "boot:done").uses.length, 1);
  assert.equal(channel(data, "boot:done").registrations.length, 1);
  assert.equal(member(data, "bridge", "invoke").passthrough, "ipcRenderer.invoke");
  assert.equal(member(data, "bridge", "invoke").calls, 2);
  assert.ok(data.orphans.some((orphan) => orphan.channel === "cfg:nothing"));
  assert.ok(!data.channels.some((item) => item.dynamic), "an exposed passthrough is not an unknown channel");
  assert.ok(limitations.some((text) => text.includes("broken.js")));
});

test("stays bounded on code that feeds on itself", { timeout: 20_000 }, async () => {
  const { data } = await analyseIpc(memorySource(hostile));
  assert.ok(data.channels.length < 2000);
});

test("runs as an operation on an asar archive", async (t) => {
  const archive = path.join(await tempDir(t), "app.asar");
  await writeFile(archive, packAsar(esm));
  const result = await electronIpc.run({ target: archive }, { policy: UNRESTRICTED });
  assert.ok((result.data as Data).channels.length > 5);
  assert.doesNotMatch(JSON.stringify(result.data), /=>|function\s*\(/);
});
