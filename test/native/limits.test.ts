import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { UNRESTRICTED } from "../../src/core/policy.ts";
import { describeError } from "../../src/core/run.ts";
import { createServer } from "../../src/mcp/server.ts";
import { loadBackends } from "../../src/native/backend.ts";
import { nativeBackends, nativeQuery } from "../../src/native/operations.ts";
import { tempDir, writeTree } from "../support/fixtures.ts";

const stub = fileURLToPath(new URL("../support/mcp-stub.ts", import.meta.url));
const token = `ghp_${"a1B2".repeat(9)}`;

interface Settings {
  command?: string;
  args?: string[];
  timeoutMs?: number;
  tool?: string;
  arguments?: Record<string, string>;
}

const entry = ({ command = process.execPath, args = [stub], timeoutMs = 20_000, tool = "cwd", arguments: given = { path: "{file}" } }: Settings = {}) => ({
  id: "stub",
  kind: "mcp-stdio",
  command,
  args,
  timeoutMs,
  capabilities: { functions: { tool, arguments: given } },
});

async function configure(t: Parameters<typeof tempDir>[0], ...backends: object[]) {
  const root = await writeTree(await tempDir(t), { "tools/backends.json": JSON.stringify({ backends }), "analysed/app.bin": "x" });
  const file = path.join(root, "tools", "backends.json");
  return { root, file, target: path.join(root, "analysed", "app.bin") };
}

async function ask(t: Parameters<typeof tempDir>[0], settings: Settings, input: object = {}) {
  const { root, file, target } = await configure(t, entry(settings));
  const context = { policy: UNRESTRICTED, backends: await loadBackends(file) };
  const result = await nativeQuery.run({ target, capability: "functions", ...input }, context);
  return { root, text: (result.data as { text: string }).text, limitations: result.limitations };
}

test("programs are named by absolute path and start beside their configuration", async (t) => {
  const relative = await configure(t, entry({ command: "node" }));
  await assert.rejects(loadBackends(relative.file), { code: "bad_config", message: /absolute path/ });
  const good = await configure(t, entry());
  await assert.rejects(loadBackends(path.join("tools", path.basename(good.file))), { code: "bad_config", message: /absolute path/ });
  const { root, text } = await ask(t, {});
  assert.equal(await realpath(text), path.join(root, "tools"));
});

test("a configuration must pass the file, and ids differ", async (t) => {
  const none = await configure(t, entry({ arguments: {} }));
  await assert.rejects(loadBackends(none.file), { code: "bad_config", message: /\{file\}/ });
  const twice = await configure(t, entry(), entry());
  await assert.rejects(loadBackends(twice.file), { code: "bad_config", message: /different/ });
});

test("a value the back end would not receive is refused", async (t) => {
  await assert.rejects(ask(t, {}, { name: "main" }), { code: "unsupported", message: /name/ });
  await assert.rejects(ask(t, { arguments: { path: "{file}", at: "{address}:{name}" } }, { address: "0x10" }), { code: "unsupported", message: /address/ });
  await assert.rejects(ask(t, { arguments: { path: "{file}@{name}" } }), { code: "unsupported", message: /file/ });
});

test("replies without plain text are shown or noted", async (t) => {
  const [structured, resource, image] = await Promise.all([ask(t, { tool: "structured" }), ask(t, { tool: "resource" }), ask(t, { tool: "image" })]);
  assert.equal(structured.text, '{"functions":["main"]}');
  assert.equal(resource.text, "from a resource");
  assert.equal(image.text, "");
  assert.match(image.limitations.join("\n"), /cannot be shown here: image/);
  assert.match(image.limitations.join("\n"), /no text/);
  const [same, different] = await Promise.all([ask(t, { tool: "both" }), ask(t, { tool: "both-different" })]);
  assert.deepEqual(same.limitations, structured.limitations);
  assert.match(different.limitations.join("\n"), /structured data that is not the same/);
});

test("errors from a back end are redacted", async (t) => {
  const check = async (tool: string): Promise<void> => {
    const error = await ask(t, { tool }).then(() => assert.fail("answered"), (reason: unknown) => describeError(reason));
    assert.equal(error.code, "backend_failed");
    assert.ok(!error.message.includes("ghp_"), error.message);
  };
  await Promise.all([check("fail"), check("crash")]);
  assert.doesNotMatch(describeError(new Error(`bad ${token}`)).message, /ghp_/);
});

test("every page of tools is read, up to a limit", async (t) => {
  const probe = async (mode: string, timeoutMs = 20_000) => {
    const { file } = await configure(t, entry({ args: [stub, mode], timeoutMs }));
    return nativeBackends.run({ probe: true }, { policy: UNRESTRICTED, backends: await loadBackends(file) });
  };
  const all = await probe("normal");
  assert.deepEqual((all.data as { backends: { tools: string[] }[] }).backends[0]?.tools, ["tool0", "tool1", "tool2"]);
  assert.deepEqual(all.limitations, []);
  assert.match((await probe("endless")).limitations.join(), /more tools/);
  const start = Date.now();
  const silent = await probe("silent-list", 5000);
  assert.equal((silent.data as { backends: { ready: boolean }[] }).backends[0]?.ready, false);
  assert.ok(Date.now() - start < 30_000);
});

function alive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

test("a time-out stops what a wrapper started", async (t) => {
  const root = await tempDir(t);
  const record = path.join(root, "pid");
  const windows = process.platform === "win32";
  const wrapper = path.join(root, windows ? "server.cmd" : "server.sh");
  const line = `"${process.execPath}" "${stub}" silent "${record}"`;
  // The trailing command keeps the shell from replacing itself with the server.
  await writeFile(wrapper, windows ? `@echo off\r\n${line}\r\n` : `#!/bin/sh\n${line}\n:\n`, { mode: 0o755 });
  const { file, target } = await configure(t, entry({ command: wrapper, args: [], timeoutMs: 5000 }));
  let pid: number | undefined;
  t.after(() => {
    if (pid !== undefined && alive(pid)) process.kill(pid);
  });
  await assert.rejects(nativeQuery.run({ target, capability: "functions" }, { policy: UNRESTRICTED, backends: await loadBackends(file) }), { code: "backend_failed" });
  pid = Number(await readFile(record, "utf8"));
  for (let waited = 0; alive(pid) && waited < 3000; waited += 100) await delay(100);
  assert.ok(!alive(pid), "the server is still running");
});

test("a wrapper that ends before its server gives an error and does not block later questions", { timeout: 60_000 }, async (t) => {
  const root = await tempDir(t);
  const windows = process.platform === "win32";
  const wrapper = path.join(root, windows ? "server.cmd" : "server.sh");
  const records = ["a", "b", "c"].map((name) => path.join(root, name));
  const command = `"${process.execPath}" "${stub}" silent`;
  await writeFile(wrapper, windows ? `@start "" /b ${command} "%~1"\r\n` : `#!/bin/sh\n${command} "$1" &\n`, { mode: 0o755 });
  const broken = records.map((record, index) => ({ ...entry({ command: wrapper, args: [record], timeoutMs: 3000 }), id: `broken-${index}` }));
  const { file, target } = await configure(t, ...broken, entry());
  const context = { policy: UNRESTRICTED, backends: await loadBackends(file) };
  const put = (backend: string) => nativeQuery.run({ target, capability: "functions", backend }, context);
  // On its own, nothing else keeps the process alive until the time is up.
  const cli = fileURLToPath(new URL("../../src/cli/main.ts", import.meta.url));
  const alone = new Promise<{ code: number | null; text: string }>((resolve) => {
    const child = spawn(process.execPath, [cli, "native", "query", target, "functions", "--backend", "broken-2"], { env: { ...process.env, REV_BACKENDS: file } });
    let text = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => (text += chunk.toString()));
    // Not "close": the server that is left over may hold these streams too.
    child.on("exit", (code) => setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code, text });
    }, 200));
    t.after(() => child.kill());
  });
  try {
    const both = await Promise.allSettled([put("broken-0"), put("broken-1")]);
    assert.deepEqual(both.map((item) => (item.status === "rejected" ? item.reason.code : item.status)), ["backend_failed", "backend_failed"]);
    await put("stub");
    const { code, text } = await alone;
    assert.notEqual(code, 0);
    assert.match(text, /broken-2 failed/);
  } finally {
    for (const record of records) {
      const pid = Number(await readFile(record, "utf8").catch(() => ""));
      for (let tries = 0; pid > 0 && tries < 50 && alive(pid); tries += 1) {
        process.kill(pid);
        await delay(100);
      }
    }
  }
});

test("only two queries run at once", async (t) => {
  const log = path.join(await tempDir(t), "log");
  const { file, target } = await configure(t, entry({ tool: "slow", args: [stub, "normal", log] }));
  const context = { policy: UNRESTRICTED, backends: await loadBackends(file) };
  await Promise.all(Array.from({ length: 5 }, () => nativeQuery.run({ target, capability: "functions" }, context)));
  let running = 0;
  let most = 0;
  for (const event of (await readFile(log, "utf8")).trim().split("\n")) {
    running += event === "start" ? 1 : -1;
    most = Math.max(most, running);
  }
  assert.ok(most <= 2, `${most} ran at once`);
});

test("MCP says which tools start a program", async (t) => {
  const client = new Client({ name: "test", version: "0" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([createServer({ policy: { readRoots: [await tempDir(t)], writeRoots: [] } }).connect(far), client.connect(near)]);
  const { tools } = await client.listTools();
  const query = tools.find((tool) => tool.name === "native_query");
  assert.deepEqual([query?.annotations?.readOnlyHint, query?.annotations?.openWorldHint], [false, true]);
  assert.match(query?.description ?? "", /^Starts the external/);
  assert.equal(tools.find((tool) => tool.name === "asar_list")?.annotations?.readOnlyHint, true);
});
