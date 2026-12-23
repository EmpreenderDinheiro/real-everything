import assert from "node:assert/strict";
import { test } from "node:test";
import { UNRESTRICTED } from "../../src/core/policy.ts";
import { colorFromFunction, colorFromWord } from "../../src/design/colors.ts";
import { designTokens, measure, styleBlocks } from "../../src/design/tokens.ts";
import { tempDir, writeTree } from "../support/fixtures.ts";

async function tokens(t: Parameters<typeof tempDir>[0], files: Record<string, string>): Promise<{ data: any; limitations: string[] }> {
  const root = await writeTree(await tempDir(t), files);
  return (await designTokens.run({ target: root }, { policy: UNRESTRICTED })) as { data: any; limitations: string[] };
}

const values = (rows: any[]): string[] => rows.map((row) => row.value);

const CSS = `
:root { --brand: #3366FF; --accent: var(--brand); --space: 0.25rem; --fast: 150ms; --ease: cubic-bezier(0.2, 0, 0, 1); --lift: 0 1px 2px rgb(0 0 0 / 0.2); --body: "Demo Sans", sans-serif; --tw-ring: #000; }
.dark { --brand: hsl(0 100% 50%); }
[data-theme="paper"] { --brand: oklch(0.9 0.02  90); }
@media (prefers-color-scheme: dark) { :root { --brand: black } }
.card_title_a1b2c { color: var(--accent); background: red; padding: calc(var(--space) * 4) 1rem; margin: 0 auto; border-radius: 8px; box-shadow: var(--lift); z-index: 10; font: 600 14px/1.5 var(--body); transition: opacity var(--fast) var(--ease) 1s; animation-name: red; content: "secret sentence" }
.dark .card { color: var(--accent); }
@keyframes spin { to { transform: rotate(1turn) } }
@media (min-width: 40rem) { a { gap: 2px } }
@media (width >= 900px) { a { letter-spacing: -0.01em } }
@container side (min-width: 20rem) { a { line-height: 20px } }
`;

test("measures themes and resolved properties", async (t) => {
  const { data } = await tokens(t, { "app.css": CSS, "index.html": "<html>\n<style>\n:root{--page:#fff}\n</style></html>", "node_modules/x/x.css": "a{color:lime}" });
  const property = (scope: string, name: string) => data.customProperties.find((p: any) => p.scope === scope && p.name === name);
  assert.equal(property(":root", "--accent").value, "#3366FF");
  assert.equal(property(":root", "--accent").kind, "color");
  assert.deepEqual(["--fast", "--ease", "--lift", "--body", "--space"].map((name) => property(":root", name).kind), ["duration", "easing", "shadow", "font", "length"]);
  assert.ok(property(".dark", "--brand") && property("[data-theme=paper]", "--brand") && property("prefers-color-scheme: dark :root", "--brand"));
  assert.equal(property(":root", "--page").evidence.line, 3);
  assert.ok(!data.customProperties.some((p: any) => p.name.startsWith("--tw-")));
  const color = (value: string) => data.colors.find((c: any) => c.value === value);
  assert.equal(color("#3366ff").count, 1);
  assert.equal(color("#ff0000").count, 2, "the dark rule resolves the accent in its own theme, and red is named");
  assert.deepEqual(color("#3366ff").properties, [{ property: "color", count: 1 }]);
  assert.ok(color("oklch(0.9 0.02 90)"));
  assert.ok(!color("#00ff00"));
  assert.deepEqual(values(data.spacing).sort(), ["0px", "16px", "2px"]);
  assert.deepEqual(values(data.radii), ["8px"]);
  assert.deepEqual(values(data.zIndex), ["10"]);
  assert.deepEqual(values(data.typography.sizes), ["14px"]);
  assert.deepEqual(values(data.typography.weights), ["600"]);
  assert.deepEqual(values(data.typography.families), ["Demo Sans, sans-serif"]);
  assert.deepEqual(values(data.motion.durations), ["150ms"]);
  assert.deepEqual(values(data.motion.easings), ["cubic-bezier(0.2,0,0,1)"]);
  assert.deepEqual(data.motion.keyframes.map((k: any) => k.name), ["spin"]);
  assert.deepEqual(data.breakpoints.map((b: any) => b.px).sort(), [640, 900]);
  assert.equal(data.containerQueries.length, 1);
  assert.ok(!JSON.stringify(data).includes("secret sentence"));
});

test("var cycles, exponential chains, broken CSS and prototype names end", async (t) => {
  const chain = Array.from({ length: 40 }, (_, i) => `--v${i}: var(--v${i + 1}) var(--v${i + 1});`).join("");
  const { data, limitations } = await tokens(t, {
    "a.css": `:root{--a:var(--b);--b:var(--a);--self:var(--self);${chain}--v40:1px;--__proto__:1px;--constructor:var(--__proto__)} p{margin:var(--a);z-index:var(--missing);width:var(--constructor)}`,
    "bad.css": "a { color: red; /* never closed",
    "bad2.css": "}}} {",
  });
  assert.equal(data.customProperties.find((p: any) => p.name === "--a").value, "var(--b)");
  assert.equal(data.customProperties.find((p: any) => p.name === "--constructor").value, "1px");
  assert.equal(data.files.filter((f: any) => f.status === "parse_error").length, 2);
  assert.ok(limitations.some((line) => line.includes("cycle")));
});

test("fifty thousand rules and long runs in reasonable time", async (t) => {
  const run = (character: string) => character.repeat(400_000);
  const rules = Array.from({ length: 50_000 }, (_, i) => `.r${i}{color:var(--c);padding:var(--s) ${i % 9}px}`).join("\n");
  const started = Date.now();
  const { data } = await tokens(t, {
    "big.css": `:root{--c:#123456;--s:4px}${rules}`,
    "runs.css": `._a${run("_aaaaa")}!{margin:1px} :root{--n:${run("1")}x;--u:${run("url(")};--q:${run('\\"')}} @media (min-width: ${run("1.")}px){a{z-index:1}} a{width:${run("9")}}`,
    "page.html": `${"<style></style>".repeat(20_000)}${run("<style ")}`,
  });
  assert.equal(data.colors[0].count, 50_000);
  assert.ok(Date.now() - started < 30_000);
});

test("value readers", () => {
  assert.deepEqual([measure("1.5rem"), measure("0"), measure("auto"), measure("calc(0.25rem * 3)"), measure("calc(100% - 4px)")], ["24px", "0px", null, "12px", "calc(100% - 4px)"]);
  assert.equal(colorFromWord("#ABC", false), "#aabbcc");
  assert.equal(colorFromWord("red", false), null);
  assert.equal(colorFromWord("constructor", true), null);
  assert.equal(colorFromFunction("rgba", "255, 0, 0, 0.5"), "#ff000080");
  assert.deepEqual(styleBlocks("<p></p>\n<style media=x>a{}</style><style>b{}"), [{ css: "a{}", line: 2 }, { css: "b{}", line: 2 }]);
});

test("var() sees its own rule, then its theme, then :root, and guesses nothing else", async (t) => {
  const { data, limitations } = await tokens(t, {
    "a.css": `
      .a { --s: 4px; padding: var(--s) } .b { --s: 8px; padding: var(--s) }
      .c { --only: 3px } .d { margin: var(--only) }
      :root, .light { --gap: 10px } :root, [data-theme=light] { --rad: 6px }
      @media (prefers-reduced-motion: reduce) { :root { --gap: 1px } }
      @media (max-width: 600px) { :root { --gap: 2px } .m { row-gap: var(--gap) } }
      @media print { :root { --rad: 1px } }
      html:not(.dark) { --z: 1 } .dark { --z: 2 }
      .e { gap: var(--gap); border-radius: var(--rad); z-index: var(--z) }
      @media (prefers-color-scheme: dark) { :root { --lh: 30px } .f { line-height: var(--lh) } }
      :root { --lh: 20px }
    `,
  });
  const uses = (rows: any[]) => Object.fromEntries(rows.map((row) => [row.value, row.count]));
  assert.deepEqual(uses(data.spacing), { "4px": 1, "8px": 1, "2px": 1, "10px": 1 });
  assert.deepEqual(uses(data.radii), { "6px": 1 });
  assert.deepEqual(uses(data.zIndex), { "1": 1 });
  assert.deepEqual(uses(data.typography.lineHeights), { "30px": 1 });
  assert.ok(limitations.some((line) => line.startsWith("1 declarations use a var()")));
  assert.ok(data.customProperties.some((p: any) => p.scope === ":root @media (max-width: 600px)" && p.value === "2px"));
});

test("only values the page uses are measured", async (t) => {
  const { data } = await tokens(t, {
    "a.css": `
      .a { color: color-mix(in srgb, red 50%, blue); background: hsl(0.5turn 100% 50%) }
      .b { width: 1px; margin: calc(1.2.3px * 2) }
      @font-face { font-family: "Demo Face"; font-weight: 900; font-size: 99px }
      @property --p { syntax: "<length>"; initial-value: 7px; inherits: false }
      .c { --tw-duration: 300ms; transition-duration: 300ms } .d { --tw-duration: 70ms }
      .e { --tw-shadow: 0 1px 2px #000; box-shadow: var(--tw-shadow) }
      @media (400px <= width <= 900px) { a { z-index: 1 } }
    `,
  });
  assert.deepEqual(data.colors.map((c: any) => c.value).sort(), ["#000000", "#00ffff"]);
  assert.ok(!JSON.stringify(data).includes("NaN"));
  assert.deepEqual(values(data.typography.families), []);
  assert.deepEqual(values(data.typography.sizes), []);
  assert.deepEqual(data.motion.durations.map((d: any) => [d.value, d.count]).sort(), [["300ms", 1], ["70ms", 1]]);
  assert.deepEqual(data.shadows.map((r: any) => r.count), [1]);
  assert.deepEqual(data.breakpoints.map((b: any) => [b.query, b.px]).sort(), [["width <= 900px", 900], ["width >= 400px", 400]]);
});

test("initial unsets a name, so the fallback is used", async (t) => {
  const { data } = await tokens(t, {
    "a.css": `
      *, ::before { --tw-duration: initial; --tw-ease: initial; --track: initial }
      :root { --gone: initial; --d: 9px }
      .a { transition-duration: var(--tw-duration, 150ms); transition-timing-function: var(--tw-ease, linear); letter-spacing: var(--track, 2px) }
      .b { --d: initial; margin: var(--d, 3px) }
    `,
  });
  assert.deepEqual([values(data.motion.durations), values(data.motion.easings), values(data.typography.letterSpacing), values(data.spacing)], [["150ms"], ["linear"], ["2px"], ["3px"]]);
  assert.ok(!data.customProperties.some((p: any) => p.value === "initial"));
});

test("a light theme attribute does not replace the base, only completes it", async (t) => {
  const { data } = await tokens(t, { "a.css": ":root{--c:#000}[data-theme=light]{--c:#fff;--only:#f00}.a{color:var(--c)}.b{background:var(--only)}" });
  assert.deepEqual(data.colors.filter((c: any) => c.count > 0).map((c: any) => c.value).sort(), ["#000000", "#ff0000"]);
  assert.ok(data.customProperties.some((p: any) => p.scope === "[data-theme=light]" && p.value === "#fff"));
});

test("nested rules, negated supports and wrapped theme selectors", async (t) => {
  const { data } = await tokens(t, {
    "a.css": `
      .dark { --c: #000; .card { color: var(--c) } }
      .a { --s: 4px; @media (min-width: 10px) { padding: var(--s) } & .in { margin: var(--s) } }
      :root { --g: 1px } @supports not (color: red) { :root { --g: 2px } } .g { gap: var(--g) }
      :where(:root) { --w: #111 } .dark:root { --w: #222 } :where(.dark) { --x: #333 }
    `,
  });
  assert.deepEqual(data.spacing.map((r: any) => [r.value, r.count]).sort(), [["1px", 1], ["4px", 2]]);
  assert.equal(data.colors.find((c: any) => c.value === "#000000").count, 1);
  const scope = (value: string) => data.customProperties.find((p: any) => p.value === value).scope;
  assert.deepEqual([scope("#111"), scope("#222"), scope("#333")], [":root", ".dark", ".dark"]);
});

test("many small rules inside one long selector list are read once", async (t) => {
  const list = Array.from({ length: 20_000 }, (_, index) => `.c${index}`).join(",");
  const started = Date.now();
  const { data } = await tokens(t, { "a.css": `${list}{${".x{--a:1px;padding:var(--a)}".repeat(1000)}}` });
  assert.ok(Date.now() - started < 8000, `${Date.now() - started} ms`);
  assert.equal(data.spacing[0].count, 1000);
});

test("mixed selector lists, & on the root, unset and inherit", async (t) => {
  const { data } = await tokens(t, {
    "a.css": `
      :root { --c: #000; --u: 9px; --i: 9px; &.dark { --only: #222 } }
      .dark { --c: #111 }
      .card, .dark .card { color: var(--c) }
      .dark .b { background: var(--only) }
      .u { --u: unset; margin: var(--u, 3px) }
      .i { --i: inherit; padding: var(--i, 5px); gap: inherit; font-weight: unset }
    `,
  });
  assert.equal(data.colors.find((c: any) => c.value === "#000000").count, 1);
  assert.equal(data.colors.find((c: any) => c.value === "#222222").count, 1);
  assert.equal(data.customProperties.find((p: any) => p.name === "--only").scope, ".dark");
  assert.deepEqual([values(data.spacing), values(data.typography.weights)], [["3px"], []]);
  assert.ok(!data.customProperties.some((p: any) => /^(?:unset|inherit)$/.test(p.value)));
});

test("outer themes are combined once, not for every inner rule", async (t) => {
  const level = `${Array.from({ length: 32 }, (_, index) => `&[data-theme=t${index}]`).join(",")}{`;
  const css = `${level.replaceAll("&", "")}${level.repeat(30)}${".x{padding:1px}".repeat(8000)}${"}".repeat(31)}`;
  const started = Date.now();
  const { data } = await tokens(t, { "a.css": css });
  assert.ok(Date.now() - started < 8000, `${Date.now() - started} ms`);
  assert.equal(data.spacing[0].count, 8000);
});

test("deeply nested conditions are cut and shared", async (t) => {
  const open = `@media (min-width: ${"9".repeat(190)}px){`;
  const css = `${open.repeat(1000)}${":root{--a:1px;padding:var(--a)}".repeat(3000)}${"}".repeat(1000)}`;
  const started = Date.now();
  const { data } = await tokens(t, { "a.css": css });
  assert.ok(Date.now() - started < 8000, `${Date.now() - started} ms`);
  assert.equal(data.spacing[0].count, 3000);
  const nested = await tokens(t, { "a.css": `${Array.from({ length: 20 }, (_, i) => `@media p${i}{`).join("")}:root{--b:2px}${"}".repeat(20)}` });
  const scope = nested.data.customProperties[0].scope;
  assert.ok(scope.includes("p7") && !scope.includes("p8") && scope.endsWith("…"), scope);
});

const themeList = Array.from({ length: 32 }, (_, index) => `[data-theme=t${index}]`).join(",");

test("a list of themes does not copy long conditions into every declaration", async (t) => {
  const open = `@media (min-width: ${"9".repeat(190)}px){`;
  const css = `${open.repeat(8)}${themeList}{${"&{--a:1px}".repeat(8000)}}${"}".repeat(8)}`;
  const started = Date.now();
  const { data } = await tokens(t, { "a.css": css });
  assert.ok(Date.now() - started < 8000, `${Date.now() - started} ms`);
  assert.equal(data.customProperties.length, 32);
  assert.equal(data.customProperties[0].count, 8000);
});

test("theme copies and custom property rows are limited, and say so", async (t) => {
  const css = `${themeList}{${Array.from({ length: 20_000 }, (_, index) => `--n${index}:#000`).join(";")}}`;
  const { data, limitations } = await tokens(t, { "a.css": css });
  assert.equal(data.customProperties.length, 10_000);
  assert.equal(data.colors[0].definitions, 10_000);
  assert.ok(limitations.some((line) => line.includes("stops at 10000 rows")));
  assert.ok(limitations.some((line) => line.includes("first theme only")));
});

test("long conditions that differ only at the end stay apart", async (t) => {
  const open = `@media (min-width: ${"9".repeat(190)}px){`.repeat(2);
  const block = (last: string, body: string) => `${open}@media ${last}{${body}}}}`;
  const { data } = await tokens(t, { "a.css": `${block("p1", ":root{--c:#111}")}${block("p2", ":root{--c:#222}")}${block("p1", ".a{color:var(--c)}")}` });
  assert.equal(data.colors.find((c: any) => c.value === "#111111").count, 1);
  assert.equal(data.colors.find((c: any) => c.value === "#222222").count, 0);
});

test("conditions that differ after a long start or at a deep level stay apart", async (t) => {
  const long = `(min-width: ${"9".repeat(300)}px)`;
  const deep = "@media (min-width: 1px){".repeat(8);
  const block = (value: string) => `{:root{--g:${value}}.a{gap:var(--g)}}`;
  const [cut, nested] = await Promise.all([
    tokens(t, { "a.css": `@media ${long} and (p1)${block("1px")}@media ${long} and (p2)${block("2px")}` }),
    tokens(t, { "a.css": `${deep}@media (p1)${block("1px")}@media (p2){@media (p3)${block("2px")}@media (p4)${block("3px")}}${"}".repeat(8)}` }),
  ]);
  const gaps = (data: any) => JSON.stringify(data).match(/"value":"[123]px","count":\d+/g)?.sort();
  assert.deepEqual(gaps(cut.data), ['"value":"1px","count":1', '"value":"2px","count":1']);
  assert.deepEqual(gaps(nested.data), ['"value":"1px","count":1', '"value":"2px","count":1', '"value":"3px","count":1']);
});

test("chains that lead nowhere are given up, for one value and for all of them", async (t) => {
  const filler = " a".repeat(1900);
  const chain = Array.from({ length: 12 }, (_, index) => `--c${index}:var(--c${index + 1},var(--c${index + 1}))${filler}`).join(";");
  const css = (rules: number) => `:root{${chain};--ok:4px}${".a{--z:1;gap:var(--c0)}".repeat(rules)}.b{gap:var(--ok)}`;
  const started = Date.now();
  const { data, limitations } = await tokens(t, { "a.css": css(1500) });
  assert.ok(Date.now() - started < 15_000, `${Date.now() - started} ms`);
  assert.ok(limitations.some((line) => /^15\d\d declarations have a value .* too long to follow/.test(line)));
  assert.match(JSON.stringify(data), /"value":"4px","count":1/);
});

test("a value given up at a limit is counted, and its fallback is not taken for it", async (t) => {
  const chain = (length: number, end: string, extra = "") => `${Array.from({ length }, (_, index) => `--c${index}:var(--c${index + 1}${extra})`).join(";")};--c${length}:${end}`;
  const long = Array.from({ length: 14 }, (_, index) => `0 ${index}px ${index}px 1px rgb(0 0 0 / 0.${index + 10})`).join(",");
  const cases = [
    `:root{${chain(8, "4px", `,${" a".repeat(1900)}`)}}.a{gap:var(--c0,9px)}`,
    `:root{${chain(40, "4px")}}.a{gap:var(--c0,9px)}`,
    `:root{--s:${long}}.a{box-shadow:var(--s, 0 0 9px red)}`,
    `:root{${chain(40, "4px")}}.a{padding:var(--c0) var(--tw-p)}`,
  ];
  const results = await Promise.all(cases.map((css) => tokens(t, { "a.css": css })));
  for (const { data, limitations } of results) {
    assert.deepEqual([...data.spacing, ...data.shadows], []);
    assert.ok(limitations.some((line) => line.includes("too long to follow")));
    assert.ok(!limitations.some((line) => line.includes("with no value in their rule")));
  }
  // A missing name and a cycle do take the fallback.
  const { data, limitations } = await tokens(t, { "a.css": ":root{--x:var(--y);--y:var(--x)}.a{gap:var(--x,9px)}.b{gap:var(--none,9px)}" });
  assert.equal(data.spacing.find((row: any) => row.value === "9px").count, 2);
  assert.ok(!limitations.some((line) => line.includes("too long to follow")));
});

test("inherited values and cycles do not lend their fallbacks", async (t) => {
  const css = `
    .a{--x:inherit;--b:var(--x);gap:var(--b,1px)}
    :root{--c:var(--d,2px);--d:var(--c)} .c{gap:var(--c,3px)} .d{gap:var(--d,3px)}
    :root{--e:var(--f,4px);--f:var(--g);--g:var(--f,5px)} .e{gap:var(--e)}
    :root{--h:var(--h,6px) var(--none,7px);--i:var(--h,8px)} .i{gap:var(--i)}`;
  const { data, limitations } = await tokens(t, { "a.css": css });
  assert.deepEqual(Object.fromEntries(data.spacing.map((row: any) => [row.value, row.count])), { "3px": 2, "4px": 1, "8px": 1 });
  assert.ok(limitations.some((line) => line.startsWith("1 declarations use a var()") && line.includes("inherited")));
});

test("a cycle is seen from its own definitions and past a missing name", async (t) => {
  const css = `
    :root{--c:var(--d,#123456);--d:var(--c);--h:var(--h,6px)}
    :root{--a:var(--b,5px);--b:var(--none) var(--a)} .a{gap:var(--a,9px)}
    :root{--k:var(--l,5px);--l:var(--m) var(--k,1px);--m:var(--l,2px)} .k{gap:var(--k,9px)}
    :root{--ok:1px;--z:var(--ok,var(--z))} .z{gap:var(--z)}`;
  const { data } = await tokens(t, { "a.css": css });
  assert.deepEqual(Object.fromEntries(data.spacing.map((row: any) => [row.value, row.count])), { "9px": 2, "1px": 1 });
  assert.deepEqual(data.colors, []);
  const rows = Object.fromEntries(data.customProperties.map((row: any) => [row.name, row.resolved]));
  assert.deepEqual(rows, { "--c": false, "--d": false, "--h": false, "--a": false, "--b": false, "--k": false, "--l": false, "--m": false, "--ok": true, "--z": true });
});
