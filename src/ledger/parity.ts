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
  /** Share of reference features that are covered, from 0 to 100, one decimal. */
  coverage: number;
  byArea: { area: string; name: string; total: number; covered: number; coverage: number }[];
  byPriority: { priority: string; total: number; covered: number; coverage: number }[];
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

function percent(part: number, total: number): number {
  return total === 0 ? 100 : Math.round((part / total) * 1000) / 10;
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

export function compareLedgers(reference: Ledger, target: Ledger): ParityReport {
  const problems: string[] = [];
  // What the reference itself lacks or only plans is not something to match.
  const expected = reference.features.filter((feature) => feature.status !== "absent" && feature.status !== "planned");
  const known = new Set(reference.features.map((feature) => feature.id));
  const claims = new Map<string, Feature[]>();
  const linked = new Set<string>();
  for (const feature of target.features) {
    for (const id of feature.matches) if (!known.has(id)) problems.push(`${feature.id} matches an unknown reference feature: ${id}`);
    const ids = feature.matches.length > 0 ? feature.matches.filter((id) => known.has(id)) : known.has(feature.id) ? [feature.id] : [];
    for (const id of new Set(ids)) claims.set(id, [...(claims.get(id) ?? []), feature]);
    if (ids.length > 0) linked.add(feature.id);
  }
  const loose = target.features.filter((feature) => !linked.has(feature.id)).map((feature) => ({ feature, words: words(feature) }));
  const rows = expected.map((feature): ParityRow => {
    const by = claims.get(feature.id) ?? [];
    const own = words(feature);
    const suggestions = by.length > 0 ? [] : loose.map((item) => ({ id: item.feature.id, score: similarity(own, item.words) })).filter((item) => item.score >= 0.5).sort((a, b) => b.score - a.score).slice(0, 3).map((item) => item.id);
    return { id: feature.id, area: feature.area, title: feature.title, priority: feature.priority ?? null, confidence: feature.confidence, state: stateOf(by), by: by.map((item) => item.id), suggestions };
  });
  const totals: Record<ParityState, number> = { covered: 0, partial: 0, unproven: 0, planned: 0, missing: 0 };
  for (const row of rows) totals[row.state] += 1;
  const group = (selected: readonly ParityRow[]): { total: number; covered: number; coverage: number } => {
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
