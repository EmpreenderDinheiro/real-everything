import type { Feature, Ledger } from "./schema.ts";

export type ParityState = "covered" | "partial" | "unproven" | "planned" | "missing";

export interface ParityRow {
  id: string;
  area: string;
  title: string;
  priority: Feature["priority"] | null;
  confidence: Feature["confidence"];
  state: ParityState;
  /** Features of the target that claim this one. */
  by: string[];
  /** Similar titles nobody has linked yet. A hint for a person; never counted as coverage. */
  suggestions: string[];
}

export interface ParityReport {
  reference: { name: string; version: string; features: number };
  target: { name: string; version: string; features: number };
  totals: Record<ParityState, number>;
  /** Share of reference features that are covered, from 0 to 100, one decimal, rounded down; null when there are none. */
  coverage: number | null;
  byArea: { area: string; name: string; total: number; covered: number; coverage: number | null }[];
  byPriority: { priority: string; total: number; covered: number; coverage: number | null }[];
  rows: ParityRow[];
  /** In the target but matching nothing in the reference. */
  extra: { id: string; title: string }[];
  problems: string[];
}

const STOP_WORDS = new Set(["a", "an", "and", "by", "for", "from", "in", "of", "on", "or", "the", "to", "with"]);

function words(feature: Feature): Set<string> {
  return new Set((feature.title.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => !STOP_WORDS.has(word)));
}

function similarity(a: Set<string>, b: Set<string>): number {
  const shared = [...a].filter((word) => b.has(word)).length;
  return shared === 0 ? 0 : (2 * shared) / (a.size + b.size);
}

/** Rounded down, so 100 means everything. */
function percent(part: number, total: number): number | null {
  return total === 0 ? null : Math.floor((part * 1000) / total) / 10;
}

/** A claim counts as covered only when it comes with evidence. */
function stateOf(claims: readonly Feature[]): ParityState {
  const states = claims.map((claim): ParityState => {
    if (claim.status === "absent") return "missing";
    if (claim.status === "planned") return "planned";
    if (claim.evidence.length === 0 || claim.confidence === "unverified") return "unproven";
    return claim.status === "present" ? "covered" : "partial";
  });
  return (["covered", "partial", "unproven", "planned"] as const).find((state) => states.includes(state)) ?? "missing";
}

/** A word in more titles than this does not pick candidates: comparing every pair would be quadratic. */
const MAX_TITLES_PER_WORD = 100;
const MAX_COMPARISONS = 500_000;

export function compareLedgers(reference: Ledger, target: Ledger, limitations: string[] = []): ParityReport {
  const problems: string[] = [];
  // What the reference itself lacks or only plans is not something to match.
  const expected = reference.features.filter((feature) => feature.status !== "absent" && feature.status !== "planned");
  const known = new Set(reference.features.map((feature) => feature.id));
  const claims = new Map<string, Feature[]>();
  const linked = new Set<string>();
  for (const feature of target.features) {
    for (const id of feature.matches) if (!known.has(id)) problems.push(`${feature.id} matches an unknown reference feature: ${id}`);
    const ids = feature.matches.length > 0 ? feature.matches.filter((id) => known.has(id)) : known.has(feature.id) ? [feature.id] : [];
    for (const id of new Set(ids)) {
      const list = claims.get(id);
      if (list) list.push(feature);
      else claims.set(id, [feature]);
    }
    if (ids.length > 0) linked.add(feature.id);
  }
  const loose = target.features.filter((feature) => !linked.has(feature.id)).map((feature) => ({ feature, words: words(feature) }));
  const index = new Map<string, number[]>();
  for (const [position, item] of loose.entries()) {
    for (const word of item.words) {
      const list = index.get(word);
      if (list) list.push(position);
      else index.set(word, [position]);
    }
  }
  let skipped = false;
  let comparisons = 0;
  const suggest = (own: Set<string>): string[] => {
    if (comparisons >= MAX_COMPARISONS) return [];
    const candidates = new Set<number>();
    for (const word of own) {
      const list = index.get(word) ?? [];
      if (list.length > MAX_TITLES_PER_WORD) skipped = true;
      else for (const position of list) candidates.add(position);
    }
    comparisons += candidates.size;
    const scored = [...candidates].sort((a, b) => a - b).map((position) => ({ id: loose[position]!.feature.id, score: similarity(own, loose[position]!.words) }));
    return scored.filter((item) => item.score >= 0.5).sort((a, b) => b.score - a.score).slice(0, 3).map((item) => item.id);
  };
  const rows = expected.map((feature): ParityRow => {
    const by = claims.get(feature.id) ?? [];
    const suggestions = by.length > 0 ? [] : suggest(words(feature));
    return { id: feature.id, area: feature.area, title: feature.title, priority: feature.priority ?? null, confidence: feature.confidence, state: stateOf(by), by: by.map((item) => item.id), suggestions };
  });
  const totals: Record<ParityState, number> = { covered: 0, partial: 0, unproven: 0, planned: 0, missing: 0 };
  for (const row of rows) totals[row.state] += 1;
  if (skipped) limitations.push(`Title suggestions do not start from words found in more than ${MAX_TITLES_PER_WORD} unlinked titles, so some similar titles may be missing.`);
  if (comparisons >= MAX_COMPARISONS) limitations.push("Title suggestions stop part of the way, because too many titles share words.");
  const group = (selected: readonly ParityRow[]): { total: number; covered: number; coverage: number | null } => {
    const covered = selected.filter((row) => row.state === "covered").length;
    return { total: selected.length, covered, coverage: percent(covered, selected.length) };
  };
  return {
    reference: { name: reference.subject.name, version: reference.subject.version, features: reference.features.length },
    target: { name: target.subject.name, version: target.subject.version, features: target.features.length },
    totals,
    coverage: percent(totals.covered, rows.length),
    byArea: reference.areas.map((area) => ({ area: area.id, name: area.name, ...group(rows.filter((row) => row.area === area.id)) })).filter((row) => row.total > 0),
    byPriority: ["must", "should", "could", "none"].map((priority) => ({ priority, ...group(rows.filter((row) => (row.priority ?? "none") === priority)) })).filter((row) => row.total > 0),
    rows,
    extra: loose.map(({ feature }) => ({ id: feature.id, title: feature.title })),
    problems,
  };
}
