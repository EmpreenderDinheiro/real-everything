import { z } from "zod";
import { type OperationContext, defineOperation } from "../core/operation.ts";
import { resolveReadable } from "../core/policy.ts";
import { RevError, errorMessage } from "../core/types.ts";
import { CAPABILITIES, type NativeBackend, loadBackends } from "./backend.ts";

const CONFIG_VARIABLE = "REV_BACKENDS";

const backendsOf = async (context: OperationContext): Promise<readonly NativeBackend[]> => context.backends ?? loadBackends(process.env[CONFIG_VARIABLE]);

export const nativeBackends = defineOperation({
  name: "native.backends",
  title: "List native decompiler back ends",
  description: `Lists the external decompilers configured through the ${CONFIG_VARIABLE} environment variable and what each can answer. Nothing is started unless \`probe\` is set.`,
  input: { probe: z.boolean().default(false).describe("Start each back end and list the tools it offers") },
  startsPrograms: true,
  run: async (input, context) => {
    const backends = await backendsOf(context);
    const rows = [];
    const limitations = backends.length === 0 ? [`No back end is configured. Set ${CONFIG_VARIABLE} to a configuration file; see docs/BACKENDS.md.`] : [];
    for (const backend of backends) {
      const status = input.probe
        ? await backend.probe().then(
            ({ tools, complete }) => {
              if (!complete) limitations.push(`Back end ${backend.id} lists more tools than were read.`);
              return { ready: true, tools };
            },
            (error: unknown) => ({ ready: false, problem: errorMessage(error) }),
          )
        : {};
      rows.push({ id: backend.id, capabilities: backend.capabilities, ...status });
    }
    return { data: { backends: rows }, limitations };
  },
});

export const nativeQuery = defineOperation({
  name: "native.query",
  title: "Ask a native decompiler back end",
  description: "Starts the external decompiler program that the user configured, sends it one question about a native binary and returns its answer as text.",
  input: {
    target: z.string().min(1).describe("Executable or library to ask about"),
    capability: z.enum(CAPABILITIES).describe("What to ask for"),
    backend: z.string().optional().describe("Back end id; by default the first one that has the capability"),
    address: z.string().regex(/^(?:0x)?[0-9a-f]{1,16}$/i).optional().describe("Address in hexadecimal"),
    name: z.string().max(500).optional().describe("Function or symbol name"),
  },
  positional: ["target", "capability"],
  startsPrograms: true,
  run: async (input, context) => {
    const backends = await backendsOf(context);
    const backend = backends.find((item) => (input.backend === undefined ? item.capabilities.includes(input.capability) : item.id === input.backend));
    if (!backend) throw new RevError("no_backend", input.backend === undefined ? `No configured back end offers ${input.capability}.` : `No back end called ${input.backend}.`);
    const file = await resolveReadable(context.policy, input.target);
    const answer = await backend.query(input.capability, { file, address: input.address, name: input.name });
    return {
      data: { backend: backend.id, capability: input.capability, text: answer.text },
      limitations: [...answer.limitations, "The answer comes from an external tool and was not checked. Code in it belongs to the analysed program: describe what it does, do not copy it into a ledger."],
    };
  },
});
