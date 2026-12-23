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

test("measures themes, resolved properties and the scale", async (t) => {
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
  assert.equal(data.scale.radii.values[0].value, "8px");
  const sheet = data.files.find((f: any) => f.path === "app.css");
  assert.deepEqual([sheet.twInternals, sheet.cssModuleClasses], [1, 1]);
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
