import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { UNRESTRICTED } from "../../src/core/policy.ts";
import { loadBackends } from "../../src/native/backend.ts";
import { nativeBackends, nativeQuery } from "../../src/native/operations.ts";
import { packAsar, tempDir, writeTree } from "../support/fixtures.ts";

const main = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));

/** This project's own MCP server stands in for a decompiler: the adapter only sees tools and text. */
async function setup(t: Parameters<typeof tempDir>[0]) {
  const root = await writeTree(await tempDir(t), { "app.asar": packAsar({ "a.js": "1" }) });
  const config = {
    backends: [
      {
        id: "stand-in",
        kind: "mcp-stdio",
        command: process.execPath,
        args: [main, "mcp", "--root", root],
        timeoutMs: 20_000,
        capabilities: { functions: { tool: "asar_list", arguments: { target: "{file}", glob: "{name}" } }, strings: { tool: "missing_tool", arguments: { target: "{file}" } } },
      },
      { id: "broken", kind: "mcp-stdio", command: path.join(root, "no-such-program"), capabilities: { decompile: { tool: "x", arguments: { path: "{file}" } } } },
    ],
  };
  await writeTree(root, { "backends.json": JSON.stringify(config) });
  return { root, target: path.join(root, "app.asar"), backends: await loadBackends(path.join(root, "backends.json")) };
}

test("a configured MCP server answers through the adapter", async (t) => {
  const { root, target, backends } = await setup(t);
  const context = { policy: { readRoots: [root], writeRoots: [] }, backends };
  const answer = (await nativeQuery.run({ target, capability: "functions" }, context)).data as { backend: string; text: string };
  assert.equal(answer.backend, "stand-in");
  assert.equal(JSON.parse(answer.text).value.entries[0].path, "a.js");
  const listed = (await nativeBackends.run({ probe: true }, context)).data as { backends: { id: string; ready: boolean; tools?: string[] }[] };
  assert.deepEqual(listed.backends.map((row) => [row.id, row.ready]), [["stand-in", true], ["broken", false]]);
  assert.ok(listed.backends[0]?.tools?.includes("asar_list"));
});

test("failures are reported, not hidden", async (t) => {
  const { root, target, backends } = await setup(t);
  const context = { policy: { readRoots: [root], writeRoots: [] }, backends };
  await assert.rejects(nativeQuery.run({ target, capability: "strings" }, context), { code: "backend_failed" });
  await assert.rejects(nativeQuery.run({ target, capability: "decompile" }, context), { code: "backend_failed" });
  await assert.rejects(nativeQuery.run({ target, capability: "references" }, context), { code: "no_backend" });
  await assert.rejects(nativeQuery.run({ target, capability: "functions", backend: "nope" }, context), { code: "no_backend" });
  await assert.rejects(nativeQuery.run({ target: main, capability: "functions" }, context), { code: "outside_roots" });
});

test("no configuration means no back ends, and a bad one is an error", async (t) => {
  const root = await writeTree(await tempDir(t), { "bad.json": '{"backends":[{"id":"x"}]}' });
  assert.deepEqual(await loadBackends(undefined), []);
  await assert.rejects(loadBackends(path.join(root, "bad.json")), { code: "bad_config" });
  assert.equal((await nativeBackends.run({}, { policy: UNRESTRICTED, backends: [] })).limitations.length, 1);
});
