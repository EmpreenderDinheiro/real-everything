import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { type Policy, resolveReadable } from "../core/policy.ts";
import type { AppSource } from "../core/source.ts";
import { looksLikeSecret } from "../core/redact.ts";
import { errorMessage } from "../core/types.ts";
import { lineIndex } from "../js/parse.ts";
import type { Ledger } from "./schema.ts";

export interface Issue {
  severity: "error" | "warning";
  /** Feature id, or null for the ledger as a whole. */
  feature: string | null;
  message: string;
}

function duplicates(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const value of values) (seen.has(value) ? repeated : seen).add(value);
  return [...repeated];
}

/** Why a ledger cannot be rendered or compared, or null: rows would be lost or counted twice. */
export function structureProblem(ledger: Ledger): string | null {
  const [feature] = duplicates(ledger.features.map((item) => item.id));
  if (feature !== undefined) return `feature id used more than once: ${feature}`;
  const [area] = duplicates(ledger.areas.map((item) => item.id));
  if (area !== undefined) return `area id used more than once: ${area}`;
  const areas = new Set(ledger.areas.map((item) => item.id));
  const lost = ledger.features.find((item) => !areas.has(item.area));
  return lost ? `unknown area: ${lost.area}` : null;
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

/** Names a few and counts the others, so a large application does not flood the report. */
function some(names: readonly string[]): string {
  return names.length <= 20 ? names.join(", ") : `${names.slice(0, 20).join(", ")} and ${names.length - 20} more`;
}

/** Evidence only means something for the build it was read from, so the files the ledger names must be the ones given. */
export async function checkArtifacts(ledger: Ledger, source: AppSource, policy: Policy, limitations: string[] = []): Promise<Issue[]> {
  const issues: Issue[] = [];
  const root = source.installRoot ?? (source.kind === "directory" ? source.location : path.dirname(source.location));
  const hashes = new Map<string, string>();
  let verified = false;
  for (const { file, sha256 } of ledger.subject.artifacts) {
    if (sha256 === undefined) continue;
    // A bare archive has no folder around it, so only its name can be compared.
    const relative = source.kind === "asar" && source.installRoot === null ? path.posix.basename(file) : file;
    const candidate = path.resolve(root, relative);
    const inside = candidate.startsWith(root + path.sep);
    const real = inside ? await resolveReadable(policy, candidate).catch(() => null) : null;
    if (real === null || !(await stat(real)).isFile()) {
      issues.push({ severity: "warning", feature: null, message: `Artifact is not a file in the target, so its hash was not checked: ${file}` });
      continue;
    }
    let digest = hashes.get(real);
    if (digest === undefined) {
      const hash = createHash("sha256");
      try {
        for await (const chunk of createReadStream(real)) hash.update(chunk as Buffer);
      } catch (error) {
        limitations.push(`Hash not checked, because the file could not be read: ${file} (${errorMessage(error)})`);
        continue;
      }
      digest = hash.digest("hex");
      hashes.set(real, digest);
    }
    if (source.kind === "asar" && real === source.location) verified = true;
    if (digest !== sha256) issues.push({ severity: "error", feature: null, message: `The ledger was made from another build: ${file} has a different hash` });
  }
  if (!verified) limitations.push("The build was not verified: no hash in the ledger was compared with the opened archive itself.");
  return issues;
}

const SEARCHED = /\.(?:js|mjs|cjs|css|html|json|txt|md)$/i;
const MAX_PASSAGE_WORDS = 500_000;
/** Scripts written without spaces between words, where each character counts as a word. */
const SOLO = "[\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}\\p{sc=Thai}\\p{sc=Lao}\\p{sc=Khmer}\\p{sc=Myanmar}\\u30fc\\uff70]";
const SOLO_CHARACTER = new RegExp(SOLO, "u");
const WORD = new RegExp(`${SOLO}|(?:(?!${SOLO})[\\p{L}\\p{M}\\p{N}'])+`, "gu");

/** Quotation marks around a word are not part of it; the apostrophe inside "don't" is. */
function* words(text: string): Generator<string> {
  for (const [match] of text.replace(/[\u2018\u2019\u02bc]/g, "'").toLowerCase().matchAll(WORD)) {
    let start = 0;
    let end = match.length;
    while (start < end && match[start] === "'") start += 1;
    while (end > start && match[end - 1] === "'") end -= 1;
    // Composing takes quadratic time on a long run of accents, which no real word has.
    if (start < end) yield end - start > 100 ? match.slice(start, end) : match.slice(start, end).normalize("NFC");
  }
}

const NAMED = new Map(Object.entries({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"', nbsp: " ", ndash: " ", mdash: " ", hellip: " ", szlig: "ß" }));
const ACCENTS = new Map(Object.entries({ acute: "\u0301", grave: "\u0300", circ: "\u0302", tilde: "\u0303", uml: "\u0308", cedil: "\u0327", ring: "\u030a" }));
const ESCAPE = /\\(?:x([0-9a-f]{2})|u([0-9a-f]{4})|u\{([0-9a-f]{1,6})\}|(\r\n|[^]))/gi;
const ENTITY = /&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));/gi;

function character(code: number): string {
  return code <= 0x10ffff ? String.fromCodePoint(code) : " ";
}

/** The text a person would see: bundlers write accented letters, quotes and line breaks as escapes. */
function decode(file: string, text: string, unknown: Set<string>): string {
  let result = text;
  if (/\.(?:js|mjs|cjs|html|json)$/i.test(file)) {
    result = result.replace(ESCAPE, (_, x?: string, u?: string, long?: string, other?: string) => {
      if (other === undefined) return character(Number.parseInt((x ?? u ?? long) as string, 16));
      if (/[\r\n]/.test(other)) return "";
      return /[nrtvfb0]/.test(other) ? " " : other;
    });
  }
  return result.replace(ENTITY, (whole, decimal?: string, hex?: string, name = "") => {
    if (decimal !== undefined) return character(Number(decimal));
    if (hex !== undefined) return character(Number.parseInt(hex, 16));
    const accent = ACCENTS.get(name.slice(1));
    if (accent !== undefined) return `${name[0]}${accent}`;
    const known = NAMED.get(name);
    if (known === undefined && /\.(?:html|json)$/i.test(file)) unknown.add(whole);
    return known ?? whole;
  });
}

const PIECE = 1024 * 1024;

/**
 * The words of a file, decoded a piece at a time: replacing keeps every match in memory. A piece ends after a
 * character that is in no word or character reference and that completes an escape.
 */
function* decodedWords(file: string, text: string, unknown: Set<string>): Generator<string> {
  for (let start = 0; start < text.length; ) {
    let end = Math.min(start + PIECE, text.length);
    if (end < text.length) end += Math.max(text.slice(end, end + PIECE).search(/[\s,;()"]/) + 1, 0);
    yield* words(decode(file, text.slice(start, end), unknown));
    start = end;
  }
}

interface Pointer {
  feature: string;
  line: number | undefined;
  column: number | undefined;
  offset: number | undefined;
}

function checkPositions(file: string, bytes: Buffer, wanted: readonly Pointer[]): Issue[] {
  const issues: Issue[] = [];
  // Minified scripts may hold a raw NUL, so the known text types are never taken for binary.
  const binary = !SEARCHED.test(file) && bytes.includes(0);
  const text = binary ? "" : bytes.toString("utf8");
  const locate = lineIndex(text);
  const lines = locate(text.length).line;
  const ends = text.split("\n");
  for (const { feature, line, column, offset } of wanted) {
    const add = (message: string): void => void issues.push({ severity: "error", feature, message });
    if (line !== undefined) {
      if (binary) add(`Evidence gives a line in a binary file, where only an offset can be used: ${file}:${line}`);
      else if (line > lines || (column !== undefined && column > (ends[line - 1]?.length ?? 0) + 1)) add(`Evidence position does not exist: ${file}:${line}${column === undefined ? "" : `:${column}`}`);
    }
    if (offset !== undefined && offset >= (binary ? bytes.length : text.length)) add(`Evidence offset is past the end of ${file}`);
  }
  return issues;
}

/**
 * Every pointer must land inside the application, and no prose may repeat a run of its words: the ledger describes,
 * it does not copy. `run` is the length of a copied passage, in words.
 */
export async function checkAgainstSource(ledger: Ledger, source: AppSource, run = 8, limitations: string[] = []): Promise<Issue[]> {
  const issues: Issue[] = [];
  const present = new Set(source.files.map((file) => file.path));
  const pointers = new Map<string, Pointer[]>();
  for (const feature of ledger.features) {
    for (const { file, line, column, offset } of feature.evidence) {
      const add = (message: string): void => void issues.push({ severity: "error", feature: feature.id, message });
      if (column !== undefined && line === undefined) add(`Evidence gives a column without a line: ${file}`);
      if (!present.has(file)) add(`Evidence file is not in the target: ${file}`);
      else if (line !== undefined || offset !== undefined) {
        const list = pointers.get(file) ?? [];
        list.push({ feature: feature.id, line, column, offset });
        pointers.set(file, list);
      }
    }
  }
  const passages = new Map<string, Set<string | null>>();
  let total = 0;
  let solo = false;
  for (const { feature, value } of strings(ledger)) {
    const window: string[] = [];
    for (const word of words(value)) {
      if (total === MAX_PASSAGE_WORDS) {
        limitations.push(`Only the first ${MAX_PASSAGE_WORDS} words of the ledger were checked for copied passages.`);
        total += 1;
      }
      if (total > MAX_PASSAGE_WORDS) break;
      total += 1;
      solo ||= SOLO_CHARACTER.test(word);
      window.push(word);
      if (window.length > run) window.shift();
      if (window.length < run) continue;
      const key = window.join(" ");
      passages.set(key, (passages.get(key) ?? new Set()).add(feature));
    }
  }
  if (solo) limitations.push(`In scripts written without spaces between words, such as Chinese, Japanese and Thai, each character counts as a word, so a copied passage there is ${run} characters.`);
  const copied = new Map<string | null, string>();
  const searching = passages.size > 0;
  const skipped: string[] = [];
  const unread: string[] = [];
  const unknown = new Set<string>();
  for (const { path: file } of source.files) {
    const wanted = pointers.get(file);
    const search = searching && SEARCHED.test(file);
    if (searching && !search) skipped.push(file);
    if (!wanted && !search) continue;
    let bytes: Buffer;
    try {
      bytes = await source.read(file);
    } catch (error) {
      unread.push(`${file} (${errorMessage(error)})`);
      continue;
    }
    if (wanted) for (const issue of checkPositions(file, bytes, wanted)) issues.push(issue);
    if (!search) continue;
    const window: string[] = [];
    for (const word of decodedWords(file, bytes.toString("utf8"), unknown)) {
      window.push(word);
      if (window.length > run) window.shift();
      if (window.length < run) continue;
      const key = window.join(" ");
      const features = passages.get(key);
      if (!features) continue;
      for (const feature of features) copied.set(feature, file);
      // Every feature holding this passage is now reported.
      passages.delete(key);
    }
  }
  if (searching) limitations.push("A copied passage is not found when tags stand between its words, when the code puts it together from several strings, or when it is escaped twice, in octal or in a style sheet.");
  if (unknown.size > 0) limitations.push(`Character references that are not decoded may hide a copied passage: ${some([...unknown])}.`);
  if (skipped.length > 0) limitations.push(`Copied passages were not searched for in ${skipped.length} files of types that are not read: ${some(skipped)}.`);
  if (unread.length > 0) limitations.push(`${unread.length} files could not be read, so nothing in them was checked: ${some(unread)}.`);
  for (const [feature, file] of copied) issues.push({ severity: "error", feature, message: `Repeats ${run} or more consecutive words found in ${file}; describe it in your own words` });
  return issues;
}
