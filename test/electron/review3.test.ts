/** Overrides after the fact, windows made elsewhere, and names that are handed on. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { analyseIpc } from "../../src/electron/ipc.ts";
import { analyseSurface } from "../../src/electron/surface.ts";
import { memorySource } from "../support/fixtures.ts";

const app = (main: string, extra: Record<string, string> = {}) =>
  memorySource({ "package.json": JSON.stringify({ main: "main.js" }), "main.js": main, ...extra });

const electron = 'const { BrowserWindow: W } = require("electron");\n';
const confidences = async (code: string) => (await analyseSurface(app(electron + code))).data.securityFindings.map((finding) => [finding.value, finding.confidence]);

test("does not confirm a preference that is replaced, or one that comes through let or var", async () => {
  const base = "const b = { webPreferences: { sandbox: false } };";
  const cases = [
    `${base} new W({ ...b, webPreferences: { sandbox: true } })`,
    `${base} new W({ ...b, ...c })`,
    `${base} new W({ ...b, ...(m ? { webPreferences: { sandbox: true } } : {}) })`,
    "let s = false; new W({ webPreferences: { sandbox: s } })",
    "var s = false; new W({ webPreferences: { sandbox: s } })",
  ];
  for (const code of cases) assert.ok((await confidences(code)).every(([, confidence]) => confidence === "inferred"), code);
  assert.deepEqual(await confidences(`${base} const c = { width: 1 }; new W({ ...b, ...c })`), [[false, "confirmed"]]);
});

test("counts a constant used only by window calls as written in place", async () => {
  assert.deepEqual(await confidences("const o = { webPreferences: { sandbox: false } }; new W(o); new W(o)"), [[false, "confirmed"]]);
  assert.deepEqual(await confidences("const p = { sandbox: false }; new W({ webPreferences: p }); new W({ webPreferences: p })"), [[false, "confirmed"]]);
});

test("a debounced callback is not a lazy initialiser, and logging changes nothing", async () => {
  const debounced = "const wait = (fn) => () => { setTimeout(() => fn(), 1) }; let s; var later = wait(() => { s = false }); new W({ webPreferences: { sandbox: s } })";
  const { data } = await analyseSurface(app(electron + debounced));
  assert.deepEqual(data.windows[0]?.options, { webPreferences: { sandbox: "(computed)" } });
  const logged = await analyseSurface(app(`${electron}const o = { width: 1 }; console.log(o); new W(o)`));
  assert.deepEqual(logged.data.windows[0]?.options, { width: 1 });
});

test("is uncertain about options a member was passed from, or a method was called on", async () => {
  for (const code of ["const c = { win: { webPreferences: { sandbox: false } } }; harden(c.win); new W(c.win)", "const o = { webPreferences: { sandbox: false } }; o.fix(); new W(o)"]) {
    const { data } = await analyseSurface(app(electron + code));
    assert.doesNotMatch(JSON.stringify(data.windows[0]?.options), /"sandbox":false/, code);
  }
});

test("keeps windows made by other functions unless the caller surely made its own", async () => {
  const cases = [
    'let w; function a() { w = new W({ width: 1 }) } function b() { if (!w) w = new W({ width: 2 }); w.setTitle("x") }',
    'let w; function a() { w = new W({ width: 1 }) } function show() { if (w) { w.setTitle("x"); return } w = new W({ width: 2 }) }',
    'let w = new W({ width: 1 }); function s() { w = new W({ width: 2 }) } s(); w.setTitle("x")',
  ];
  for (const code of cases) {
    const { data } = await analyseSurface(app(electron + code));
    assert.deepEqual(data.windows.map((window) => window.calls.map((call) => call.shared)), [[true], [true]], code);
  }
  const own = await analyseSurface(app(`${electron}let w; function a() { w = new W() } function b() { w = new W(); w.setTitle("x") }`));
  assert.deepEqual(own.data.windows.map((window) => window.calls.length), [0, 1]);
});

test("reads a split chunk that uses other electron APIs", async () => {
  const main = 'var e={298:e=>{e.exports=require("electron")}};function n(r){var a={exports:{}};return e[r].call(a.exports,a,a.exports,n),a.exports}';
  const chunk = 'exports.id=7,exports.ids=[7],exports.modules={7:(e,t,n)=>{const r=n(298);r.dialog.showOpenDialog({})}};';
  const { data } = await analyseSurface(app(main, { "7.js": chunk }));
  assert.deepEqual(data.dialogs.map((dialog) => dialog.method), ["showOpenDialog"]);
});

test("counts names taken as parameters or handed on by export getters", async () => {
  const code = 'const r = require("electron"); function reg({ ipcMain: m }) { m.handle("notes:x", f) } n.d(t, { W: () => r.BrowserWindow }); new q.W({});';
  const { limitations } = await analyseIpc(app(code));
  assert.ok(limitations.some((text) => /^2 uses of names such as/.test(text)), limitations.join("\n"));
});

test("constants that spread each other many times do not multiply the work", async () => {
  const levels = Array.from({ length: 9 }, (_, level) => `const a${level}={${`...a${level + 1},`.repeat(400)}};`).reverse().join("");
  const start = performance.now();
  const { data } = await analyseSurface(app(`${electron}const a9={x:1};${levels}new W({...a0,webPreferences:{sandbox:false}})`));
  assert.ok(performance.now() - start < 10_000);
  assert.deepEqual(data.securityFindings.map((finding) => finding.confidence), ["confirmed"]);
  const wide = `const b={${Array.from({ length: 3000 }, (_, key) => `k${key}:1`).join()}};${Array.from({ length: 3000 }, (_, index) => `const c${index}={...b};`).join("")}`;
  await analyseSurface(app(`${electron}${wide}new W({webPreferences:{sandbox:false},${Array.from({ length: 3000 }, (_, index) => `...c${index}`).join()}})`));
  assert.ok(performance.now() - start < 20_000);
});

test("a key that cannot be read may replace the preferences before it", async () => {
  const confidence = async (options: string) => (await analyseSurface(app(`${electron}new W(${options})`))).data.securityFindings.map((finding) => finding.confidence);
  assert.deepEqual(await confidence("{ webPreferences: { sandbox: false }, [k]: v }"), ["inferred"]);
  assert.deepEqual(await confidence('{ webPreferences: { sandbox: false }, ["width"]: 1 }'), ["confirmed"]);
  assert.deepEqual(await confidence('{ ["webPreferences"]: { sandbox: false } }'), ["confirmed"]);
});

test("a window that an inner function replaces is shared", async () => {
  const { data } = await analyseSurface(app(`${electron}(() => { let w = new W({ width: 1 }); function s() { w = new W({ width: 2 }) } s(); w.setTitle("x") })()`));
  assert.deepEqual(data.windows.map((window) => window.calls.map((call) => call.shared)), [[true], [true]]);
});

test("reads chunks assigned as one object, and counts ES module chunks that are left out", async () => {
  const main = 'var e={298:e=>{e.exports=require("electron")}};function n(r){var a={exports:{}};return e[r].call(a.exports,a,a.exports,n),a.exports}';
  const table = "{7:(e,t,n)=>{const r=n(298);r.dialog.showOpenDialog({})}}";
  const whole = await analyseSurface(app(main, { "7.js": `module.exports={ids:[7],modules:${table}};` }));
  assert.deepEqual(whole.data.dialogs.map((dialog) => dialog.method), ["showOpenDialog"]);
  const es = await analyseSurface(app(main, { "7.mjs": `export const __webpack_ids__=[7];export const __webpack_modules__=${table};` }));
  assert.ok(es.limitations.some((text) => /^1 webpack chunks in ES module form/.test(text)), es.limitations.join("\n"));
});

test("a spread constant that is written to or passed on may replace the preferences before it", async () => {
  const confidence = async (before: string, options = "{ webPreferences: { sandbox: false }, ...z }") =>
    (await analyseSurface(app(`${electron}const z = { width: 1 }; ${before}; new W(${options})`))).data.securityFindings.map((finding) => finding.confidence);
  for (const change of ["z.webPreferences = { sandbox: true }", "if (process.env.SAFE) z.webPreferences = { sandbox: true }", "Object.assign(z, cfg)", "z[k] = v", "fill(z)"]) {
    assert.deepEqual(await confidence(change), ["inferred"], change);
    assert.deepEqual(await confidence(change, "{ ...z, webPreferences: { sandbox: false } }"), ["confirmed"], change);
  }
  assert.deepEqual(await confidence(""), ["confirmed"]);
  for (const held of ["const s = { z }; s.z.webPreferences = {}", "exports.z = z", "const g = () => z", "[z].forEach((o) => { o.webPreferences = {} })", "for (const o of [z]) o.webPreferences = {}", "(0, z).webPreferences = {}", "function f(o = z) { o.webPreferences = {} }", "class A { constructor() { this.o = z } }"]) {
    assert.deepEqual(await confidence(held), ["inferred"], held);
  }
  assert.deepEqual(await confidence("use(z.width); const y = { ...z }"), ["confirmed"]);
  const shared = app(`${electron}const extra = {}; module.exports = { extra }; require("./b"); new W({ webPreferences: { sandbox: false }, ...extra })`, { "b.js": 'const { extra } = require("./main"); extra.webPreferences = { sandbox: true }' });
  assert.deepEqual((await analyseSurface(shared)).data.securityFindings.map((finding) => finding.confidence), ["inferred"]);
  // The same constant spread twice is read once and gives the same answer again.
  assert.deepEqual(await confidence("", "{ webPreferences: { sandbox: false }, ...z, ...z }"), ["confirmed"]);
});

test("many spreads and keys after the preferences take linear time", async () => {
  const count = 12_000;
  const start = performance.now();
  await analyseSurface(app(`${electron}new W({webPreferences:{sandbox:false},${"...{},".repeat(count)}${Array.from({ length: count }, (_, key) => `k${key}:1`).join()}})`));
  await analyseSurface(app(`${electron}const b={${Array.from({ length: count * 2 }, (_, key) => `k${key}:1`).join()}};new W({webPreferences:{sandbox:false},${"...b,".repeat(count * 2)}})`));
  assert.ok(performance.now() - start < 8_000);
});
