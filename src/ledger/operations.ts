import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { type OperationContext, defineOperation } from "../core/operation.ts";
import { resolveWritable } from "../core/policy.ts";
import { redact } from "../core/redact.ts";
import { readTarget, withSource } from "../core/source.ts";
import { RevError } from "../core/types.ts";
import { type Issue, checkAgainstSource, checkArtifacts, checkLedger } from "./check.ts";
import { diffValues } from "./diff.ts";
import { compareLedgers } from "./parity.ts";
import { renderLedger, renderParity } from "./render.ts";
import { type Ledger, ledgerSchema } from "./schema.ts";

const MAX_LEDGER_BYTES = 64 * 1024 * 1024;

async function readJson({ policy }: OperationContext, file: string): Promise<unknown> {
  const { bytes } = await readTarget(policy, file, MAX_LEDGER_BYTES);
  try {
    return JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw new RevError("bad_json", `Not valid JSON: ${file}`);
  }
}

async function readLedger(context: OperationContext, file: string): Promise<Ledger> {
  const parsed = ledgerSchema.safeParse(await readJson(context, file));
  if (!parsed.success) throw new RevError("bad_ledger", `${file} is not a valid ledger. Run ledger.validate for the list of problems.`);
  return parsed.data;
}

async function save({ policy }: OperationContext, output: string, text: string): Promise<string> {
  const file = await resolveWritable(policy, output);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, redact(text));
  return file;
}

export const ledgerValidate = defineOperation({
  name: "ledger.validate",
  title: "Check a feature ledger",
  description: "Checks a feature ledger's format, references and evidence. With the analysed application as `against`, also checks that it is the build the ledger was made from, that every evidence pointer exists there and that no passage of the ledger copies its text.",
  input: {
    ledger: z.string().min(1).describe("Ledger JSON file"),
    against: z.string().optional().describe("The application the ledger describes: asar, installed directory or extracted directory"),
    copied_words: z.int().min(4).max(50).default(8).describe("Consecutive words that count as a copied passage"),
  },
  positional: ["ledger"],
  run: async (input, context) => {
    const parsed = ledgerSchema.safeParse(await readJson(context, input.ledger));
    if (!parsed.success) {
      const issues: Issue[] = parsed.error.issues.map((issue) => ({ severity: "error", feature: null, message: `${issue.path.join("/") || "(root)"}: ${issue.message}` }));
      return { data: { valid: false, features: 0, issues }, limitations: ["Only the format was checked, because it is not valid."] };
    }
    const issues = checkLedger(parsed.data);
    const limitations: string[] = [];
    if (input.against === undefined) limitations.push("Evidence pointers and copied text were not checked: no application was given.");
    else {
      await withSource(context.policy, input.against, async (source) => {
        issues.push(...(await checkArtifacts(parsed.data, source, context.policy)));
        issues.push(...(await checkAgainstSource(parsed.data, source, input.copied_words)));
        limitations.push(...source.problems);
      });
    }
    return { data: { valid: !issues.some((issue) => issue.severity === "error"), features: parsed.data.features.length, issues }, limitations };
  },
});

export const ledgerRender = defineOperation({
  name: "ledger.render",
  title: "Write a ledger as Markdown",
  description: "Turns a feature ledger into a Markdown document for people.",
  input: { ledger: z.string().min(1).describe("Ledger JSON file"), output: z.string().min(1).describe("Markdown file to write") },
  positional: ["ledger", "output"],
  writes: true,
  run: async (input, context) => {
    const ledger = await readLedger(context, input.ledger);
    return { data: { output: await save(context, input.output, renderLedger(ledger)), features: ledger.features.length }, limitations: [] };
  },
});

export const ledgerParity = defineOperation({
  name: "ledger.parity",
  title: "Compare your app with a reference ledger",
  description:
    "Compares the ledger of an application you are building with a reference ledger: what is covered, partial, planned, unproven or missing, by area and priority. A target feature covers a reference feature through `matches`, or by having the same id, and only counts when it has evidence. Similar titles are suggested, never counted.",
  input: {
    reference: z.string().min(1).describe("Ledger of the application to match"),
    target: z.string().min(1).describe("Ledger of your application"),
    markdown: z.string().optional().describe("Also write a Markdown report to this file"),
  },
  positional: ["reference", "target"],
  run: async (input, context) => {
    const report = compareLedgers(await readLedger(context, input.reference), await readLedger(context, input.target));
    const output = input.markdown === undefined ? undefined : await save(context, input.markdown, renderParity(report));
    return {
      data: { ...report, ...(output === undefined ? {} : { markdown: output }) },
      limitations: ["Coverage is what the target ledger claims with evidence; the evidence itself was not executed or judged."],
    };
  },
});

export const ledgerDiff = defineOperation({
  name: "ledger.diff",
  title: "Compare two versions of a ledger",
  description: "Lists features added, removed and changed between two ledgers. Evidence positions are ignored unless asked for, because they move with every build.",
  input: {
    before: z.string().min(1).describe("Older ledger"),
    after: z.string().min(1).describe("Newer ledger"),
    evidence: z.boolean().default(false).describe("Also compare evidence pointers"),
  },
  positional: ["before", "after"],
  run: async (input, context) => {
    const before = await readLedger(context, input.before);
    const after = await readLedger(context, input.after);
    const left = new Map(before.features.map((feature) => [feature.id, feature]));
    const right = new Map(after.features.map((feature) => [feature.id, feature]));
    const name = ({ id, title }: { id: string; title: string }): { id: string; title: string } => ({ id, title });
    const ignore = new Set(input.evidence ? [] : ["evidence"]);
    return {
      data: {
        before: before.subject.version,
        after: after.subject.version,
        added: after.features.filter((feature) => !left.has(feature.id)).map(name),
        removed: before.features.filter((feature) => !right.has(feature.id)).map(name),
        changed: after.features.flatMap((feature) => {
          const old = left.get(feature.id);
          const changes = old ? diffValues(old, feature, ignore) : [];
          return changes.length > 0 ? [{ ...name(feature), changes }] : [];
        }),
      },
      limitations: [],
    };
  },
});
