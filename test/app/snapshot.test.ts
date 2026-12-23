import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { snapshotOperations, stableName } from "../../src/app/snapshot.ts";
import { defineOperation } from "../../src/core/operation.ts";
import { UNRESTRICTED } from "../../src/core/policy.ts";
import { runOperation } from "../../src/core/run.ts";
import { withSource } from "../../src/core/source.ts";
import { operations } from "../../src/registry.ts";
import { packAsar, tempDir, writeTree } from "../support/fixtures.ts";

/** Reads the channel list from a file, so the test controls what an analysis reports. */
const channels = defineOperation({
  name: "demo.channels",
  title: "x",
  description: "x",
  input: { target: z.string().describe("x") },
  run: async ({ target }, { policy }) =>
    withSource(policy, target, async (source) => ({ data: { channels: JSON.parse(await source.readText("channels.json")).map((channel: string, line: number) => ({ channel, evidence: [{ line }] })) }, limitations: ["partial"] })),
});
const failing = defineOperation({ name: "demo.fails", title: "x", description: "x", input: { target: z.string().describe("x") }, run: async () => Promise.reject(new Error("no")) });
const [snapshot, diff] = snapshotOperations([channels, failing]);
const context = { policy: UNRESTRICTED };

test("only content hashes are left out of names", () => {
  for (const [name, stable] of [
    ["assets/index-CSiOhEvA.css", "assets/index.css"],
    ["assets/index-a1b2c3d4.js", "assets/index.js"],
    ["assets/index.0123456789abcdef0123.js", "assets/index.js"],
    ["assets/index-a1b2c3d4.js.map", "assets/index.js.map"],
  ]) assert.equal(stableName(name!), stable);
  for (const name of ["assets/audio-recorder.js", "main/index.js", "fonts/Roboto-SemiBold.ttf", "migration-20240101.sql", "splash-1024x768.png", "a/x-CHANGELOG.md"]) assert.equal(stableName(name), name);
});

const pack = (version: string, list: string[], extra: Record<string, string> = {}): Buffer => packAsar({ "package.json": JSON.stringify({ name: "demo", version }), "channels.json": JSON.stringify(list), ...extra });
const paths = (files: { path: string }[]): string[] => files.map((file) => file.path);

async function compare(before: string, after: string): Promise<{ data: any; limitations: string[] }> {
  return diff!.run({ before, after }, context) as Promise<{ data: any; limitations: string[] }>;
}

test("compares apps and saved snapshots alike", async (t) => {
  const root = await tempDir(t);
  await writeTree(root, {
    "old.asar": pack("1.0.0", ["open", "gone"], { "a/x-AAAAAAA1.js": "1", "a/same-BBBBBBB1.js": "s", "old.txt": "" }),
    "new.asar": pack("1.1.0", ["fresh", "open"], { "a/x-AAAAAAA2.js": "22", "a/x-AAAAAAA3.js": "3", "a/same-BBBBBBB2.js": "s", "new.txt": "" }),
  });
  const at = (name: string): string => path.join(root, name);
  await runOperation(snapshot!, { target: at("old.asar") }, context, { view: {}, outputFile: at("old.json") });
  const results = [];
  for (const before of ["old.asar", "old.json"]) {
    const { data, limitations } = await compare(at(before), at("new.asar"));
    results.push(data);
    assert.deepEqual([data.before.version, data.after.version], ["1.0.0", "1.1.0"]);
    assert.deepEqual(paths(data.files.added), ["a/x-AAAAAAA3.js", "new.txt"]);
    assert.deepEqual(paths(data.files.removed), ["old.txt"]);
    assert.deepEqual(data.files.changed.map((file: any) => [file.path, file.from]), [["package.json", undefined], ["channels.json", undefined], ["a/x-AAAAAAA2.js", "a/x-AAAAAAA1.js"]]);
    assert.deepEqual(paths(data.changes["demo.channels"]), ["/channels/gone", "/channels/fresh"]);
    assert.equal(data.installation, null);
    assert.ok(limitations.includes("both: demo.fails did not run: no"));
    assert.ok(limitations.includes("both: demo.channels: partial"));
  }
  assert.deepEqual(results[0], results[1]);
  await writeFile(at("other.json"), "{}");
  await assert.rejects(compare(at("other.json"), at("new.asar")), { code: "bad_snapshot" });
});

test("what one side could not see comes first, also from a saved snapshot", async (t) => {
  const root = await tempDir(t);
  await writeTree(root, { "old.asar": packAsar({ "package.json": "{", "channels.json": "[" }), "new.asar": pack("1", ["a"]) });
  const at = (name: string): string => path.join(root, name);
  const { data: saved } = (await snapshot!.run({ target: at("old.asar") }, context)) as { data: any };
  assert.equal(saved.app.version, null);
  await writeFile(at("old.json"), JSON.stringify({ ...saved, tool: "0.0.1" }));
  const { data, limitations } = await compare(at("old.json"), at("new.asar"));
  assert.match(limitations[0]!, /versions 0\.0\.1 and /);
  assert.match(limitations[1]!, /demo\.channels is missing on one side/);
  assert.match(limitations.slice(2, 4).join("\n"), /before: The name and version are unknown[^]*before: demo\.channels did not run/);
  assert.deepEqual(data.limitations, limitations);
  assert.deepEqual(data.changes, {});
});

test("the files around the archive of an installed application are compared", async (t) => {
  const root = await tempDir(t);
  const app = (exe: string) => ({ "resources/app.asar": pack("1", []), "resources/extra.json": "{}", "demo.exe": exe });
  await writeTree(root, { ...Object.fromEntries(Object.entries(app("one")).map(([name, body]) => [`old/${name}`, body])), ...Object.fromEntries(Object.entries(app("two")).map(([name, body]) => [`new/${name}`, body])), "new/lib.dll": "x" });
  const at = (name: string): string => path.join(root, name);
  const { data } = await compare(at("old"), at("new"));
  assert.deepEqual([paths(data.installation.added), paths(data.installation.removed), paths(data.installation.changed)], [["lib.dll"], [], ["demo.exe"]]);
  assert.deepEqual(data.files, { added: [], removed: [], changed: [] });
  const mixed = await compare(at("old/resources/app.asar"), at("new"));
  assert.equal(mixed.data.installation, null);
  assert.ok(mixed.limitations.some((line) => line.startsWith("Only one side has the files around the archive")));
});

test("the name of an archive is not a change", async (t) => {
  const root = await tempDir(t);
  await writeTree(root, { "c.asar": pack("1", []), "d.asar": pack("1", []) });
  const { data, limitations } = (await operations.find((operation) => operation.name === "app.diff")!.run({ before: path.join(root, "c.asar"), after: path.join(root, "d.asar") }, context)) as { data: any; limitations: string[] };
  assert.ok(Object.values(data.changes).every((list) => (list as unknown[]).length === 0));
  assert.ok(limitations.includes("both: electron.runtime did not run: it needs an installed application, not an archive."));
});

test("files whose names are hidden are still told apart", async (t) => {
  const root = await tempDir(t);
  const names = ["a", "b", "c"].map((letter) => `img/token=${`${letter}1B2`.repeat(9)}.js`);
  const files = (bodies: string[]) => Object.fromEntries(bodies.map((body, index) => [names[index]!, body]));
  await writeTree(root, { "old.asar": pack("1", [], files(["1", "22", "333"])), "new.asar": pack("1", [], files(["1", "4444"])) });
  const at = (name: string): string => path.join(root, name);
  await runOperation(snapshot!, { target: at("old.asar") }, context, { view: {}, outputFile: at("old.json") });
  const saved = await readFile(at("old.json"), "utf8");
  assert.ok(names.every((name) => !saved.includes(name)));
  for (const before of ["old.asar", "old.json"]) {
    const { files: found } = (await compare(at(before), at("new.asar"))).data;
    assert.deepEqual([found.added.length, found.removed.map((file: any) => file.size), found.changed.map((file: any) => [file.before, file.after])], [0, [3], [[2, 4]]]);
  }
  for (const huge of [`[${"1,".repeat(3_000_001)}1]`, `${"[".repeat(3_000_001)}${"]".repeat(3_000_001)}`]) {
    await writeFile(at("huge.json"), huge);
    await assert.rejects(compare(at("huge.json"), at("new.asar")), { code: "too_large" });
  }
});
