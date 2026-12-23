import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { Operation, OperationContext } from "./operation.ts";
import { resolveWritable } from "./policy.ts";
import { redact, redactDeep } from "./redact.ts";
import { type Page, type View, applyView, isEmptyView, outline } from "./view.ts";

export interface Envelope extends Partial<Page> {
  operation: string;
  /** Things the operation could not see or decide. */
  limitations: string[];
  /** Set when the complete result was written to a file; `value` is then an outline. */
  savedTo?: string;
}

export interface Delivery {
  view: View;
  outputFile?: string | undefined;
}

/** The one path every front end uses: run, redact, save if asked, then narrow. */
export async function runOperation(operation: Operation, input: unknown, context: OperationContext, delivery: Delivery): Promise<Envelope> {
  // Checked before the work starts, so a refused path costs nothing.
  const savedTo = delivery.outputFile === undefined ? undefined : await resolveWritable(context.policy, delivery.outputFile);
  const result = await operation.run(input, context);
  const data = redactDeep(result.data);
  const limitations = redactDeep(result.limitations) as string[];
  if (savedTo !== undefined) {
    await mkdir(path.dirname(savedTo), { recursive: true });
    await writeFile(savedTo, `${JSON.stringify({ operation: operation.name, limitations, data }, null, 2)}\n`);
    return { operation: operation.name, limitations, savedTo, ...(isEmptyView(delivery.view) ? { value: outline(data) } : applyView(data, delivery.view)) };
  }
  return { operation: operation.name, limitations, ...applyView(data, delivery.view) };
}

export function describeError(error: unknown): { code: string; message: string } {
  if (error instanceof z.ZodError) return { code: "invalid_input", message: redact(z.prettifyError(error)) };
  const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "failed";
  // Messages can quote what another program or an analysed file said.
  return { code, message: redact(error instanceof Error ? error.message : String(error)) };
}
