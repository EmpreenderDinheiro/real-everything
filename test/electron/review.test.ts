/** Behaviour that protects what a report claims: evidence, certainty, limits and the cases once missed. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { redact } from "../../src/core/redact.ts";
import { LIMITS } from "../../src/electron/budget.ts";
import { analyseIpc } from "../../src/electron/ipc.ts";
import { analyseSurface } from "../../src/electron/surface.ts";
import { memorySource } from "../support/fixtures.ts";

const app = (main: string, extra: Record<string, string> = {}) =>
  memorySource({ "package.json": JSON.stringify({ main: "main.js" }), "main.js": main, ...extra });

/** Line, column and offset of a piece of the source, worked out from the text itself. */
function place(code: string, piece: string) {
  const offset = code.indexOf(piece);
  assert.ok(offset >= 0, piece);
  const before = code.slice(0, offset).split("\n");
  return { line: before.length, column: (before.at(-1) as string).length + 1, offset };
}
const at = ({ line, column, offset }: { line?: number; column?: number; offset?: number }) => ({ line, column, offset });

const BUNDLE = [
  'var e={298:e=>{"use strict";e.exports=require("electron")},7:(e,t,n)=>{const r=n(298);r.ipcMain.handle("notes:inner",()=>1)}},t={};',
  "function n(r){var o=t[r];if(void 0!==o)return o.exports;var a=t[r]={exports:{}};return e[r].call(a.exports,a,a.exports,n),a.exports}",
  'const x=n(298);n(7);new x.BrowserWindow({width:1});x.ipcMain.on("notes:outer",()=>{});',
].join("\n");

test("reads electron through a webpack module table", async () => {
  const { data } = await analyseIpc(app(BUNDLE));
  assert.deepEqual(data.channels.map((channel) => channel.channel), ["notes:inner", "notes:outer"]);
  assert.equal((await analyseSurface(app(BUNDLE))).data.windows.length, 1);
  const array = '!function(m){function r(i){var o={exports:{}};return m[i].call(o.exports,o,o.exports,r),o.exports}r(1)}([function(e){e.exports=require("electron")},function(e,t,n){n(0).ipcMain.on("notes:array",f)}])';
  assert.deepEqual((await analyseIpc(app(array))).data.channels.map((channel) => channel.channel), ["notes:array"]);
});

test("says so when electron is mentioned and nothing resolves", async () => {
  const code = 'const e=load("electron"); e.ipcMain.handle("notes:lost", f)';
  const { data, limitations } = await analyseIpc(app(code));
  assert.equal(data.channels.length, 0);
  assert.ok(limitations.some((text) => text.includes("main.js") && text.includes("none could be resolved")));
});

test("points at the line, column and offset of what it reports", async () => {
  const code = [
    'const { ipcMain, BrowserWindow } = require("electron");',
    "",
    '  ipcMain.handle("notes:here", f);',
    "new BrowserWindow({ webPreferences: {",
    "      sandbox: false } });",
  ].join("\n");
  const ipc = await analyseIpc(app(code));
  assert.deepEqual(at(ipc.data.channels[0]?.registrations[0] ?? {}), place(code, 'ipcMain.handle("'));
  const [finding] = (await analyseSurface(app(code))).data.securityFindings;
  assert.deepEqual(at(finding?.evidence ?? {}), place(code, "false"));
  assert.equal(finding?.evidence.file, "main.js");
  assert.equal(finding?.confidence, "confirmed");
});

const electron = 'const { BrowserWindow } = require("electron");\n';

test("does not state a preference the code may override", async () => {
  const cases: [string, RegExp][] = [
    ["const p = { sandbox: false }; p.sandbox = true; new BrowserWindow({ webPreferences: p })", /assigned again later/],
    ["new BrowserWindow({ webPreferences: { sandbox: false, ...unseen() } })", /cannot be read/],
    ["const p = { sandbox: false }; p.other = 1; const q = p; q.sandbox = true; new BrowserWindow({ webPreferences: p })", /assigned again later/],
    ["new BrowserWindow({ webPreferences: { sandbox: false, ...(dev && { sandbox: true }) } })", /overridden/],
  ];
  for (const [code, reason] of cases) {
    const { data } = await analyseSurface(app(electron + code));
    assert.deepEqual(data.securityFindings.map((finding) => finding.confidence), ["inferred"], code);
    assert.match(data.securityFindings[0]?.reason ?? "", reason, code);
    const options = data.windows[0]?.options as { webPreferences: { sandbox: unknown } };
    assert.equal(options.webPreferences.sandbox, "(computed)", code);
  }
  const later = await analyseSurface(app(`${electron}let s; if (dev) s = false; new BrowserWindow({ webPreferences: { sandbox: s } })`));
  assert.deepEqual([later.data.securityFindings[0]?.confidence, later.data.securityFindings[0]?.condition], ["inferred", "(computed)"]);
  assert.deepEqual(later.data.windows[0]?.options, { webPreferences: { sandbox: "(computed)" } });
});

test("marks what is written later and what was not seen", async () => {
  const { data } = await analyseSurface(app(`${electron}const o = { width: 1, height: 2 }; o.width = 3; new BrowserWindow(o); new BrowserWindow({ width: 1, ...unseen })`));
  assert.deepEqual(data.windows.map((window) => window.options), [{ width: "(computed)", height: 2 }, { width: 1, "...": "(computed)" }]);
});

test("finds weakened preferences however they are chosen, with the condition", async () => {
  const cases: [string, string, string | undefined][] = [
    ["new BrowserWindow({ webPreferences: { ...(process.env.DEV && { webSecurity: false }) } })", "webSecurity", "(computed)"],
    ["new BrowserWindow({ webPreferences: dev ? { nodeIntegration: true } : {} })", "nodeIntegration", "(computed)"],
    ["const o = {}; o.webPreferences = { sandbox: false }; new BrowserWindow(o)", "sandbox", undefined],
    ['const o = { webPreferences: {} }; if (process.platform === "linux") o.webPreferences.nodeIntegration = true; new BrowserWindow(o)', "nodeIntegration", "linux"],
  ];
  for (const [code, preference, condition] of cases) {
    const { data } = await analyseSurface(app(electron + code));
    assert.deepEqual(data.securityFindings.map((finding) => [finding.preference, finding.condition]), [[preference, condition]], code);
  }
  const unknown = await analyseSurface(app(`${electron}new BrowserWindow({ webPreferences: preferences() })`));
  assert.ok(unknown.limitations.some((text) => text.includes("could not be decided")));
  assert.ok(unknown.limitations.some((text) => text.includes("defaults of the application's Electron version")));
});

test("does not turn a compound platform test into its opposite", async () => {
  const code = `const { Menu } = require("electron");
const mac = process.platform === "darwin";
Menu.buildFromTemplate([...(mac && beta ? [{ label: "a" }] : [{ label: "b" }])]);`;
  const { data } = await analyseSurface(app(code));
  assert.deepEqual(data.menus[0]?.items, [{ label: "a", condition: "darwin and another condition" }, { label: "b", condition: "(computed)" }]);
});

test("keeps apart channels that look alike once redacted", async () => {
  const code = `const { ipcMain, ipcRenderer } = require("electron");
ipcMain.on("token:refresh-all", f); ipcRenderer.send("token:invalidate-all");
ipcMain.on("secret=abcdef123456", f); ipcRenderer.send("secret=ghijkl789012");`;
  const { data } = await analyseIpc(app(code));
  assert.equal(data.channels.length, 4);
  assert.equal(data.orphans.length, 4);
  assert.ok(data.channels.some((channel) => channel.channel === "token:refresh-all"));
  assert.equal(redact("token:refresh-all"), "token:refresh-all");
  assert.equal(redact("token:abcd1234efgh5678"), "token:[redacted]");
  assert.equal(redact("password=correcthorse"), "password=[redacted]");
});

test("shares one limit over everything it lists", { timeout: 30_000 }, async () => {
  const big = `{${Array.from({ length: 300 }, (_, i) => `k${i}: ${i}`).join(",")}}`;
  const surface = await analyseSurface(app(`${electron}const o = ${big};\n${"new BrowserWindow(o);".repeat(500)}`));
  assert.ok(JSON.stringify(surface.data).length < 3_000_000);
  assert.ok(surface.limitations.some((text) => text.includes(`limit of ${LIMITS.values} listed values`)));
  const sinks = Array.from({ length: 300 }, (_, i) => `ipcMain.on("k${i}" + c, f);`).join("");
  const calls = Array.from({ length: 300 }, (_, i) => `w("x${i}");`).join("");
  const ipc = await analyseIpc(app(`const { ipcMain } = require("electron"); function w(c) {${sinks}} ${calls}`));
  assert.ok(ipc.data.channels.length <= LIMITS.channels);
  assert.ok(JSON.stringify(ipc.data).length < 8_000_000);
  assert.ok(ipc.limitations.some((text) => text.includes("listed channels")));
});

test("limits the members of an exposed global", async () => {
  const members = Array.from({ length: LIMITS.members + 5 }, (_, i) => `m${i}: 1`).join(",");
  const { data, limitations } = await analyseIpc(app(`const { contextBridge } = require("electron"); contextBridge.exposeInMainWorld("demo", {${members}})`));
  assert.equal(data.exposed[0]?.members.length, LIMITS.members);
  assert.ok(limitations.some((text) => text.includes("listed members")));
});

test("does not follow a parameter that was reassigned, and says names are computed", async () => {
  const { data, limitations } = await analyseIpc(app('const { ipcMain } = require("electron"); function w(c) { c = "x:" + c; ipcMain.on(c, f) } w("notes:a")'));
  assert.deepEqual(data.channels.map((channel) => channel.channel), ["${…}"]);
  assert.ok(limitations.some((text) => text.includes("computed at run time")));
});

test("uses a parameter's default when a caller passes nothing", async () => {
  const { data } = await analyseIpc(app('const { ipcMain: m } = require("electron"); function d(c = "notes:default") { m.handle(c, f) } d()'));
  assert.deepEqual(data.channels.map((channel) => channel.channel), ["notes:default"]);
});

test("does not match invoke with on, or send with handle", async () => {
  const code = `const { ipcMain, ipcRenderer } = require("electron");
ipcMain.on("notes:a", f); ipcRenderer.invoke("notes:a");
ipcMain.handle("notes:b", f); ipcRenderer.send("notes:b");`;
  const { data } = await analyseIpc(app(code));
  assert.deepEqual(data.orphans.map((orphan) => [orphan.channel, orphan.problem]), [
    ["notes:a", "invoked but never handled with ipcMain.handle"],
    ["notes:b", "sent but never listened for with ipcMain.on"],
  ]);
});

test("lists an overridden member once, as the last one", async () => {
  const code = `const { contextBridge, ipcRenderer: r } = require("electron");
const base = { open: () => r.invoke("notes:old"), files: { a: 1 } };
contextBridge.exposeInMainWorld("demo", { ...base, open: () => r.invoke("notes:new"), files: { b: 2 } });`;
  const { data } = await analyseIpc(app(code));
  assert.deepEqual(data.exposed[0]?.members.map((member) => [member.path, member.channels.map((channel) => channel.channel)]), [["open", ["notes:new"]], ["files.b", []]]);
});

test("a page with node integration is not a preload, and its channels still count", async () => {
  const { data } = await analyseIpc(app('require("electron").ipcMain.on("notes:page", f)', { "page.js": 'const { ipcRenderer } = require("electron"); ipcRenderer.send("notes:page")' }));
  assert.deepEqual([data.files.preload, data.files.renderer], [[], 1]);
  assert.equal(data.channels[0]?.uses[0]?.side, "renderer");
});

test("reads menus built item by item, and reports window subclasses and inline scripts", async () => {
  const code = `const { Menu, MenuItem, BrowserWindow } = require("electron");
const menu = new Menu();
const sub = new Menu();
sub.append(new MenuItem({ label: "Deep" }));
menu.append(new MenuItem({ label: "Open", submenu: sub }));
if (process.platform === "win32") menu.append(new MenuItem({ role: "quit" }));
Menu.setApplicationMenu(menu);
class Note extends BrowserWindow {}`;
  const { data, limitations } = await analyseSurface(app(code, { "index.html": '<script src="a.js"></script><script>window.demo.x()</script>' }));
  assert.equal(data.menus[0]?.kind, "application");
  assert.deepEqual(data.menus[0]?.items, [{ label: "Open", submenu: [{ label: "Deep" }] }, { role: "quit", condition: "win32" }]);
  assert.ok(limitations.some((text) => text.includes("subclass of a window class")));
  assert.ok(limitations.some((text) => text.includes("inside HTML files")));
});

test("does not give one window the calls of another held in the same variable", async () => {
  const two = await analyseSurface(app(`${electron}let w; w = new BrowserWindow(); w.setTitle("a"); w = new BrowserWindow(); w.setTitle("b");`));
  assert.deepEqual(two.data.windows.map((window) => window.calls.map((call) => [call.args[0], call.shared])), [[["a", undefined]], [["b", undefined]]]);
  const apart = await analyseSurface(app(`${electron}let w; function a() { w = new BrowserWindow() } function b() { w = new BrowserWindow() } function c() { w.setTitle("x") }`));
  assert.deepEqual(apart.data.windows.map((window) => window.calls.map((call) => call.shared)), [[true], [true]]);
});
