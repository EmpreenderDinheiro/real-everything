import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { UNRESTRICTED } from "../../src/core/policy.ts";
import { type Issue, checkAgainstSource, checkLedger } from "../../src/ledger/check.ts";
import { diffValues } from "../../src/ledger/diff.ts";
import { ledgerDiff, ledgerParity, ledgerRender, ledgerValidate } from "../../src/ledger/operations.ts";
import { compareLedgers } from "../../src/ledger/parity.ts";
import { renderLedger } from "../../src/ledger/render.ts";
import { type LedgerInput, ledgerSchema } from "../../src/ledger/schema.ts";
import { memorySource, packAsar, tempDir, writeTree } from "../support/fixtures.ts";

const context = { policy: UNRESTRICTED };
type FeatureInput = LedgerInput["features"][number];

function feature(id: string, extra: Partial<FeatureInput> = {}): FeatureInput {
  return { id, area: "notes", title: id, description: `About ${id}.`, kind: "feature", status: "present", confidence: "confirmed", evidence: [{ file: "main.js", line: 1 }], ...extra };
}

function ledger(features: FeatureInput[], extra: Partial<LedgerInput> = {}): LedgerInput {
  return { format: "real-everything/feature-ledger", formatVersion: 1, subject: { name: "Demo Notes", version: "1.0.0" }, areas: [{ id: "notes", name: "Notes" }], features, ...extra };
}

const parse = (input: LedgerInput) => ledgerSchema.parse(input);

test("finds broken references, missing evidence and secrets", () => {
  const issues = checkLedger(
    parse(
      ledger([
        feature("a"),
        feature("a"),
        feature("b", { area: "nowhere", related: ["zzz"] }),
        feature("c", { evidence: [] }),
        feature("d", { confidence: "inferred" }),
        feature("e", { description: `Uses ghp_${"a1B2".repeat(9)}` }),
      ]),
    ),
  );
  assert.deepEqual(
    issues.map((issue) => [issue.feature, issue.severity]),
    [["a", "error"], ["b", "error"], ["b", "error"], ["c", "error"], ["d", "warning"], ["e", "error"]],
  );
});

test("checks evidence positions and copied passages against the application", async () => {
  const source = memorySource({ "main.js": 'one\nsay("Your notes are safe with us because we lock them in a vault every night")\n' });
  const check = (features: FeatureInput[]) => checkAgainstSource(parse(ledger(features)), source);
  assert.deepEqual(await check([feature("ok", { evidence: [{ file: "main.js", line: 2, column: 5 }], description: "Notes are kept in encrypted storage." })]), []);
  const issues = await check([
    feature("file", { evidence: [{ file: "gone.js" }] }),
    feature("line", { evidence: [{ file: "main.js", line: 9 }] }),
    feature("column", { evidence: [{ file: "main.js", line: 1, column: 40 }] }),
    feature("offset", { evidence: [{ file: "main.js", offset: 9999 }] }),
    feature("copy", { description: "It says: notes are SAFE with us, because we lock them." }),
  ]);
  assert.deepEqual(issues.map((issue) => issue.feature), ["file", "offset", "line", "column", "copy"]);
  assert.match(issues.at(-1)?.message ?? "", /own words/);
});

test("parity counts only claims with evidence, and only suggests by title", () => {
  const reference = parse(
    ledger([
      feature("same-id", { priority: "must" }),
      feature("linked", { priority: "must" }),
      feature("unproven"),
      feature("half"),
      feature("planned"),
      feature("lost", { title: "Export notes to PDF" }),
      feature("not-there", { status: "absent" }),
    ]),
  );
  const target = parse(
    ledger([
      feature("same-id"),
      feature("mine", { matches: ["linked", "typo"] }),
      feature("unproven", { evidence: [] }),
      feature("half", { status: "partial" }),
      feature("planned", { status: "planned", evidence: [] }),
      feature("pdf", { title: "PDF export of notes" }),
    ]),
  );
  const report = compareLedgers(reference, target);
  assert.deepEqual(Object.fromEntries(report.rows.map((row) => [row.id, row.state])), { "same-id": "covered", linked: "covered", unproven: "unproven", half: "partial", planned: "planned", lost: "missing" });
  assert.deepEqual(report.rows.find((row) => row.id === "lost")?.suggestions, ["pdf"]);
  assert.equal(report.coverage, 33.3);
  assert.deepEqual(report.byPriority.map((row) => [row.priority, row.coverage]), [["must", 100], ["none", 0]]);
  assert.deepEqual(report.extra, [{ id: "pdf", title: "PDF export of notes" }]);
  assert.deepEqual(report.problems, ["mine matches an unknown reference feature: typo"]);
});

test("a rejected claim cannot be rescued by its id, and explicit links replace ids", () => {
  const reference = parse(ledger([feature("a"), feature("b")]));
  const report = compareLedgers(reference, parse(ledger([feature("a", { matches: ["b"] })])));
  assert.deepEqual(report.rows.map((row) => row.state), ["missing", "covered"]);
  assert.equal(compareLedgers(reference, parse(ledger([feature("a", { status: "absent" })]))).totals.missing, 2);
});

test("diff matches rows by identity and can ignore keys", () => {
  assert.deepEqual(diffValues([{ id: "a", n: 1 }, { id: "b" }], [{ id: "new" }, { id: "b" }, { id: "a", n: 2 }]), [
    { path: "/a/n", before: 1, after: 2 },
    { path: "/new", after: { id: "new" } },
  ]);
  assert.deepEqual(diffValues({ line: 1, "a/b": 1 }, { line: 2, "a/b": 2 }, new Set(["line"])), [{ path: "/a~1b", before: 1, after: 2 }]);
  assert.deepEqual(diffValues([1, 1], [1, 1]), []);
  // A name used twice is told apart by its other fields.
  const both = [{ channel: "c", direction: "in", n: 1 }, { channel: "c", direction: "out", n: 1 }];
  assert.deepEqual(diffValues(both, [both[1], { ...both[0], n: 2 }]), [{ path: "/c in/n", before: 1, after: 2 }]);
  // Rows without a name: equal ones cancel out, whatever their order and position.
  const row = (width: number, line: number) => ({ options: { width }, line });
  assert.deepEqual(diffValues([row(1, 1), row(1, 2), row(2, 3)], [row(2, 9), row(1, 8), row(3, 7)], new Set(["line"])), [{ path: "", before: row(1, 1) }, { path: "", after: row(3, 7) }]);
  assert.deepEqual(diffValues({ __proto__: null, constructor: 1 }, { constructor: 1 }), []);
});

test("text from an application cannot become markup", () => {
  const text = renderLedger(parse(ledger([feature("x", { title: "<img src=x> | [a](b)", evidence: [{ file: "a`b.js", note: "<script>" }] })])));
  assert.ok(!/<img|<script|\]\(b\)/.test(text.replaceAll("\\<", "").replaceAll("\\]", "")));
  assert.match(text, /``a`b\.js``/);
});

test("the operations work on files", async (t) => {
  const root = await tempDir(t);
  await writeTree(root, {
    "app.asar": packAsar({ "main.js": "one\n" }),
    "ref.json": JSON.stringify(ledger([feature("a"), feature("b")])),
    "mine.json": `\uFEFF${JSON.stringify(ledger([feature("a"), feature("c")]))}`,
    "bad.json": JSON.stringify({ ...ledger([]), format: "x" }),
    "text.json": "nope",
  });
  const at = (name: string): string => path.join(root, name);
  const run = async (operation: typeof ledgerDiff, input: object): Promise<any> => (await operation.run(input, context)).data;
  assert.equal((await run(ledgerValidate, { ledger: at("ref.json"), against: at("app.asar") })).valid, true);
  assert.equal((await run(ledgerValidate, { ledger: at("bad.json") })).valid, false);
  await assert.rejects(ledgerValidate.run({ ledger: at("text.json") }, context), { code: "bad_json" });
  await assert.rejects(ledgerRender.run({ ledger: at("bad.json"), output: at("x.md") }, context), { code: "bad_ledger" });
  await run(ledgerRender, { ledger: at("ref.json"), output: at("out/ledger.md") });
  assert.match(await readFile(at("out/ledger.md"), "utf8"), /^# Feature ledger: Demo Notes 1\.0\.0\n/);
  assert.equal((await run(ledgerParity, { reference: at("ref.json"), target: at("mine.json"), markdown: at("parity.md") })).coverage, 50);
  assert.match(await readFile(at("parity.md"), "utf8"), /50% covered/);
  const diff = await run(ledgerDiff, { before: at("ref.json"), after: at("mine.json") });
  assert.deepEqual([diff.added, diff.removed, diff.changed], [[{ id: "c", title: "c" }], [{ id: "b", title: "b" }], []]);
});

test("notices a ledger made from another build", async (t) => {
  const dir = await tempDir(t);
  const archive = packAsar({ "main.js": "one\n" });
  await writeTree(dir, { "app/resources/app.asar": archive, "outside.bin": "x" });
  const app = path.join(dir, "app");
  const sha256 = createHash("sha256").update(archive).digest("hex");
  const issuesFor = async (file: string, hash: string, against = app) => {
    const input = ledger([feature("a")], { subject: { name: "Demo Notes", version: "1.0.0", artifacts: [{ file, sha256: hash }] } });
    await writeTree(dir, { "ledger.json": JSON.stringify(input) });
    const { data } = await ledgerValidate.run({ ledger: path.join(dir, "ledger.json"), against, copied_words: 8 }, context);
    return (data as { issues: Issue[] }).issues.map((issue) => `${issue.severity}: ${issue.message}`);
  };
  assert.deepEqual(await issuesFor("resources/app.asar", sha256), []);
  assert.deepEqual(await issuesFor("resources/app.asar", sha256, path.join(app, "resources", "app.asar")), []);
  assert.match((await issuesFor("resources/app.asar", "0".repeat(64))).join(), /^error: .*another build/);
  assert.match((await issuesFor("resources/gone.asar", sha256)).join(), /^warning: .*not checked/);
  assert.match((await issuesFor("../outside.bin", sha256)).join(), /^warning: .*not checked/);
});
