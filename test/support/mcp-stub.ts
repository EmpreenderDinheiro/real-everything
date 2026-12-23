/** A tiny MCP server over stdio that misbehaves on request. It has no dependencies, so it can be started from anywhere. */
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [mode = "normal", record] = process.argv.slice(2);
const send = (id: unknown, result: unknown): void => void process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
const note = (text: string): void => {
  if (record) appendFileSync(record, `${text}\n`);
};

// "silent" never answers and ignores the end of its input, like a server that hangs.
if (mode === "silent") {
  if (record) writeFileSync(record, String(process.pid));
  setInterval(() => {}, 1000);
} else {
  createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (method === "initialize") send(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stub", version: "0" } });
    else if (method === "tools/list" && mode !== "silent-list") {
      const page = Number(params?.cursor ?? 0);
      const more = mode === "endless" || page < 2;
      send(id, { tools: [{ name: `tool${page}`, inputSchema: { type: "object" } }], ...(more ? { nextCursor: String(page + 1) } : {}) });
    } else if (method === "tools/call") {
      const content = (parts: unknown[], extra: object = {}): void => send(id, { content: parts, ...extra });
      const text = (value: string): { type: string; text: string } => ({ type: "text", text: value });
      if (params.name === "structured") content([], { structuredContent: { functions: ["main"] } });
      else if (params.name === "both") content([text('{ "functions": ["main"] }')], { structuredContent: { functions: ["main"] } });
      else if (params.name === "both-different") content([text("1 function found")], { structuredContent: { functions: ["main"] } });
      else if (params.name === "resource") content([{ type: "resource", resource: { uri: "stub:1", text: "from a resource" } }]);
      else if (params.name === "image") content([{ type: "image", data: "AA==", mimeType: "image/png" }]);
      else if (params.name === "fail") content([text(`${"x".repeat(480)} ghp_${"a1B2".repeat(9)}`)], { isError: true });
      else if (params.name === "crash") process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -1, message: `no luck with ghp_${"a1B2".repeat(9)}` } })}\n`);
      else if (params.name === "cwd") content([text(process.cwd())]);
      else if (params.name === "slow") {
        note("start");
        setTimeout(() => {
          note("end");
          content([text("done")]);
        }, 500);
      }
    }
  });
}
