/** Close variants of the cases in review.test.ts: bundles, hostile sizes, and values changed out of sight. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { analyseIpc } from "../../src/electron/ipc.ts";
import { analyseSurface } from "../../src/electron/surface.ts";
import { memorySource } from "../support/fixtures.ts";

const app = (main: string, extra: Record<string, string> = {}) =>
  memorySource({ "package.json": JSON.stringify({ main: "main.js" }), "main.js": main, ...extra });

const names = (data: { channels: { channel: string }[] }) => data.channels.map((channel) => channel.channel);

test("holds long channel names one at a time", { timeout: 120_000 }, () => {
  // In a process of its own, so the memory limit applies to this input only.
  const script = `
    const { analyseIpc } = await import(${JSON.stringify(new URL("../../src/electron/ipc.ts", import.meta.url).href)});
    const { memorySource } = await import(${JSON.stringify(new URL("../support/fixtures.ts", import.meta.url).href)});
    const list = JSON.stringify(Array.from({ length: 1000 }, (_, i) => "c" + i));
    const main = 'const { ipcMain: m } = require("electron"); const P = "' + "\u0436".repeat(8000) + '"; const L = ' + list + ";" + 'L.forEach((c) => m.on(P + "0:" + c, f));'.repeat(100);
    const { data } = await analyseIpc(memorySource({ "package.json": '{"main":"main.js"}', "main.js": main }));
    console.log(data.channels.length);
  `;
  const run = spawnSync(process.execPath, ["--max-old-space-size=384", "--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(run.stdout.trim(), "1000", run.stderr.slice(-600));
});

const TABLE = [
  'var e={298:e=>{e.exports=require("electron")},9:(e,t,n)=>{e.exports=n(298)}},t={};',
  "function n(r){var o=t[r];if(void 0!==o)return o.exports;var a=t[r]={exports:{}};return e[r].call(a.exports,a,a.exports,n),a.exports}",
  "n.n=e=>{var t=e&&e.__esModule?()=>e.default:()=>e;return n.d(t,{a:t}),t};",
].join("\n");

test("follows a webpack default getter, a re-export and a split chunk", async () => {
  const main = `${TABLE}
var r=n(298),i=n.n(r); i().ipcMain.on("notes:getter",f); i.a.ipcMain.on("notes:dot-a",f); n.n(r)().ipcMain.on("notes:direct",f);
n(9).ipcMain.on("notes:again",f);`;
  const chunk = 'exports.id=7,exports.ids=[7],exports.modules={7:(e,t,n)=>{const r=n(298);r.ipcMain.handle("notes:chunk",f)}};';
  const { data } = await analyseIpc(app(main, { "7.js": chunk }));
  assert.deepEqual(names(data), ["notes:again", "notes:chunk", "notes:direct", "notes:dot-a", "notes:getter"]);
});

test("looks a module id up in the file's own table first", async () => {
  const other = 'var m={298:e=>{e.exports=require("path")}};';
  const { data } = await analyseIpc(app(`require("./other");\n${TABLE}\nn(298).ipcMain.on("notes:own",f);`, { "other.js": other }));
  assert.deepEqual(names(data), ["notes:own"]);
});

test("counts the uses it could not resolve, whatever else resolved", async () => {
  const code = 'const e=require("electron"); e.ipcMain.on("notes:ok",f); const q=load(1); q.ipcMain.on("notes:a",f); const { BrowserWindow } = load(2);';
  const page = 'var r=x(298); r.ipcRenderer.send("notes:page")';
  const { limitations } = await analyseIpc(app(code, { "page.js": page }));
  assert.ok(limitations.some((text) => /^3 uses of names such as \.ipcMain/.test(text) && text.includes("page.js")), limitations.join("\n"));
});

const electron = 'const { BrowserWindow } = require("electron");\n';

test("confirms only what is written in place", async () => {
  const confirmed = [
    "new BrowserWindow({ webPreferences: { sandbox: false } })",
    "const o = { webPreferences: { sandbox: false } }; new BrowserWindow(o)",
    "const p = { sandbox: false }; new BrowserWindow({ webPreferences: p })",
  ];
  for (const code of confirmed) {
    const { data } = await analyseSurface(app(electron + code));
    assert.deepEqual(data.securityFindings.map((finding) => finding.confidence), ["confirmed"], code);
  }
  const doubtful = [
    "function f() { return { webPreferences: { sandbox: false } } } const o = f(); o.webPreferences.sandbox = true; new BrowserWindow(o)",
    "function h(x) { x.webPreferences.sandbox = true } const o = { webPreferences: { sandbox: false } }; h(o); new BrowserWindow(o)",
    "const p = { sandbox: false }; harden(p); new BrowserWindow({ webPreferences: p })",
    'let s; if (dev) s = false; const q = s; new BrowserWindow({ webPreferences: { sandbox: q } })',
    "const c = { sandbox: false }; c.sandbox = true; const { sandbox } = c; new BrowserWindow({ webPreferences: { sandbox } })",
    'let s; on("dev", () => { s = false }); new BrowserWindow({ webPreferences: { sandbox: s } })',
    'let s; const x = on("dev", () => { s = false }); new BrowserWindow({ webPreferences: { sandbox: s } })',
  ];
  for (const code of doubtful) {
    const { data } = await analyseSurface(app(electron + code));
    assert.ok(data.securityFindings.every((finding) => finding.confidence === "inferred" && finding.reason), code);
    const options = data.windows[0]?.options as { webPreferences?: { sandbox?: unknown } };
    assert.notEqual(options.webPreferences?.sandbox, false, code);
  }
  const preference = await analyseSurface(app(`${electron}function f() { return { sandbox: false } } const p = f(); p.sandbox = true; new BrowserWindow({ webPreferences: p })`));
  assert.deepEqual(preference.data.windows[0]?.options, { webPreferences: { sandbox: "(computed)" } });
});

test("does not doubt an assignment in a lazy initialiser", async () => {
  const code = 'var m=(e,t)=>()=>(e&&(t=e(e=0)),t); let s; var init=m(()=>{s=false}); init(); new BrowserWindow({ webPreferences: { sandbox: s } })';
  const { data } = await analyseSurface(app(electron + code));
  assert.deepEqual(data.windows[0]?.options, { webPreferences: { sandbox: false } });
});

test("gives a call to every window the variable may hold", async () => {
  for (const code of ['let w; if (m) w = new BrowserWindow({ width: 1 }); else w = new BrowserWindow({ width: 2 }); w.setTitle("x")', 'const w = m ? new BrowserWindow({ width: 1 }) : new BrowserWindow({ width: 2 }); w.setTitle("x")', 'let w = new BrowserWindow({ width: 1 }); if (m) w = new BrowserWindow({ width: 2 }); w.setTitle("x")']) {
    const { data } = await analyseSurface(app(electron + code));
    assert.deepEqual(data.windows.map((window) => window.calls.map((call) => call.shared)), [[true], [true]], code);
  }
  const own = await analyseSurface(app(`${electron}let w; if (m) { w = new BrowserWindow(); w.setTitle("a") } else { w = new BrowserWindow(); w.setTitle("b") }`));
  assert.equal(own.data.windows[1]?.calls[0]?.args[0], "b");
  assert.equal(own.data.windows[1]?.calls.length, 1);
});

test("says items appended by a function to a menu are not listed", async () => {
  const code = 'const { Menu, MenuItem } = require("electron"); const menu = new Menu(); function fill(m) { m.append(new MenuItem({ label: "a" })) } fill(menu);';
  const { limitations } = await analyseSurface(app(code));
  assert.ok(limitations.some((text) => text.includes("appends to a menu passed to it")));
});

test("stops following exposed members at a total limit", { timeout: 120_000 }, async () => {
  const big = `function big() { ipcRenderer.send("notes:x"); ${"a();".repeat(4000)} }`;
  const members = Array.from({ length: 200 }, (_, i) => `m${i}: () => big()`).join(",");
  const { data, limitations } = await analyseIpc(app(`const { contextBridge, ipcRenderer } = require("electron"); ${big} contextBridge.exposeInMainWorld("demo", {${members}})`));
  assert.ok(limitations.some((text) => text.includes("reach more code than is followed")));
  assert.deepEqual(data.exposed[0]?.members.at(-1)?.channels, []);
});

test("stays quick with many menus and many writes", { timeout: 60_000 }, async () => {
  const menus = 'const { Menu } = require("electron");' + "Menu.buildFromTemplate([]).popup();".repeat(12_000);
  const writes = `const p = {}; ${"if (a) {".repeat(60)}${"p.x = 1;".repeat(10_000)}${"}".repeat(60)}`;
  for (const code of [menus, writes]) {
    const start = process.cpuUsage().user;
    await analyseSurface(app(code));
    assert.ok(process.cpuUsage().user - start < 8_000_000);
  }
});

test("drops the dead channel of an overridden member", async () => {
  const code = `const { contextBridge, ipcRenderer: r, ipcMain } = require("electron");
const base = { open: () => r.invoke("notes:old") };
contextBridge.exposeInMainWorld("demo", { ...base, open: () => r.invoke("notes:new") });`;
  const { data } = await analyseIpc(app(code));
  assert.deepEqual(data.channels.map((channel) => [channel.channel, channel.uses[0]?.exposedAs]), [["notes:new", "demo.open"], ["notes:old", undefined]]);
});

test("doubts a mismatch when other names are computed", async () => {
  const code = 'const { ipcMain, ipcRenderer } = require("electron"); ipcMain.on("notes:a", f); ipcMain.handle(name(), f); ipcRenderer.invoke("notes:a");';
  const { data } = await analyseIpc(app(code));
  assert.match(data.orphans[0]?.explanation ?? "", /computed at run time/);
});
