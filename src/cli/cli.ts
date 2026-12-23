import { parseArgs } from "node:util";
import { z } from "zod";
import type { Operation } from "../core/operation.ts";
import { UNRESTRICTED } from "../core/policy.ts";
import { describeError, runOperation } from "../core/run.ts";
import { VERSION } from "../core/version.ts";
import { MCP_HELP, startMcp } from "../mcp/start.ts";
import { operations } from "../registry.ts";

export interface Io {
  out(text: string): void;
  err(text: string): void;
}

interface Property {
  type?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  items?: { type?: string };
}

const VIEW_HELP = `Result options (every command):
  --pointer <p>     Pick part of the result by JSON pointer, for example /entries
  --contains <t>    Keep only list rows whose JSON contains this text
  --offset <n>      Skip rows
  --limit <n>       Return at most this many rows
  --out <file>      Save the complete result as JSON and print an outline
  --compact         Print JSON on one line
`;

function describe(operation: Operation): { properties: Record<string, Property>; required: Set<string> } {
  const schema = z.toJSONSchema(operation.input, { io: "input" }) as { properties?: Record<string, Property>; required?: string[] };
  return { properties: schema.properties ?? {}, required: new Set(schema.required ?? []) };
}

const flagName = (key: string): string => key.replaceAll("_", "-");

function operationHelp(operation: Operation): string {
  const { properties, required } = describe(operation);
  const positional = operation.positional.map((key) => (required.has(key) ? `<${flagName(key)}>` : `[${flagName(key)}]`)).join(" ");
  const rows = Object.entries(properties).map(([key, property]) => {
    const isPositional = operation.positional.includes(key);
    const kind = property.enum ? property.enum.join("|") : property.type === "array" ? "value, repeatable" : (property.type ?? "value");
    const name = isPositional ? `<${flagName(key)}>` : `--${flagName(key)}${property.type === "boolean" ? "" : ` <${kind}>`}`;
    return `  ${name}\n      ${property.description ?? ""}${property.default === undefined ? "" : ` (default ${JSON.stringify(property.default)})`}`;
  });
  return `rev ${operation.name.replaceAll(".", " ")} ${positional}\n\n${operation.description}\n\n${rows.join("\n")}\n\n${VIEW_HELP}`;
}

function help(): string {
  const width = Math.max(...operations.map((operation) => operation.name.length)) + 2;
  const rows = operations.map((operation) => `  rev ${operation.name.replaceAll(".", " ").padEnd(width)}${operation.title}`);
  return `rev ${VERSION}: software analysis for people and agents. Reads files, never runs them.\n\n${rows.join("\n")}\n  rev ${"mcp".padEnd(width)}Serve the same operations over MCP (stdio)\n\nrev <command> --help shows the options of one command.\n\n${VIEW_HELP}`;
}

function convert(key: string, raw: string, type: string | undefined): unknown {
  if (type !== "number" && type !== "integer") return raw;
  const value = Number(raw);
  if (raw.trim() === "" || Number.isNaN(value)) throw new Error(`--${flagName(key)} must be a number`);
  return value;
}

export async function runCli(argv: readonly string[], io: Io): Promise<number> {
  const [first] = argv;
  if (first === undefined || first === "--help" || first === "-h" || first === "help") {
    io.out(help());
    return 0;
  }
  if (first === "--version" || first === "-v") {
    io.out(`${VERSION}\n`);
    return 0;
  }
  if (first === "mcp") {
    if (argv.includes("--help") || argv.includes("-h")) io.out(MCP_HELP);
    else await startMcp(argv.slice(1));
    return 0;
  }
  const operation = operations.find(({ name }) => name === first || name === `${first}.${argv[1]}`);
  if (!operation) {
    io.err(`Unknown command: ${argv.slice(0, 2).join(" ")}\nRun rev --help for the list.\n`);
    return 2;
  }
  const rest = argv.slice(operation.name === first ? 1 : 2);
  const { properties } = describe(operation);
  const input: Record<string, unknown> = {};
  let parsed: ReturnType<typeof parseArgs>;
  let view: { pointer?: string; contains?: string; offset?: number; limit?: number };
  try {
    parsed = parseArgs({
      args: [...rest],
      allowPositionals: true,
      options: {
        ...Object.fromEntries(Object.entries(properties).map(([key, property]) => [flagName(key), { type: property.type === "boolean" ? ("boolean" as const) : ("string" as const), multiple: property.type === "array" }])),
        pointer: { type: "string" },
        contains: { type: "string" },
        offset: { type: "string" },
        limit: { type: "string" },
        out: { type: "string" },
        compact: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (parsed.values.help) {
      io.out(operationHelp(operation));
      return 0;
    }
    if (parsed.positionals.length > operation.positional.length) throw new Error(`Unexpected argument: ${parsed.positionals[operation.positional.length]}`);
    parsed.positionals.forEach((value, index) => {
      const key = operation.positional[index] as string;
      input[key] = convert(key, value, properties[key]?.type);
    });
    for (const [key, property] of Object.entries(properties)) {
      const value = parsed.values[flagName(key)];
      if (value === undefined) continue;
      input[key] = Array.isArray(value) ? value.map((item) => convert(key, String(item), property.items?.type)) : typeof value === "string" ? convert(key, value, property.type) : value;
    }
    const { pointer, contains, offset, limit } = parsed.values as Record<string, string | undefined>;
    view = {
      ...(pointer === undefined ? {} : { pointer }),
      ...(contains === undefined ? {} : { contains }),
      ...(offset === undefined ? {} : { offset: convert("offset", offset, "integer") as number }),
      ...(limit === undefined ? {} : { limit: convert("limit", limit, "integer") as number }),
    };
  } catch (error) {
    io.err(`${describeError(error).message}\nRun rev ${operation.name.replaceAll(".", " ")} --help for usage.\n`);
    return 2;
  }
  try {
    const envelope = await runOperation(operation, input, { policy: UNRESTRICTED }, { view, outputFile: parsed.values.out as string | undefined });
    io.out(`${JSON.stringify(envelope, null, parsed.values.compact ? 0 : 2)}\n`);
    return 0;
  } catch (error) {
    const { code, message } = describeError(error);
    io.err(`${JSON.stringify({ operation: operation.name, error: { code, message } })}\n`);
    return code === "invalid_input" ? 2 : 1;
  }
}
