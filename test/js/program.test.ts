import assert from "node:assert/strict";
import { test } from "node:test";
import { walk } from "../../src/js/scope.ts";
import { JsProgram, parseModule, showText } from "../../src/js/program.ts";

function program(files: Record<string, string>): JsProgram {
  return new JsProgram(Object.entries(files).map(([file, code]) => parseModule(file, code)));
}

/** What every callee in main.js resolves to, in source order. */
function callees(files: Record<string, string>): (string | null)[] {
  const loaded = program(files);
  const module = loaded.modules.get("main.js");
  assert.ok(module);
  const result: (string | null)[] = [];
  walk(module.ast, module.scopes, (node, scope) => {
    if (node.type === "CallExpression" && node.callee.type !== "Super" && !(node.callee.type === "Identifier" && /^(require|__toESM|createRequire|r)$/.test(node.callee.name))) result.push(loaded.electronMember(module, scope, node.callee));
  });
  return result;
}

test("follows every common way to reach an electron export", () => {
  assert.deepEqual(callees({ "main.js": 'import { ipcMain as si } from "electron"; si.handle("a")' }), ["ipcMain.handle"]);
  assert.deepEqual(callees({ "main.js": 'import * as e from "electron/main"; e.app.on("x")' }), ["app.on"]);
  assert.deepEqual(callees({ "main.js": 'const { app: a, ipcMain: { handle } } = require("electron"); a.quit(); handle("x")' }), ["app.quit", "ipcMain.handle"]);
  assert.deepEqual(callees({ "main.js": 'var e = __toESM(require("electron"), 1); (0, e.default.app.on)("x"); e.app?.quit()' }), ["app.on", "app.quit"]);
  assert.deepEqual(callees({ "main.js": 'let e = require(`x`), f = require("electron"); e.app.on(); f["app"].on()' }), [null, "app.on"]);
  assert.deepEqual(callees({ "main.js": 'import { createRequire } from "node:module"; const r = createRequire(import.meta.url); const e = r("electron"); e.app.on()' }), ["app.on"]);
});

test("a local name hides an import of the same name", () => {
  assert.deepEqual(callees({ "main.js": 'import { app as e } from "electron"; function f(e) { e.on("x") } e.on("y")' }), [null, "app.on"]);
  assert.deepEqual(callees({ "main.js": 'import { app as e } from "electron"; { let e = {}; e.on("x") } for (const e of []) e.on(); try {} catch (e) { e.on() }' }), [null, null, null]);
});

test("resolves names assigned once, and gives up on names assigned twice", () => {
  assert.deepEqual(callees({ "main.js": 'let a, b; init(() => { a = require("electron") }); b = require("electron"); b = 1; a.app.on(); b.app.on()' }).slice(1), ["app.on", null]);
});

test("follows imports through chunks and re-exports", () => {
  const files = {
    "main.js": 'import { t as h } from "./chunks/ipc.js"; import { q } from "./chunks/barrel.js"; h("x", 1); q("y", 1)',
    "chunks/ipc.js": 'import { ipcMain as m } from "electron"; function wrap(channel, fn) { m.handle(channel, fn) } export { wrap as t };',
    "chunks/barrel.js": 'export { t as q } from "./ipc.js";',
  };
  const loaded = program(files);
  const module = loaded.modules.get("main.js");
  assert.ok(module);
  for (const name of ["h", "q"]) {
    const resolved = loaded.resolve(module, module.scopes.root, name);
    assert.equal(resolved?.module.file, "chunks/ipc.js");
    assert.equal(resolved?.binding.name, "wrap");
  }
});

test("import cycles end", () => {
  const loaded = program({ "main.js": 'import { a } from "./b.js"; a()', "b.js": 'export { a } from "./c.js"', "c.js": 'export { a } from "./b.js"' });
  const module = loaded.modules.get("main.js");
  assert.ok(module);
  assert.equal(loaded.resolve(module, module.scopes.root, "a")?.module.file, "main.js");
});

test("evaluates text without running it", () => {
  const loaded = program({ "main.js": 'const P = "app"; const K = { open: `${P}:open` }; let x; f(K.open); f(P + "/" + x); f(`${x}`); f(x); f(1 + "a"); const c = c; f(c)' });
  const module = loaded.modules.get("main.js");
  assert.ok(module);
  const seen: (string | null)[] = [];
  walk(module.ast, module.scopes, (node, scope) => {
    if (node.type !== "CallExpression") return;
    const parts = loaded.text(module, scope, node.arguments[0] as never);
    seen.push(parts && showText(parts));
  });
  assert.deepEqual(seen, ["app:open", "app/${…}", "${…}", null, "1a", null]);
});

test("evidence points at line and column", () => {
  const module = parseModule("a.js", "x;\n  y;\n");
  assert.deepEqual(module.at(5), { file: "a.js", line: 2, column: 3, offset: 5 });
});

test("survives deeply nested expressions", () => {
  const module = parseModule("a.js", `x = ${"1+".repeat(3000)}1; y = ${"[".repeat(300)}${"]".repeat(300)}`);
  let count = 0;
  walk(module.ast, module.scopes, () => {
    count += 1;
  });
  assert.ok(count > 6000);
});
