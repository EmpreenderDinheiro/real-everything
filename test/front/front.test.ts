import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { runCli } from "../../src/cli/cli.ts";
import { createServer } from "../../src/mcp/server.ts";
import { operations } from "../../src/registry.ts";
import { asarContainer, packAsar, tempDir, writeTree } from "../support/fixtures.ts";

async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await runCli(argv, { out: (text) => (out += text), err: (text) => (err += text) });
  return { code, out, err };
}

async function connect(options: Parameters<typeof createServer>[0]): Promise<Client> {
  const client = new Client({ name: "test", version: "0" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([createServer(options).connect(far), client.connect(near)]);
  return client;
}

const body = (result: unknown): any => JSON.parse((result as { content: { text: string }[] }).content[0]?.text ?? "");

test("every operation is well formed and reachable", async () => {
  assert.equal(new Set(operations.map((operation) => operation.name)).size, operations.length);
  for (const operation of operations) {
    assert.match(operation.name, /^[a-z]+(?:\.[a-z]+)?$/);
    for (const key of operation.positional) assert.ok(key in operation.input.shape, `${operation.name}: ${key}`);
    for (const [key, schema] of Object.entries(operation.input.shape)) assert.ok((schema as { description?: string }).description, `${operation.name}.${key} has no description`);
    const { code, out } = await cli(...operation.name.split("."), "--help");
    assert.equal(code, 0);
    assert.ok(out.includes(operation.description));
  }
});

test("the CLI runs, pages, saves and reports errors", async (t) => {
  const root = await writeTree(await tempDir(t), { "app.asar": packAsar({ "a.js": "1", "b.js": "22" }) });
  const archive = path.join(root, "app.asar");
  const paged = await cli("asar", "list", archive, "--pointer", "/entries", "--limit", "1", "--compact");
  assert.equal(paged.code, 0);
  assert.equal(JSON.parse(paged.out).page.nextOffset, 1);
  const saved = await cli("asar.list", archive, "--out", path.join(root, "deep", "r.json"));
  assert.equal(JSON.parse(saved.out).value.entries, "list of 2");
  assert.equal(JSON.parse(await readFile(path.join(root, "deep", "r.json"), "utf8")).data.entries.length, 2);
  assert.equal((await cli("asar", "list", path.join(root, "nope"))).code, 1);
  assert.equal((await cli("asar", "list")).code, 2);
  assert.equal((await cli("asar", "list", archive, "--limit", "x")).code, 2);
  for (const bad of ["--limit=0", "--limit=-1", "--offset=-1", "--nope"]) assert.equal((await cli("asar", "list", archive, bad)).code, 2, bad);
  assert.equal((await cli("nope")).code, 2);
});

test("MCP serves the same results within its roots", async (t) => {
  const root = await writeTree(await tempDir(t), { "in/app.asar": packAsar({ "a.js": "1" }), "out/app.asar": packAsar({ "a.js": "1" }) });
  const client = await connect({ policy: { readRoots: [path.join(root, "in")], writeRoots: [] } });
  t.after(() => client.close());
  const names = (await client.listTools()).tools.map((tool) => tool.name);
  assert.ok(names.includes("asar_list"));
  assert.ok(!names.includes("asar_extract"), "writing tools need a write root");
  const listed = await client.callTool({ name: "asar_list", arguments: { target: path.join(root, "in", "app.asar"), view: { pointer: "/entries" } } });
  assert.equal(body(listed).value[0].path, "a.js");
  const refused = await client.callTool({ name: "asar_list", arguments: { target: path.join(root, "out", "app.asar") } });
  assert.equal(refused.isError, true);
  assert.equal(body(refused).error.code, "outside_roots");
  const unsaved = await client.callTool({ name: "asar_list", arguments: { target: path.join(root, "in", "app.asar"), output_file: path.join(root, "in", "r.json") } });
  assert.equal(body(unsaved).error.code, "outside_roots");
});

test("MCP replaces an oversized result with an outline", async (t) => {
  const files = Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`f${index}.js`, "1"]));
  const root = await writeTree(await tempDir(t), { "app.asar": packAsar(files) });
  const client = await connect({ policy: { readRoots: [root], writeRoots: [] }, maxResponseBytes: 5000 });
  t.after(() => client.close());
  const result = body(await client.callTool({ name: "asar_list", arguments: { target: path.join(root, "app.asar") } }));
  assert.equal(result.value.entries, "list of 200");
  assert.match(result.tooLarge, /view\.pointer/);
});

test("the stdio server answers a real client", async (t) => {
  const root = await writeTree(await tempDir(t), { "app.asar": packAsar({ "a.js": "1" }) });
  const main = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [main, "mcp", "--root", root, "--write-root", path.join(root, "w")] }));
  t.after(() => client.close());
  const result = await client.callTool({ name: "asar_extract", arguments: { target: path.join(root, "app.asar"), output: path.join(root, "w", "x") } });
  assert.equal(body(result).value.files, 1);
  assert.equal(await readFile(path.join(root, "w", "x", "a.js"), "utf8"), "1");
});

test("MCP rejects unknown arguments and keeps the result when limitations pile up", async (t) => {
  const header = { files: Object.fromEntries([...Array.from({ length: 2500 }, (_, index) => [`bad:${index}`, { size: 0, offset: "0" }]), ["ok.js", { size: 0, offset: "0" }]]) };
  const root = await writeTree(await tempDir(t), { "app.asar": asarContainer(header) });
  const client = await connect({ policy: { readRoots: [root], writeRoots: [] } });
  t.after(() => client.close());
  const target = path.join(root, "app.asar");
  const listed = body(await client.callTool({ name: "asar_list", arguments: { target, view: { pointer: "/entries" } } }));
  assert.equal(listed.value[0].path, "ok.js");
  // The archive reader itself stops at 1000 and adds how many more there were.
  assert.equal(listed.limitationCount, 1001);
  assert.equal((await client.callTool({ name: "asar_list", arguments: { target, maxBytes: 1 } })).isError, true);
});
