import { z } from "zod";
import type { NativeBackend } from "../native/backend.ts";
import type { Policy } from "./policy.ts";
import type { OperationResult } from "./types.ts";

export interface OperationContext {
  policy: Policy;
  /** Replaces the configured back ends, for embedding and tests. */
  backends?: readonly NativeBackend[];
}

export interface Operation {
  /** Dotted name: `asar.list` is `rev asar list` on the command line and `asar_list` over MCP. */
  name: string;
  title: string;
  description: string;
  input: z.ZodObject;
  /** Input keys the CLI takes without a flag, in order. */
  positional: readonly string[];
  /** True when the operation creates files. */
  writes: boolean;
  /** True when it can start an external program. */
  startsPrograms: boolean;
  run(input: unknown, context: OperationContext): Promise<OperationResult<unknown>>;
}

export function defineOperation<Shape extends z.ZodRawShape, Output>(definition: {
  name: string;
  title: string;
  description: string;
  input: Shape;
  positional?: readonly (keyof Shape & string)[];
  writes?: boolean;
  startsPrograms?: boolean;
  run(input: z.output<z.ZodObject<Shape>>, context: OperationContext): Promise<OperationResult<Output>>;
}): Operation {
  const schema = z.strictObject(definition.input);
  return {
    name: definition.name,
    title: definition.title,
    description: definition.description,
    input: schema as unknown as z.ZodObject,
    positional: definition.positional ?? [],
    writes: definition.writes ?? false,
    startsPrograms: definition.startsPrograms ?? false,
    run: async (input, context) => definition.run(schema.parse(input) as z.output<z.ZodObject<Shape>>, context),
  };
}
