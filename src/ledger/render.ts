import type { Feature, Ledger } from "./schema.ts";
import type { ParityReport } from "./parity.ts";

/** Ledger text may quote labels from an untrusted application, so it must not become markup. */
function escape(text: string): string {
  return (
    text
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[\\`*_[\]<>|~]/g, "\\$&")
      // Markers that only mean something at the start of a line: headings, lists, underlines.
      .replace(/^(?=[#+=-])/, "\\")
      .replace(/^(\d{1,9})(?=[.)](?: |$))/, "$1\\")
      // GitHub turns bare addresses into links.
      .replace(/(https?):\/\//gi, "$1\\://")
      .replace(/(www)\./gi, "$1\\.")
  );
}

function code(text: string): string {
  const longest = (text.match(/`+/g) ?? []).reduce((most, ticks) => Math.max(most, ticks.length), 0);
  const fence = "`".repeat(longest + 1);
  // The padding keeps a backtick at either end apart from the fence; Markdown strips it again.
  const pad = longest > 0 ? " " : "";
  return `${fence}${pad}${text.replace(/\s+/g, " ").replaceAll("|", "\\|")}${pad}${fence}`;
}

function list(title: string, items: readonly string[]): string {
  return items.length === 0 ? "" : `\n${title}\n\n${items.map((item) => `- ${item}`).join("\n")}\n`;
}

function feature(item: Feature): string {
  const facts = [item.id, item.kind, item.status, item.confidence, item.priority, item.platforms?.join("/")].filter((fact) => fact !== undefined);
  const evidence = item.evidence.map((pointer) => {
    const place = `${pointer.file}${pointer.line === undefined ? "" : `:${pointer.line}`}${pointer.line !== undefined && pointer.column !== undefined ? `:${pointer.column}` : ""}`;
    return `${code(place)}${pointer.note ? ` ${escape(pointer.note)}` : ""}`;
  });
  return [
    `### ${escape(item.title)}\n`,
    `${facts.map(code).join(" · ")}\n`,
    `${escape(item.description)}\n`,
    list("Behaviour:", item.behaviour.map(escape)),
    list("Measures:", item.measures.map(({ name, value }) => `${escape(name)}: ${code(value)}`)),
    list("Acceptance:", item.acceptance.map((text) => `[ ] ${escape(text)}`)),
    list("Open:", item.gaps.map(escape)),
    list("Evidence:", evidence),
    item.related.length > 0 ? `\nRelated: ${item.related.map(code).join(", ")}\n` : "",
  ].filter(Boolean).join("\n").replace(/\n{3,}/g, "\n\n");
}

export function renderLedger(ledger: Ledger): string {
  const { subject } = ledger;
  const count = (key: "confidence" | "status"): string => {
    const totals = new Map<string, number>();
    for (const item of ledger.features) totals.set(item[key], (totals.get(item[key]) ?? 0) + 1);
    return [...totals].map(([name, total]) => `${total} ${name}`).join(", ");
  };
  const head = [
    `# Feature ledger: ${escape(subject.name)} ${escape(subject.version)}\n`,
    ledger.method ? `${escape(ledger.method)}\n` : "",
    `${ledger.features.length} features in ${ledger.areas.length} areas. Status: ${count("status")}. Confidence: ${count("confidence")}.\n`,
    "| Area | Features | Must | Should | Could |\n| --- | ---: | ---: | ---: | ---: |",
    ...ledger.areas.map((area) => {
      const own = ledger.features.filter((item) => item.area === area.id);
      const of = (priority: string): number => own.filter((item) => item.priority === priority).length;
      return `| ${escape(area.name)} | ${own.length} | ${of("must")} | ${of("should")} | ${of("could")} |`;
    }),
  ].filter(Boolean).join("\n");
  const areas = ledger.areas.map((area) => {
    const own = ledger.features.filter((item) => item.area === area.id);
    return `## ${escape(area.name)}\n\n${area.summary ? `${escape(area.summary)}\n\n` : ""}${own.map(feature).join("\n")}`;
  });
  const unknowns = ledger.unknowns.length === 0 ? "" : `## Open questions\n\n${ledger.unknowns.map(({ question, howToSettle }) => `- ${escape(question)}${howToSettle ? ` To settle: ${escape(howToSettle)}` : ""}`).join("\n")}\n`;
  return `${[head, ...areas, unknowns].filter(Boolean).join("\n\n").trimEnd()}\n`;
}

export function renderParity(report: ParityReport): string {
  const table = (header: string, rows: readonly { label: string; total: number; covered: number; coverage: number | null }[]): string =>
    `| ${header} | Covered | Total | % |\n| --- | ---: | ---: | ---: |\n${rows.map((row) => `| ${escape(row.label)} | ${row.covered} | ${row.total} | ${row.coverage} |`).join("\n")}\n`;
  const open = report.rows.filter((row) => row.state !== "covered");
  return `${[
    `# Parity: ${escape(report.target.name)} ${escape(report.target.version)} against ${escape(report.reference.name)} ${escape(report.reference.version)}\n`,
    `**${report.coverage === null ? "Nothing to cover" : `${report.coverage}% covered`}.** ${Object.entries(report.totals).map(([state, total]) => `${total} ${state}`).join(", ")}.\n`,
    table("Area", report.byArea.map((row) => ({ ...row, label: row.name }))),
    table("Priority", report.byPriority.map((row) => ({ ...row, label: row.priority }))),
    open.length === 0 ? "" : `## Not covered\n\n| Feature | Priority | State | Claimed by | Look at |\n| --- | --- | --- | --- | --- |\n${open.map((row) => `| ${escape(row.title)} (${code(row.id)}) | ${row.priority ?? ""} | ${row.state} | ${row.by.map(code).join(", ")} | ${row.suggestions.map(code).join(", ")} |`).join("\n")}\n`,
    report.extra.length === 0 ? "" : `## Only in ${escape(report.target.name)}\n\n${report.extra.map((row) => `- ${escape(row.title)} (${code(row.id)})`).join("\n")}\n`,
    report.problems.length === 0 ? "" : `## Problems\n\n${report.problems.map((text) => `- ${escape(text)}`).join("\n")}\n`,
  ].filter(Boolean).join("\n").trimEnd()}\n`;
}
