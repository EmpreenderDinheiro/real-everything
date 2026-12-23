import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import { type Policy, resolveReadable } from "../core/policy.ts";
import type { AppSource } from "../core/source.ts";
import { looksLikeSecret } from "../core/redact.ts";
import { lineIndex } from "../js/parse.ts";
import type { Ledger } from "./schema.ts";

export interface Issue {
  severity: "error" | "warning";
  /** Feature id, or null for the ledger as a whole. */
  feature: string | null;
  message: string;
}

function duplicates(values: readonly string[]): string[] {
  return [...new Set(values.filter((value, index) => values.indexOf(value) !== index))];
}

/** Rules a schema cannot express. */
export function checkLedger(ledger: Ledger): Issue[] {
  const issues: Issue[] = [];
  const areas = new Set(ledger.areas.map((area) => area.id));
  const ids = new Set(ledger.features.map((feature) => feature.id));
  for (const id of duplicates(ledger.features.map((feature) => feature.id))) issues.push({ severity: "error", feature: id, message: "Feature id is used more than once" });
  for (const id of duplicates(ledger.areas.map((area) => area.id))) issues.push({ severity: "error", feature: null, message: `Area id is used more than once: ${id}` });
  for (const feature of ledger.features) {
    const add = (severity: Issue["severity"], message: string): void => void issues.push({ severity, feature: feature.id, message });
    if (!areas.has(feature.area)) add("error", `Unknown area: ${feature.area}`);
    for (const other of feature.related) if (!ids.has(other)) add("error", `Related feature does not exist: ${other}`);
    if (feature.confidence === "confirmed" && feature.status !== "absent" && feature.status !== "planned" && feature.evidence.length === 0) add("error", "Marked confirmed but has no evidence");
    if (feature.confidence !== "confirmed" && feature.gaps.length === 0) add("warning", "Not confirmed, and gaps does not say what is open");
  }
  for (const text of strings(ledger)) {
    for (const word of text.value.split(/\s+/)) if (looksLikeSecret(word) && !/^[0-9a-f]{64}$/.test(word)) issues.push({ severity: "error", feature: text.feature, message: "Contains something that looks like a key or token" });
  }
  return issues;
}

/** The analyst's own prose; evidence paths and hashes are excluded. */
function* strings(ledger: Ledger): Generator<{ feature: string | null; value: string }> {
  for (const area of ledger.areas) if (area.summary) yield { feature: null, value: area.summary };
  if (ledger.method) yield { feature: null, value: ledger.method };
  for (const { question, howToSettle } of ledger.unknowns) {
    yield { feature: null, value: question };
    if (howToSettle) yield { feature: null, value: howToSettle };
  }
  for (const feature of ledger.features) {
    const texts = [feature.title, feature.description, ...feature.behaviour, ...feature.acceptance, ...feature.gaps, ...feature.measures.map((item) => item.value), ...feature.evidence.map((item) => item.note ?? "")];
    for (const value of texts) if (value) yield { feature: feature.id, value };
  }
}

/** Evidence only means something for the build it was read from, so the files the ledger names must be the ones given. */
export async function checkArtifacts(ledger: Ledger, source: AppSource, policy: Policy): Promise<Issue[]> {
  const issues: Issue[] = [];
  const root = source.installRoot ?? (source.kind === "directory" ? source.location : path.dirname(source.location));
  for (const { file, sha256 } of ledger.subject.artifacts) {
    if (sha256 === undefined) continue;
    // A bare archive has no folder around it, so only its name can be compared.
    const relative = source.kind === "asar" && source.installRoot === null ? path.posix.basename(file) : file;
    const candidate = path.resolve(root, relative);
    const inside = candidate.startsWith(root + path.sep);
    const real = inside ? await resolveReadable(policy, candidate).catch(() => null) : null;
    if (real === null) {
      issues.push({ severity: "warning", feature: null, message: `Artifact is not in the target, so its hash was not checked: ${file}` });
      continue;
    }
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(real)) hash.update(chunk as Buffer);
    if (hash.digest("hex") !== sha256) issues.push({ severity: "error", feature: null, message: `The ledger was made from another build: ${file} has a different hash` });
  }
  return issues;
}

const WORD = /[\p{L}\p{N}']+/gu;

/**
 * Every pointer must land inside the application, and no prose may repeat a run of its words: the ledger describes,
 * it does not copy. `run` is the length of a copied passage, in words.
 */
export async function checkAgainstSource(ledger: Ledger, source: AppSource, run = 8): Promise<Issue[]> {
  const issues: Issue[] = [];
  const sizes = new Map(source.files.map((file) => [file.path, file.size]));
  const pointers = new Map<string, { feature: string; line: number; column: number | undefined }[]>();
  for (const feature of ledger.features) {
    for (const evidence of feature.evidence) {
      if (!sizes.has(evidence.file)) {
        issues.push({ severity: "error", feature: feature.id, message: `Evidence file is not in the target: ${evidence.file}` });
      } else if (evidence.line !== undefined) {
        const list = pointers.get(evidence.file) ?? [];
        list.push({ feature: feature.id, line: evidence.line, column: evidence.column });
        pointers.set(evidence.file, list);
      } else if (evidence.offset !== undefined && evidence.offset >= (sizes.get(evidence.file) ?? 0)) {
        issues.push({ severity: "error", feature: feature.id, message: `Evidence offset is past the end of ${evidence.file}` });
      }
    }
  }
  const passages = new Map<string, Set<string | null>>();
  for (const { feature, value } of strings(ledger)) {
    const words = value.toLowerCase().match(WORD) ?? [];
    for (let index = 0; index + run <= words.length; index += 1) {
      const key = words.slice(index, index + run).join(" ");
      passages.set(key, (passages.get(key) ?? new Set()).add(feature));
    }
  }
  const copied = new Map<string | null, string>();
  for (const { path: file } of source.files) {
    if (!/\.(?:js|mjs|cjs|css|html|json|txt|md)$/i.test(file)) continue;
    const text = await source.readText(file);
    const wanted = pointers.get(file);
    if (wanted) {
      const locate = lineIndex(text);
      const lines = locate(text.length).line;
      const ends = text.split("\n");
      for (const { feature, line, column } of wanted) {
        const length = ends[line - 1]?.length;
        if (line > lines || (column !== undefined && column > (length ?? 0) + 1)) issues.push({ severity: "error", feature, message: `Evidence position does not exist: ${file}:${line}${column === undefined ? "" : `:${column}`}` });
      }
    }
    if (passages.size === 0) continue;
    const window: string[] = [];
    for (const match of text.toLowerCase().matchAll(WORD)) {
      window.push(match[0]);
      if (window.length > run) window.shift();
      if (window.length < run) continue;
      const features = passages.get(window.join(" "));
      if (features) for (const feature of features) copied.set(feature, file);
    }
  }
  for (const [feature, file] of copied) issues.push({ severity: "error", feature, message: `Repeats ${run} or more consecutive words found in ${file}; describe it in your own words` });
  return issues;
}
