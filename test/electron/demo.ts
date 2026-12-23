/** "Demo Notes", a small invented application written the way bundlers leave real ones. */
export const manifest = JSON.stringify({ name: "demo-notes", main: "dist/main/index.js" });

export const esm: Record<string, string> = {
  "package.json": manifest,
  "dist/main/index.js": `
import { app as a, BrowserWindow as W, ipcMain as m } from "electron";
import { n as h, o as hh, s as send } from "./ipc.js";
import path from "node:path";
const CHANNELS = { read: "notes:read" };
let win;
const preload = path.join(import.meta.dirname, "..", "preload", "preload.js");
const options = { width: 800, show: !1, webPreferences: { preload, contextIsolation: !0, sandbox: !1 } };
a.whenReady().then(() => {
  win = new W(options);
  win.setAlwaysOnTop(!0, "floating");
  win.loadURL("https://user:pw@notes.example/app/index.html?session=abc#x");
});
h(CHANNELS.read, async () => 1);
hh("notes:save", () => 2);
m.on("notes:log", () => {});
m.handle("notes:unused", () => 3);
for (const c of ["bulk:a", "bulk:b"]) m.on(c, () => {});
["each:a"].forEach(e => h(e, () => 0));
export function notify(id) {
  send(win, "notes:changed", id);
  win.webContents.send(\`note:\${id}:saved\`);
}
// A local h is not the wrapper.
function other(h) { h("never:registered", 1); }
{ const m = { handle() {} }; m.handle("never:either"); }
`,
  "dist/main/ipc.js": `
import { ipcMain as e } from "electron";
function t(t, n) { e.handle(t, (e, ...r) => n(...r)) }
function r(e, n) { const i = e; t(i, n) }
const s = (w, c, p) => { w.webContents.send(c, p) };
export { t as n, r as o, s };
`,
  "dist/preload/preload.js": `
import { contextBridge as c, ipcRenderer as i } from "electron";
const a = (e, ...t) => i.invoke(e, ...t);
const s = (e, ...t) => { i.send(e, ...t) };
const on = e => t => { const n = (e, ...r) => t(...r); return i.on(e, n), () => i.removeListener(e, n) };
const twice = (e) => a(e);
c.exposeInMainWorld("demo", {
  platform: process.platform,
  read: (id) => a("notes:read", id),
  save: (id, text) => twice("notes:save"),
  log: (line) => s("notes:log", line),
  missing: () => a("notes:missing"),
  onChanged: on("notes:changed"),
  files: { open: (id) => a(\`file:\${id}\`) },
});
`,
  "dist/renderer/app.js": `
const api = window.demo;
api.read(1); api.read(2); window.demo.log("x"); demo.files.open(3); api?.onChanged(() => {});
const { save: keep } = window.demo; keep(1, "a");
function f(demo) { demo.read(0) }
`,
};

/** The same ideas as esbuild writes them for CommonJS, with names reused at every level. */
export const commonjs: Record<string, string> = {
  "package.json": JSON.stringify({ main: "main.js" }),
  "main.js": `
var __toESM = (m) => m;
var e = __toESM(require("electron"), 1);
var path = require("path");
var { reg } = require("./lib.js");
var lib = require("./lib.js");
require("./broken.js");
var t = null;
function createWindow() {
  t = new e.BrowserWindow({ webPreferences: { preload: path.join(__dirname, "preload.js"), nodeIntegration: !0, contextIsolation: !1 } });
  t.setContentProtection(true);
  t.loadFile(path.join(__dirname, "index.html"));
  lib.emit("boot:done");
}
reg("cfg:get", () => 1);
lib.reg("cfg:set", () => 2);
function emit2(e) { t?.webContents.send(e) }
emit2("boot:late");
(0, e.app.on)("window-all-closed", () => {});
`,
  "lib.js": `
var { ipcMain } = require("electron");
function register(channel, listener) { ipcMain.handle(channel, listener); }
exports.reg = register;
exports.emit = function (name) { this.win.webContents.send(name); };
`,
  "preload.js": `
var n = require("electron");
n.contextBridge.exposeInMainWorld("bridge", {
  invoke: (channel, ...args) => n.ipcRenderer.invoke(channel, ...args),
  listen: (channel, fn) => n.ipcRenderer.on(channel, fn),
});
`,
  "renderer.js": `window.bridge.invoke("cfg:get"); bridge.invoke("cfg:nothing"); window.bridge.listen("boot:done", () => {});`,
  "broken.js": "this is not ( javascript",
};

/** Code written to make an analyser loop or blow up. */
export const hostile: Record<string, string> = {
  "package.json": JSON.stringify({ main: "main.js" }),
  "main.js": [
    'const { ipcMain, BrowserWindow, Menu, contextBridge, ipcRenderer } = require("electron");',
    'const ring = require("./a.js");',
    ...Array.from({ length: 40 }, (_, i) => `const s${i} = s${i + 1} + s${i + 1}; const o${i} = { a: o${i + 1}, b: o${i + 1}, ...o${i + 1} }; const m${i} = [m${i + 1}, m${i + 1}];`),
    'const s40 = "x", o40 = {}, m40 = {};',
    "ipcMain.on(s0, f); new BrowserWindow(o0); Menu.buildFromTemplate(m0);",
    "const self = { ...self }; contextBridge.exposeInMainWorld('loop', self);",
    "function grow(a) { grow('x' + a); grow(a + 'y'); ipcMain.on(a, f) } grow('seed');",
    "const template = []; template.push(...template, ...template); Menu.buildFromTemplate(template);",
    "ring.missing('never');",
  ].join("\n"),
  "a.js": 'module.exports = require("./b.js"); export { q } from "./b.js";',
  "b.js": 'export { q } from "./a.js";',
};
