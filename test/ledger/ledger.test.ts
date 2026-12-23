import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { readFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { UNRESTRICTED } from "../../src/core/policy.ts";
import { RevError } from "../../src/core/types.ts";
import { type Issue, checkAgainstSource, checkLedger } from "../../src/ledger/check.ts";
import { diffValues } from "../../src/ledger/diff.ts";
import { ledgerDiff, ledgerParity, ledgerRender, ledgerValidate } from "../../src/ledger/operations.ts";
import { compareLedgers } from "../../src/ledger/parity.ts";
import { renderLedger, renderParity } from "../../src/ledger/render.ts";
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
  assert.deepEqual(issues.map((issue) => issue.feature), ["file", "line", "column", "offset", "copy"]);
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
  assert.deepEqual(diffValues([{ size: { width: 1, height: 2 } }], [{ size: { height: 2, width: 1 } }]), []);
  assert.deepEqual(diffValues([{ name: "Width", value: "1px" }], [{ name: "Width", value: "2px" }]), [{ path: "/Width/value", before: "1px", after: "2px" }]);
});

test("the order of plain values counts", () => {
  assert.deepEqual(diffValues({ size: [800, 600] }, { size: [600, 800] }), [{ path: "/size", before: [800, 600], after: [600, 800] }]);
  assert.deepEqual(diffValues([true, false], [false, true]), [{ path: "", before: [true, false], after: [false, true] }]);
  assert.deepEqual(diffValues([1, { b: 1, a: 2 }], [1, { a: 2, b: 1 }]), []);
  assert.deepEqual(diffValues(["a", "b"], ["b", "a"]), [{ path: "", before: ["a", "b"], after: ["b", "a"] }]);
  assert.deepEqual(diffValues(["a", "b", "b"], ["new", "a", "b"]), [{ path: "/b", before: "b" }, { path: "/new", after: "new" }]);
});

test("many equal rows are compared in one pass", async () => {
  const rows = Array.from({ length: 100_000 }, () => ({ options: { width: 1 } }));
  await quick(() => assert.deepEqual(diffValues(rows, [...rows]), []));
});

test("text from an application cannot become markup", () => {
  const text = renderLedger(parse(ledger([feature("x", { title: "<img src=x> | [a](b)", evidence: [{ file: "a`b.js", note: "<script>" }] })])));
  assert.ok(!/<img|<script|\]\(b\)/.test(text.replaceAll("\\<", "").replaceAll("\\]", "")));
  assert.match(text, /`` a`b\.js ``/);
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

const quick = async (run: () => unknown): Promise<void> => {
  const start = performance.now();
  await run();
  assert.ok(performance.now() - start < 4000, `took ${Math.round(performance.now() - start)} ms`);
};

test("keys are redacted before Markdown escaping can hide them", async (t) => {
  const root = await tempDir(t);
  const key = `sk_${"live"}_${"a1B2c3D4".repeat(3)}`;
  await writeTree(root, { "ledger.json": JSON.stringify(ledger([feature("a", { title: `Uses ${key}` })])), "other.json": JSON.stringify(ledger([])) });
  const at = (name: string): string => path.join(root, name);
  await ledgerRender.run({ ledger: at("ledger.json"), output: at("ledger.md") }, context);
  await ledgerParity.run({ reference: at("ledger.json"), target: at("other.json"), markdown: at("parity.md") }, context);
  for (const name of ["ledger.md", "parity.md"]) {
    const text = await readFile(at(name), "utf8");
    assert.ok(!text.includes("a1B2c3D4"), name);
    assert.match(text, /redacted/);
  }
});

test("redaction cannot open a code span, and a value that is secret next to its name is hidden", async (t) => {
  const root = await tempDir(t);
  const measures = [{ name: "password", value: "secret: x<img src=x>" }, { name: "api_key", value: "Zq8xW2mN5pL0" }, { name: "Width", value: "320 px" }];
  await writeTree(root, { "ledger.json": JSON.stringify(ledger([feature("a", { measures })])) });
  await ledgerRender.run({ ledger: path.join(root, "ledger.json"), output: path.join(root, "ledger.md") }, context);
  const text = await readFile(path.join(root, "ledger.md"), "utf8");
  assert.doesNotMatch(text.replace(/`[^`\n]*`/g, ""), /</);
  assert.ok(!text.includes("Zq8xW2mN5pL0"));
  assert.match(text, /`320 px`/);
});

test("secrets behind long gaps or next to a measure's name are hidden everywhere", async (t) => {
  const root = await tempDir(t);
  const make = (secret: string) => JSON.stringify(ledger([feature("a", { description: `password:${" ".repeat(12)}${secret}`, measures: [{ name: `password${" ".repeat(9)}`, value: secret }, { name: "Width", value: secret.slice(-1) }] })]));
  await writeTree(root, { "old.json": make("hunter2hunter2"), "new.json": make("hunter3hunter3") });
  const at = (name: string): string => path.join(root, name);
  await ledgerRender.run({ ledger: at("old.json"), output: at("old.md") }, context);
  assert.doesNotMatch(await readFile(at("old.md"), "utf8"), /hunter/);
  const { data, limitations } = await ledgerDiff.run({ before: at("old.json"), after: at("new.json"), evidence: false }, context);
  assert.doesNotMatch(JSON.stringify(data), /hunter/);
  const { changed } = data as { changed: { changes: { path: string }[] }[] };
  assert.deepEqual(changed.map((item) => item.changes.map((change) => change.path)), [["/measures/Width/value"]]);
  assert.match(limitations.join(), /^1 features also changed/);
});

test("application text cannot become HTML, structure or links", () => {
  const text = renderLedger(parse(ledger([feature("x", { evidence: [{ file: "a``<img src=x onerror=alert(1)>``b.js" }] })])));
  assert.match(text, /``` a``<img src=x onerror=alert\(1\)>``b\.js ```/);
  for (const [given, shown] of [["~~~", "\\~\\~\\~"], ["# h", "\\# h"], ["> q", "\\> q"], ["- i", "\\- i"], ["+ i", "\\+ i"], ["12. i", "12\\. i"], ["1) i", "1\\) i"], ["===", "\\==="], ["a ~b~", "a \\~b\\~"]] as const) {
    assert.ok(renderLedger(parse(ledger([feature("x", { description: given })]))).includes(`\n${shown}\n`), given);
  }
  const links = renderLedger(parse(ledger([feature("x", { title: "See http://a.test", description: "Or HTTPS://b.test and www.c.test", evidence: [{ file: "www.d/e.js" }] })])));
  assert.ok(!/https?:\/\/|www\.[abc]/i.test(links));
  assert.match(links, /`www\.d\/e\.js`/);
});

test("checks positions in every referenced file", async () => {
  const source = memorySource({ "a.ts": "one\n", "b.bin": "\0\0\0\0", "main.js": "one\n" });
  const check = (evidence: FeatureInput["evidence"]) => checkAgainstSource(parse(ledger([feature("a", { evidence })])), source);
  assert.equal((await check([{ file: "a.ts", line: 9 }])).length, 1);
  assert.equal((await check([{ file: "a.ts", offset: 4 }])).length, 1);
  assert.equal((await check([{ file: "main.js", line: 1, offset: 99 }])).length, 1);
  assert.equal((await check([{ file: "main.js", column: 2 }])).length, 1);
  assert.equal((await check([{ file: "b.bin", line: 1 }])).length, 1);
  assert.equal((await check([{ file: "b.bin", offset: 4 }])).length, 1);
  assert.deepEqual(await check([{ file: "b.bin", offset: 3 }, { file: "a.ts", line: 1, column: 4 }]), []);
});

test("finds copies in scripts without spaces and behind escapes, and says what was not searched", async () => {
  const chinese = "您的笔记会安全地保存在保险库中";
  const japanese = "ノートは安全な金庫に保存されます";
  const thai = "บันทึกของคุณปลอดภัย";
  const source = memorySource({ "a.js": `x("${chinese}");y("${japanese}");z("${thai}")`, "b.js": "say('don\\'t close the window while we save it')", "c.ts": "one", "d.png": "two" });
  const limitations: string[] = [];
  const features = [chinese, japanese, thai, "Don't close the window while we save it."].map((description, index) => feature(`f${index}`, { description, evidence: [] }));
  const issues = await checkAgainstSource(parse(ledger(features)), source, 8, limitations);
  assert.deepEqual(issues.map((issue) => issue.feature).sort(), ["f0", "f1", "f2", "f3"]);
  assert.match(limitations.join("\n"), /not searched for in 2 files.*c\.ts, d\.png/);
  assert.match(limitations.join("\n"), /without spaces between words/);
});

test("finds copies written with escapes and character references", async () => {
  const cases: [string, string, string][] = [
    ["a.js", String.raw`x("Suas notas n\xE3o est\xE3o dispon\u00edveis agora neste computador antigo")`, "Suas notas não estão disponíveis agora neste computador antigo"],
    ["a.json", String.raw`{"a":"\u6211\u4eec\u4f1a\u4fdd\u5b58\u60a8\u7684\u7b14\u8bb0"}`, "我们会保存您的笔记"],
    ["a.js", String.raw`x("Please keep\nyour notes\nsafe in\nthis\u{20}old vault")`, "Please keep your notes safe in this old vault"],
    ["a.html", "<p>We don&#39;t keep the n&atilde;o&nbsp;notes in this vault &toString;</p>", "We don’t keep the não notes in this vault"],
    ["a.md", "We don’t keep any old notes in this vault", "We don't keep any old notes in this vault"],
  ];
  for (const [file, text, description] of cases) {
    const limitations: string[] = [];
    const issues = await checkAgainstSource(parse(ledger([feature("a", { description, evidence: [] })])), memorySource({ [file]: text }), 8, limitations);
    assert.equal(issues.length, 1, text);
    assert.match(limitations.join("\n"), /when tags stand between its words/);
    assert.equal(/not decoded.*&toString;/.test(limitations.join("\n")), file === "a.html");
  }
});

test("decoding stays fast and small on hostile text, and works across pieces", async () => {
  const copied = "Suas notas não estão disponíveis agora neste computador antigo";
  const written = String.raw`"Suas notas n\xE3o est\xE3o dispon\u00edveis agora neste computador antigo"`;
  const start = performance.now();
  for (const source of [
    memorySource({ "a.txt": `a${"\u0301\u0316".repeat(500_000)}`, "b.js": written }),
    memorySource({ "a.js": `${"\\a".repeat(8_000_000)} ${written}` }),
    // The passage starts in one piece and ends in the next, wherever the cut falls.
    memorySource({ "a.js": `${"x ".repeat(524_288 - 20)}${written}` }),
    memorySource({ "a.js": `${"x ".repeat(524_288 - 6)}${written}` }),
  ]) {
    const issues = await checkAgainstSource(parse(ledger([feature("a", { description: copied, evidence: [] })])), source);
    assert.equal(issues.length, 1);
  }
  assert.ok(performance.now() - start < 30_000);
});

test("says when the build was not verified", async (t) => {
  const dir = await tempDir(t);
  const archive = packAsar({ "main.js": "one\n" });
  await writeTree(dir, { "app/resources/app.asar": archive, "app/other.bin": "x" });
  const sha256 = createHash("sha256").update(archive).digest("hex");
  const run = async (artifacts: { file: string; sha256?: string }[], against = "app") => {
    await writeTree(dir, { "ledger.json": JSON.stringify(ledger([feature("a")], { subject: { name: "Demo Notes", version: "1.0.0", artifacts } })) });
    const result = await ledgerValidate.run({ ledger: path.join(dir, "ledger.json"), against: path.join(dir, against) }, context);
    return { issues: (result.data as { issues: Issue[] }).issues, limitations: result.limitations.join("\n") };
  };
  const other = createHash("sha256").update("x").digest("hex");
  assert.match((await run([])).limitations, /build was not verified/);
  assert.match((await run([{ file: "resources/app.asar" }])).limitations, /build was not verified/);
  assert.match((await run([{ file: "other.bin", sha256: other }])).limitations, /build was not verified/);
  assert.doesNotMatch((await run([{ file: "resources/app.asar", sha256 }])).limitations, /build was not verified/);
  const directory = await run([{ file: "resources", sha256 }]);
  assert.match(directory.issues.map((issue) => `${issue.severity}: ${issue.message}`).join(), /warning: .*not checked/);

  const streams = t.mock.method(fs, "createReadStream");
  syncBuiltinESMExports();
  t.after(() => {
    streams.mock.restore();
    syncBuiltinESMExports();
  });
  assert.deepEqual((await run(Array.from({ length: 5 }, () => ({ file: "resources/app.asar", sha256 })))).issues, []);
  assert.equal(streams.mock.callCount(), 1);
});

test("a file that cannot be read is a limitation, not a failure", async () => {
  const source = memorySource({ "big.js": "", "main.js": "one\n" });
  const read = source.read;
  source.read = async (name) => {
    if (name === "big.js") throw new RevError("too_large", "big.js is larger than the limit.");
    return read(name);
  };
  source.readText = async (name) => (await source.read(name)).toString("utf8");
  const limitations: string[] = [];
  const issues = await checkAgainstSource(parse(ledger([feature("a", { description: "one two three four five six seven eight nine", evidence: [{ file: "main.js", line: 9 }] })])), source, 8, limitations);
  assert.equal(issues.length, 1);
  assert.match(limitations.join("\n"), /could not be read.*big\.js/);
});

test("the schema limits how much a ledger can hold", () => {
  const many = <T>(length: number, make: (index: number) => T): T[] => Array.from({ length }, (_, index) => make(index));
  const fails = (input: LedgerInput): boolean => !ledgerSchema.safeParse(input).success;
  assert.ok(fails(ledger([], { areas: many(501, (index) => ({ id: `a${index}`, name: "A" })) })));
  assert.ok(fails(ledger(many(20_001, (index) => feature(`f${index}`)))));
  assert.ok(fails(ledger([], { subject: { name: "D", version: "1", artifacts: many(201, () => ({ file: "a" })) } })));
});

test("limits the words that are searched for copies", async () => {
  const features = Array.from({ length: 700 }, (_, index) => feature(`f${index}`, { description: "a ".repeat(750), evidence: [] }));
  const limitations: string[] = [];
  await checkAgainstSource(parse(ledger(features)), memorySource({ "main.js": "one" }), 8, limitations);
  assert.match(limitations.join("\n"), /first 500000 words/);
});

test("title suggestions stop when very many titles share words", () => {
  // 60 one-letter words per title; each word is in about 75 titles, so nearly every pair has one in common.
  const titles = Array.from({ length: 1500 }, (_, title) => Array.from({ length: 60 }, (_, word) => String.fromCodePoint(0x4e00 + ((title * 7919 + word * word * 31 + word * title) % 1200))).join(" "));
  const make = (prefix: string, list: readonly string[]) => parse(ledger(list.map((title, index) => feature(`${prefix}.${index}`, { title }))));
  const suggestions = (list: readonly string[]): string => {
    const limitations: string[] = [];
    compareLedgers(make("a", list), make("b", list), limitations);
    return limitations.join();
  };
  assert.match(suggestions(titles), /stop part of the way/);
  assert.equal(suggestions(["Save a note", "Save a folder"]), "");
});

test("large ledgers take linear time", async () => {
  const base = parse(ledger([feature("a")]));
  const [one] = base.features;
  assert.ok(one);
  const many = (length: number, extra: (index: number) => object) => ({ ...base, features: Array.from({ length }, (_, index) => ({ ...one, id: `f${index}`, title: `t${index}`, ...extra(index) })) });
  await quick(() => checkLedger(many(100_000, () => ({}))));
  await quick(() => compareLedgers(base, many(40_000, () => ({ matches: ["a"] }))));
  await quick(() => compareLedgers(many(20_000, () => ({})), many(20_000, (index) => ({ id: `g${index}`, title: `u${index}` }))));
  const limitations: string[] = [];
  await quick(() => compareLedgers(many(20_000, () => ({ title: "same words" })), many(20_000, (index) => ({ id: `g${index}`, title: "same words" })), limitations));
  assert.match(limitations.join(), /suggestions/);
});

test("very long lists of issues and changes do not overflow, and the report is cut", async (t) => {
  const root = await tempDir(t);
  const evidence = Array.from({ length: 200_000 }, () => ({ file: "gone" }));
  await writeTree(root, { "app.asar": packAsar({ "main.js": "one\n" }), "ledger.json": JSON.stringify(ledger([feature("a", { evidence })])) });
  const result = await ledgerValidate.run({ ledger: path.join(root, "ledger.json"), against: path.join(root, "app.asar") }, context);
  const data = result.data as { valid: boolean; issues: Issue[] };
  assert.deepEqual([data.valid, data.issues.length], [false, 1000]);
  assert.match(result.limitations.join("\n"), /200000 issues/);
  const lines = Array.from({ length: 200_000 }, (_, index) => `l${index}`);
  assert.equal(diffValues({ x: { lines } }, { x: { lines: [] } }).length, 200_000);
});

test("refuses to render or compare a ledger with broken ids", async (t) => {
  const root = await tempDir(t);
  await writeTree(root, {
    "good.json": JSON.stringify(ledger([feature("a")])),
    "twice.json": JSON.stringify(ledger([feature("a"), feature("a")])),
    "areas.json": JSON.stringify(ledger([], { areas: [{ id: "notes", name: "A" }, { id: "notes", name: "B" }] })),
    "lost.json": JSON.stringify(ledger([feature("a", { area: "nowhere" })])),
  });
  const at = (name: string): string => path.join(root, name);
  const refused = { code: "bad_ledger", message: /ledger\.validate/ };
  for (const name of ["twice.json", "areas.json", "lost.json"]) {
    await assert.rejects(ledgerRender.run({ ledger: at(name), output: at("x.md") }, context), refused);
    await assert.rejects(ledgerParity.run({ reference: at("good.json"), target: at(name) }, context), refused);
    await assert.rejects(ledgerDiff.run({ before: at(name), after: at("good.json") }, context), refused);
  }
});

test("coverage rounds down, and nothing to cover is not full coverage", () => {
  const many = (length: number) => parse(ledger(Array.from({ length }, (_, index) => feature(`f${index}`))));
  assert.equal(compareLedgers(many(2000), many(1999)).coverage, 99.9);
  assert.equal(compareLedgers(many(3), many(2)).coverage, 66.6);
  const empty = compareLedgers(many(0), many(1));
  assert.equal(empty.coverage, null);
  assert.match(renderParity(empty), /Nothing to cover/);
});
