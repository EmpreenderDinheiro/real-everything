import { readFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { z } from "zod";
import { redact } from "../core/redact.ts";
import { RevError, errorMessage } from "../core/types.ts";
import { VERSION } from "../core/version.ts";
import { programTransport } from "./transport.ts";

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
  /** Starts the back end and returns what it offers, to check the configuration. `complete` is false when cut short. */
  probe(): Promise<{ tools: string[]; complete: boolean }>;
  query(capability: Capability, query: NativeQuery): Promise<Answer>;
}

export interface Answer {
  text: string;
  /** What the back end sent that is not in the text. */
  limitations: string[];
}

const argument = z.union([z.string(), z.number(), z.boolean()]);
const toolCall = z.strictObject({ tool: z.string().min(1), arguments: z.record(z.string(), argument).default({}) });

/** A bare or relative name is looked up from the current directory, which may be the folder under analysis. */
const absolutePath = (command: string): boolean => path.isAbsolute(command) && (process.platform !== "win32" || /^(?:[a-z]:|[\\/]{2})/i.test(command));

const backendSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  kind: z.literal("mcp-stdio"),
  command: z.string().refine(absolutePath, "must be an absolute path"),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.int().min(1000).max(3_600_000).default(120_000),
  capabilities: z.partialRecord(
    z.enum(CAPABILITIES),
    toolCall.refine((call) => Object.values(call.arguments).some((value) => typeof value === "string" && value.includes("{file}")), "no argument holds {file}, so the back end would not know which file is meant"),
  ),
});
const configSchema = z.strictObject({
  backends: z.array(backendSchema).refine((list) => new Set(list.map((item) => item.id)).size === list.length, "back end ids must be different"),
});
export type McpBackendConfig = z.output<typeof backendSchema>;

const MAX_ANSWER = 4 * 1024 * 1024;
const MAX_TOOL_PAGES = 20;
const MAX_RUNNING = 2;
const MAX_STOP_MS = 15_000;

let running = 0;
const waiting: (() => void)[] = [];

/** Decompilers are heavy, so only a few run at once; the others wait their turn. */
async function inTurn<T>(run: () => Promise<T>): Promise<T> {
  if (running < MAX_RUNNING) running += 1;
  else await new Promise<void>((start) => waiting.push(start));
  try {
    return await run();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }
}

/**
 * The protocol client has time-outs of its own, but waits without one for a program that ended while it was being
 * written to. The timer also keeps this process alive until there is an answer.
 */
async function within<T>(limit: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${limit} ms`)), limit);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `{file}`, `{address}` and `{name}` are replaced whole or inside a longer text; an argument whose value is missing is
 * left out. A value that no argument takes is refused, because the answer would be about something else.
 */
function fill(template: z.output<typeof toolCall>["arguments"], query: NativeQuery): Record<string, unknown> {
  const values = new Map<string, string | undefined>([["file", query.file], ["address", query.address], ["name", query.name]]);
  const result: Record<string, unknown> = {};
  const used = new Set<string>();
  for (const [key, value] of Object.entries(template)) {
    if (typeof value !== "string") {
      result[key] = value;
      continue;
    }
    const names: string[] = [];
    let missing = false;
    const text = value.replace(/\{(file|address|name)\}/g, (_, name: string) => {
      const found = values.get(name);
      names.push(name);
      if (found === undefined) missing = true;
      return found ?? "";
    });
    if (missing) continue;
    result[key] = text;
    for (const name of names) used.add(name);
  }
  const ignored = [...values].filter(([name, value]) => value !== undefined && !used.has(name)).map(([name]) => name);
  if (ignored.length > 0) throw new RevError("unsupported", `The back end's arguments for this question do not take: ${ignored.join(", ")}. Leave it out, or give what belongs with it.`);
  return result;
}

interface Part {
  type: string;
  text?: unknown;
  resource?: { text?: unknown };
}

function sameData(texts: readonly string[], structured: unknown): boolean {
  try {
    return isDeepStrictEqual(JSON.parse(texts.join("\n")), structured);
  } catch {
    return false;
  }
}

function read(content: unknown, structured: unknown): Answer {
  const texts: string[] = [];
  const hidden = new Set<string>();
  for (const part of (Array.isArray(content) ? content : []) as Part[]) {
    const text = part.type === "text" ? part.text : part.type === "resource" ? part.resource?.text : undefined;
    if (typeof text === "string") texts.push(text);
    else hidden.add(part.type);
  }
  const limitations = hidden.size > 0 ? [`The back end also sent content that cannot be shown here: ${[...hidden].join(", ")}.`] : [];
  // Servers that send both are meant to put the same data in the text, but not all do.
  if (structured !== undefined) {
    if (texts.length === 0) texts.push(JSON.stringify(structured));
    else if (!sameData(texts, structured)) limitations.push("The back end also sent structured data that is not the same as its text; only the text is shown.");
  }
  if (texts.length === 0) limitations.push("The back end sent no text.");
  return { text: texts.join("\n"), limitations };
}

/** `cwd` is where the program starts: the folder of the configuration file, never the folder being analysed. */
export function mcpBackend(config: McpBackendConfig, cwd: string): NativeBackend {
  const connected = <T>(use: (client: Client) => Promise<T>): Promise<T> =>
    inTurn(async () => {
      const client = new Client({ name: "real-everything", version: VERSION });
      const transport = programTransport({ command: config.command, args: config.args, cwd, env: config.env });
      const ask = async (): Promise<T> => {
        await client.connect(transport, { timeout: config.timeoutMs });
        return use(client);
      };
      try {
        return await within(config.timeoutMs, ask());
      } catch (error) {
        if (error instanceof RevError) throw error;
        throw new RevError("backend_failed", `Back end ${config.id} failed: ${errorMessage(error)}`);
      } finally {
        await within(MAX_STOP_MS, client.close()).catch(() => {});
        // The client forgets a transport whose program ended, but that program may have left others running.
        await within(MAX_STOP_MS, transport.close()).catch(() => {});
      }
    });
  return {
    id: config.id,
    capabilities: Object.keys(config.capabilities) as Capability[],
    probe: () =>
      connected(async (client) => {
        const tools: string[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
          const result = await client.listTools(cursor === undefined ? {} : { cursor }, { timeout: config.timeoutMs });
          for (const tool of result.tools) tools.push(tool.name);
          cursor = result.nextCursor;
          if (cursor === undefined) break;
        }
        return { tools, complete: cursor === undefined };
      }),
    query: async (capability, query) => {
      const call = config.capabilities[capability];
      if (!call) throw new RevError("unsupported", `Back end ${config.id} is not configured for ${capability}.`);
      // Checked before the program starts, so a refused question costs nothing.
      const args = fill(call.arguments, query);
      return connected(async (client) => {
        const result = await client.callTool({ name: call.tool, arguments: args }, undefined, { timeout: config.timeoutMs });
        const answer = read(result.content, result.structuredContent);
        // Redacted before cutting, or half a key would pass as ordinary text.
        if (result.isError) throw new RevError("backend_failed", `Back end ${config.id} reported an error: ${redact(answer.text).slice(0, 500)}`);
        if (answer.text.length > MAX_ANSWER) throw new RevError("too_large", `Back end ${config.id} answered with more than ${MAX_ANSWER} characters.`);
        return answer;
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
  if (!absolutePath(file)) throw new RevError("bad_config", `The back end configuration must be given as an absolute path: ${file}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    throw new RevError("bad_config", `Cannot read back ends from ${file}: ${errorMessage(error)}`);
  }
  const result = configSchema.safeParse(parsed);
  if (!result.success) throw new RevError("bad_config", `${file}: ${z.prettifyError(result.error)}`);
  return result.data.backends.map((config) => mcpBackend(config, path.dirname(file)));
}
