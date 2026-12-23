import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { z } from "zod";
import { snapshotOperations, stableName } from "../../src/app/snapshot.ts";
import { defineOperation } from "../../src/core/operation.ts";
import { UNRESTRICTED } from "../../src/core/policy.ts";
import { withSource } from "../../src/core/source.ts";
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

test("chunk names match across builds", () => {
  assert.equal(stableName("assets/index-CSiOhEvA.css"), "assets/index.css");
  assert.equal(stableName("assets/index-a1b2c3d4.js"), "assets/index.js");
  assert.equal(stableName("assets/audio-recorder.js"), "assets/audio-recorder.js");
  assert.equal(stableName("main/index.js"), "main/index.js");
});

test("compares apps and saved snapshots alike", async (t) => {
  const root = await tempDir(t);
  const pack = (version: string, list: string[], extra: Record<string, string>): Buffer => packAsar({ "package.json": JSON.stringify({ name: "demo", version }), "channels.json": JSON.stringify(list), ...extra });
  await writeTree(root, {
    "old.asar": pack("1.0.0", ["open", "gone"], { "a/x-AAAAAAA1.js": "1", "a/same-BBBBBBB1.js": "s", "old.txt": "" }),
    "new.asar": pack("1.1.0", ["fresh", "open"], { "a/x-AAAAAAA2.js": "22", "a/same-BBBBBBB2.js": "s", "new.txt": "" }),
  });
  const at = (name: string): string => path.join(root, name);
  const saved = await snapshot!.run({ target: at("old.asar") }, context);
  assert.deepEqual(saved.limitations, ["demo.channels: partial", "demo.fails did not run: no"]);
  await writeFile(at("old.json"), JSON.stringify({ operation: "app.snapshot", limitations: [], data: saved.data }));
  for (const before of ["old.asar", "old.json"]) {
    const { data } = (await diff!.run({ before: at(before), after: at("new.asar") }, context)) as { data: any };
    assert.deepEqual([data.before.version, data.after.version], ["1.0.0", "1.1.0"]);
    assert.deepEqual(data.files.added.map((file: any) => file.path), ["new.txt"]);
    assert.deepEqual(data.files.removed.map((file: any) => file.path), ["old.txt"]);
    assert.deepEqual(data.files.changed.map((file: any) => file.path), ["package.json", "channels.json", "a/x.js"]);
    assert.deepEqual(data.changes["demo.channels"].map((change: any) => change.path), ["/channels/gone", "/channels/fresh"]);
  }
  await writeFile(at("other.json"), "{}");
  await assert.rejects(diff!.run({ before: at("other.json"), after: at("new.asar") }, context), { code: "bad_snapshot" });
});
