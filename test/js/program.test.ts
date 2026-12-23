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

/** Text of the first argument of every f(...) call, "null" when unknown. */
function argumentsOf(code: string): (string | null)[] {
  const loaded = program({ "main.js": code });
  const module = loaded.modules.get("main.js");
  assert.ok(module);
  const seen: (string | null)[] = [];
  walk(module.ast, module.scopes, (node, scope) => {
    if (node.type !== "CallExpression" || node.callee.type !== "Identifier" || node.callee.name !== "f") return;
    const parts = loaded.text(module, scope, node.arguments[0] as never);
    seen.push(parts && showText(parts));
  });
  return seen;
}

test("a value that may have changed is unknown", () => {
  assert.deepEqual(argumentsOf("var x='a'; for (var x of l) f(x)"), [null]);
  assert.deepEqual(argumentsOf("let {c='d'}=o; f(c); if (q) c='b'"), [null]);
  assert.deepEqual(argumentsOf("function g(p) { if (q) p = 'x'; f(p) } try {} catch (e) { e = 'y'; f(e) }"), [null, null]);
  assert.deepEqual(argumentsOf("for (const k in o) f(k)"), [null]);
  assert.deepEqual(argumentsOf("const K={open:'a'}; K.open='b'; f(K.open)"), [null]);
  for (const alias of ["let A=K||{};", "let A,B;A=B=K;", "let A=q?K:z;", "let A;A=(0,K);"]) assert.deepEqual(argumentsOf(`const K={open:'a'}; ${alias} A.open='b'; f(K.open)`), [null], alias);
  assert.deepEqual(argumentsOf("const K={open:'a',...o}; f(K.open)"), [null]);
  assert.deepEqual(argumentsOf("const K={...o,open:'a'}; f(K.open)"), ["a"]);
  assert.deepEqual(argumentsOf("const K={open:'a',['open']:'b'}; f(K.open)"), ["b"]);
  assert.deepEqual(argumentsOf("const K={open:'a',[z]:'b'}; f(K.open)"), [null]);
  assert.deepEqual(callees({ "main.js": "let [e]=load(); e.app.on(); if (q) e=require('electron')" }).slice(1), [null]);
  assert.deepEqual(callees({ "main.js": "var a; var {app:a}=require('electron'); a.quit()" }), ["app.quit"]);
});

test("numbers are added, not joined", () => {
  assert.deepEqual(argumentsOf("f(1+2); f(x+1); f(1+'a'); f(x+'a')"), [null, null, "1a", "${…}a"]);
});

test("only interop helpers pass a module through", () => {
  assert.deepEqual(callees({ "main.js": "const t = tray(require('electron')); t.on()" }).at(-1), null);
  assert.deepEqual(callees({ "main.js": "var t = (m, n) => m && m.__esModule ? m : wrap(m); var e = t(require('electron'), 1); e.app.on()" }).at(-1), "app.on");
});

test("cycles and multiplying chains end quickly", () => {
  const loaded = program({ "main.js": "const p=q, q=p; p()" });
  const module = loaded.modules.get("main.js");
  assert.ok(module);
  assert.equal(loaded.functionOf(module, module.scopes.root, { type: "Identifier", name: "p", start: 0, end: 0 } as never), null);
  const levels = Array.from({ length: 15 }, (_, index) => `const v${index + 1}=\`${`\${v${index}}`.repeat(10)}\`;`).join("");
  const started = Date.now();
  argumentsOf(`const v0='ab';${levels}f(v15)`);
  assert.ok(Date.now() - started < 1000);
});

/** The known text of the last argument of the last call in main.js. */
function lastText(files: Record<string, string>): string | null {
  const loaded = program(files);
  const module = loaded.modules.get("main.js");
  assert.ok(module);
  let result: string | null = null;
  walk(module.ast, module.scopes, (node, scope) => {
    const last = node.type === "CallExpression" ? node.arguments.at(-1) : undefined;
    if (last) result = loaded.constant(module, scope, last);
  });
  return result;
}

test("an assigned value is read in the scope where it was assigned", () => {
  assert.deepEqual(callees({ "main.js": 'let a; const e = require("electron"); function init() { const e = require("fs"); a = e } a.app.quit()' }), [null]);
  assert.deepEqual(callees({ "main.js": 'let a; const e = require("fs"); function init() { const e = require("electron"); a = e } a.app.quit()' }), ["app.quit"]);
  assert.deepEqual(callees({ "main.js": 'const e = require("fs"); { const e = require("electron"); var a = e } a.app.quit()' }), ["app.quit"]);
  assert.equal(lastText({ "main.js": 'let c; const e = "outer"; function init(e) { c = e } f(c)' }), null);
  assert.equal(lastText({ "main.js": 'let c; const e = "outer"; function init() { const e = "inner"; c = e } f(c)' }), "inner");
});

test("a table that any code writes to is not trusted", () => {
  assert.equal(lastText({ "main.js": 'const K = { open: "a" }; f(K.open)' }), "a");
  for (const write of ["Object.assign(K, o)", '[K.open] = ["b"]', "for (K.open of l);", '({ x: K.open } = o)', 'const A = K; A.open = "b"', "delete K.open", 'let A = K; A.open = "b"; A = z']) {
    assert.equal(lastText({ "main.js": `const K = { open: "a" }; ${write}; f(K.open)` }), null, write);
  }
  const table = 'const K = { open: "a" }; export { K }';
  assert.equal(lastText({ "main.js": 'import { K } from "./k.js"; f(K.open)', "k.js": table }), "a");
  for (const [write, code] of [["import", 'import { K as k } from "./k.js"; k.open = "b"'], ["namespace", 'import * as n from "./k.js"; n.K.open = "b"'], ["namespace call", 'import * as n from "./k.js"; Object.assign(n.K, o)']] as const) {
    assert.equal(lastText({ "main.js": 'import { K } from "./k.js"; f(K.open)', "k.js": table, "other.js": code }), null, write);
  }
});

test("a pattern shares the names its value may hold", () => {
  const names = (prefix: string, count: number): string[] => Array.from({ length: count }, (_, index) => prefix + index);
  const started = performance.now();
  assert.deepEqual(argumentsOf(`const K={open:'a'}; var {${names("a", 8000).join()}}=K||${names("b", 2000).join("||")}; a7.x=1; f(K.open)`), [null]);
  assert.ok(performance.now() - started < 3000);
});
