import { readFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { RevError, errorMessage } from "../core/types.ts";
import { VERSION } from "../core/version.ts";

/**
 * Decompilers stay outside this project. A back end answers a few plain questions about one binary, and anything that
 * can do so (Ghidra, IDA, REA or a script behind an MCP server) can be plugged in.
 */
export const CAPABILITIES = ["functions", "decompile", "disassemble", "references", "strings"] as const;
export type Capability = (typeof CAPABILITIES)[number];

export interface NativeQuery {
  /** Absolute path, already checked against the read policy. */
  file: string;
  address?: string | undefined;
  name?: string | undefined;
}

export interface NativeBackend {
  readonly id: string;
  readonly capabilities: readonly Capability[];
  /** Starts the back end and returns what it offers, to check the configuration. */
  probe(): Promise<{ tools: string[] }>;
  query(capability: Capability, query: NativeQuery): Promise<string>;
}

const argument = z.union([z.string(), z.number(), z.boolean()]);
const toolCall = z.strictObject({ tool: z.string().min(1), arguments: z.record(z.string(), argument).default({}) });

const configSchema = z.strictObject({
  backends: z.array(
    z.strictObject({
      id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
      kind: z.literal("mcp-stdio"),
      command: z.string().min(1),
      args: z.array(z.string()).default([]),
      env: z.record(z.string(), z.string()).optional(),
      timeoutMs: z.int().min(1000).max(3_600_000).default(120_000),
      capabilities: z.partialRecord(z.enum(CAPABILITIES), toolCall),
    }),
  ),
});
export type McpBackendConfig = z.output<typeof configSchema>["backends"][number];

const MAX_ANSWER = 4 * 1024 * 1024;

/** `{file}`, `{address}` and `{name}` are replaced whole or inside a longer text; an argument whose value is missing is left out. */
function fill(template: z.output<typeof toolCall>["arguments"], query: NativeQuery): Record<string, unknown> {
  const values = new Map<string, string | undefined>([["file", query.file], ["address", query.address], ["name", query.name]]);
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(template)) {
    if (typeof value !== "string") {
      result[key] = value;
      continue;
    }
    let missing = false;
    const text = value.replace(/\{(file|address|name)\}/g, (_, name: string) => {
      const found = values.get(name);
      if (found === undefined) missing = true;
      return found ?? "";
    });
    if (!missing) result[key] = text;
  }
  return result;
}

export function mcpBackend(config: McpBackendConfig): NativeBackend {
  const connected = async <T>(use: (client: Client) => Promise<T>): Promise<T> => {
    const client = new Client({ name: "real-everything", version: VERSION });
    try {
      await client.connect(new StdioClientTransport({ command: config.command, args: config.args, stderr: "ignore", ...(config.env ? { env: config.env } : {}) }), { timeout: config.timeoutMs });
      return await use(client);
    } catch (error) {
      if (error instanceof RevError) throw error;
      throw new RevError("backend_failed", `Back end ${config.id} failed: ${errorMessage(error)}`);
    } finally {
      await client.close().catch(() => {});
    }
  };
  return {
    id: config.id,
    capabilities: Object.keys(config.capabilities) as Capability[],
    probe: () => connected(async (client) => ({ tools: (await client.listTools()).tools.map((tool) => tool.name) })),
    query: async (capability, query) => {
      const call = config.capabilities[capability];
      if (!call) throw new RevError("unsupported", `Back end ${config.id} is not configured for ${capability}.`);
      return connected(async (client) => {
        const result = await client.callTool({ name: call.tool, arguments: fill(call.arguments, query) }, undefined, { timeout: config.timeoutMs });
        const text = (Array.isArray(result.content) ? result.content : []).flatMap((part: { type: string; text?: unknown }) => (part.type === "text" && typeof part.text === "string" ? [part.text] : [])).join("\n");
        if (result.isError) throw new RevError("backend_failed", `Back end ${config.id} reported an error: ${text.slice(0, 500)}`);
        if (text.length > MAX_ANSWER) throw new RevError("too_large", `Back end ${config.id} answered with more than ${MAX_ANSWER} characters.`);
        return text;
      });
    },
  };
}

/**
 * The configuration names programs to start, so it comes only from the person who starts this tool, through the
 * environment. It is never an operation input: an analysed folder must not be able to supply one.
 */
export async function loadBackends(file: string | undefined): Promise<NativeBackend[]> {
  if (!file) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    throw new RevError("bad_config", `Cannot read back ends from ${file}: ${errorMessage(error)}`);
  }
  const result = configSchema.safeParse(parsed);
  if (!result.success) throw new RevError("bad_config", `${file}: ${z.prettifyError(result.error)}`);
  return result.data.backends.map(mcpBackend);
}
