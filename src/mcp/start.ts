import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.ts";

export const MCP_HELP = `rev mcp: serve the analysis tools over the Model Context Protocol (stdio)

  --root <dir>         Directory tools may read; repeatable. Default: the current directory
  --write-root <dir>   Directory tools may write to; repeatable. Default: none, so writing tools are not offered
  --max-response-bytes <n>   Larger results become an outline (default 100000)
`;

export async function startMcp(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      root: { type: "string", multiple: true },
      "write-root": { type: "string", multiple: true },
      "max-response-bytes": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    process.stdout.write(MCP_HELP);
    return;
  }
  const max = values["max-response-bytes"] === undefined ? undefined : Number(values["max-response-bytes"]);
  if (max !== undefined && !(Number.isInteger(max) && max >= 1000)) throw new Error("--max-response-bytes must be a whole number of at least 1000");
  const writeRoots = values["write-root"] ?? [];
  const server = createServer({
    // What a tool wrote, it may read back.
    policy: { readRoots: [...(values.root ?? [process.cwd()]), ...writeRoots], writeRoots },
    ...(max === undefined ? {} : { maxResponseBytes: max }),
  });
  await server.connect(new StdioServerTransport());
}
