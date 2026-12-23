import assert from "node:assert/strict";
import { test } from "node:test";
import { analyseSurface } from "../../src/electron/surface.ts";
import { memorySource } from "../support/fixtures.ts";
import { commonjs, esm, hostile, manifest } from "./demo.ts";

const desktop: Record<string, string> = {
  "package.json": manifest,
  "dist/main/index.js": `
import * as E from "electron";
import { autoUpdater } from "electron-updater";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import Database from "demo-sqlite";
import path from "node:path";
const run = promisify(execFile);
const mac = process.platform === "darwin";
const QUICK = "CommandOrControl+Shift+N";
const base = { frame: !1, width: 300 + 20 };
const keys = (k, f) => E.globalShortcut.register(k, f);
keys(QUICK, () => {});
keys(getKey(), () => {});
class Panel {
  open() {
    this.win = new E.BrowserWindow({ ...base, ...(mac ? { type: "panel" } : {}), title: t("x"), webPreferences: prefs });
    this.win.setIgnoreMouseEvents(!0, { forward: !0 });
    this.win.loadFile(path.join(import.meta.dirname, "..", "renderer", "panel.html"));
  }
}
const prefs = { webSecurity: !1, nodeIntegration: !1 };
const template = [
  { label: "File", submenu: [{ label: "New note", accelerator: QUICK, click: () => secretStuff() }, ...(mac ? [{ role: "close" }] : [{ role: "quit" }])] },
  ...process.platform !== "linux" ? [{ role: "help" }] : [],
  ...(flags.debug ? [{ label: "Debug" }] : []),
];
if (process.platform === "win32") template.push({ label: "Updates", type: "checkbox" });
E.Menu.setApplicationMenu(E.Menu.buildFromTemplate(template));
const tray = new E.Tray(path.join(import.meta.dirname, "icon.png"));
tray.setToolTip("Demo Notes");
tray.setContextMenu(E.Menu.buildFromTemplate([{ label: "Quit", role: "quit" }]));
E.app.setAsDefaultProtocolClient("demonotes");
E.protocol.registerSchemesAsPrivileged([{ scheme: "demo", privileges: { secure: !0, standard: !0 } }]);
E.protocol.handle("demo", () => {});
E.app.on("second-instance", () => {});
E.powerMonitor.on("suspend", () => {});
E.session.defaultSession.setPermissionRequestHandler(() => {});
new E.Notification({ title: "Saved", body: "x" }).show();
E.app.requestSingleInstanceLock();
E.app.setLoginItemSettings({ openAtLogin: !0 });
E.dialog.showOpenDialog({});
autoUpdater.checkForUpdates();
E.app.commandLine.appendSwitch("disable-features", "Demo");
E.utilityProcess.fork(path.join(import.meta.dirname, "..", "worker", "index.js"));
spawn("git", ["status"]);
run("/usr/bin/open", ["x"]);
spawn(pick());
`,
  "dist/worker/index.js": `process.parentPort.on("message", () => {});`,
  "node_modules/demo-sqlite/build/Release/demo.node": "",
};

test("reads windows, their options and later calls", async () => {
  const { data } = await analyseSurface(memorySource(desktop));
  const [window] = data.windows;
  assert.equal(window?.type, "BrowserWindow");
  assert.deepEqual(window?.options, { frame: false, width: 320, title: "(computed)", webPreferences: { webSecurity: false, nodeIntegration: false } });
  assert.deepEqual(window?.conditional, [{ path: "", condition: "darwin", options: { type: "panel" } }]);
  assert.deepEqual(window?.calls.map((call) => [call.method, call.args]), [
    ["setIgnoreMouseEvents", [true, { forward: true }]],
    ["loadFile", ["dist/renderer/panel.html"]],
  ]);
  assert.deepEqual(data.securityFindings.map((finding) => [finding.preference, finding.value]), [["webSecurity", false]]);
});

test("reads options passed through a variable and reduces URLs", async () => {
  const { data } = await analyseSurface(memorySource(esm));
  assert.deepEqual(data.windows[0]?.options, { width: 800, show: false, webPreferences: { preload: "dist/preload/preload.js", contextIsolation: true, sandbox: false } });
  assert.deepEqual(data.windows[0]?.calls.find((call) => call.method === "loadURL")?.args, ["https://notes.example/app/index.html"]);
  assert.deepEqual(data.securityFindings.map((finding) => finding.preference), ["sandbox"]);
});

test("builds menu trees with the platform each item is for", async () => {
  const { data } = await analyseSurface(memorySource(desktop));
  const [application, tray] = data.menus;
  assert.equal(application?.kind, "application");
  assert.equal(tray?.kind, "tray");
  assert.deepEqual(application?.items, [
    { label: "File", submenu: [{ label: "New note", accelerator: "CommandOrControl+Shift+N" }, { role: "close", condition: "darwin" }, { role: "quit", condition: "not darwin" }] },
    { role: "help", condition: "not linux" },
    { label: "Debug", condition: "(computed)" },
    { label: "Updates", type: "checkbox", condition: "win32" },
  ]);
  assert.equal(data.trays[0]?.icon, "dist/main/icon.png");
});

test("lists shortcuts, protocols, events, processes and the rest", async () => {
  const { data } = await analyseSurface(memorySource(desktop));
  assert.deepEqual(data.shortcuts.map((shortcut) => shortcut.accelerator), ["CommandOrControl+Shift+N", "(computed)"]);
  assert.deepEqual(data.protocols.handlers.map((item) => [item.method, item.scheme]).sort(), [["app.setAsDefaultProtocolClient", "demonotes"], ["protocol.handle", "demo"]]);
  assert.deepEqual(data.protocols.privilegedSchemes.map((item) => [item.scheme, item.privileges]), [["demo", { secure: true, standard: true }]]);
  assert.deepEqual(data.appEvents.map((item) => item.event), ["second-instance"]);
  assert.deepEqual(data.powerEvents.map((item) => item.event), ["suspend"]);
  assert.equal(data.permissionHandlers[0]?.handler, "setPermissionRequestHandler");
  assert.equal(data.notifications[0]?.title, "Saved");
  assert.equal(data.singleInstanceLock.length, 1);
  assert.deepEqual(data.loginItem[0]?.settings, { openAtLogin: true });
  assert.equal(data.dialogs[0]?.method, "showOpenDialog");
  assert.deepEqual([data.autoUpdater[0]?.source, data.autoUpdater[0]?.method], ["electron-updater", "checkForUpdates"]);
  assert.deepEqual([data.nativeModules.required.map((item) => item.module), data.nativeModules.packaged], [["demo-sqlite"], ["demo-sqlite"]]);
  assert.deepEqual(data.childProcesses.map((item) => `${item.method} ${item.target}`), [
    "utilityProcess.fork dist/worker/index.js",
    "child_process.spawn git",
    "child_process.execFile /usr/bin/open",
    "child_process.spawn (computed)",
  ]);
  assert.deepEqual([data.commandLineSwitches[0]?.name, data.commandLineSwitches[0]?.value], ["disable-features", "Demo"]);
  assert.doesNotMatch(JSON.stringify(data), /secretStuff|=>/);
});

test("reads CommonJS windows and reports what did not parse", async () => {
  const { data, limitations } = await analyseSurface(memorySource(commonjs));
  assert.equal(data.windows.length, 1);
  assert.deepEqual(data.windows[0]?.calls.map((call) => [call.method, call.args[0]]), [["setContentProtection", true], ["loadFile", "index.html"]]);
  assert.deepEqual(data.securityFindings.map((finding) => finding.preference), ["nodeIntegration", "contextIsolation"]);
  assert.deepEqual(data.appEvents.map((item) => item.event), ["window-all-closed"]);
  assert.ok(limitations.some((text) => text.includes("broken.js")));
});

test("stays bounded on code that feeds on itself", { timeout: 20_000 }, async () => {
  const { data } = await analyseSurface(memorySource(hostile));
  assert.ok(JSON.stringify(data).length < 2_000_000);
});
