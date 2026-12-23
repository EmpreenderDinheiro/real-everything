import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { UNRESTRICTED } from "../../src/core/policy.ts";
import { jsInventory } from "../../src/js/inventory.ts";
import { licenseBanners, packageOfPath, pathMarkers } from "../../src/js/modules.ts";
import { lineIndex } from "../../src/js/parse.ts";
import { tempDir, writeTree } from "../support/fixtures.ts";

async function inventory(t: Parameters<typeof tempDir>[0], files: Record<string, string>, input: Record<string, unknown> = {}): Promise<{ data: any; limitations: string[] }> {
  const root = await writeTree(await tempDir(t), files);
  return (await jsInventory.run({ target: root, ...input }, { policy: UNRESTRICTED })) as { data: any; limitations: string[] };
}

const values = (rows: any[], key: string): unknown[] => rows.map((row) => row[key]).sort();

test("reads the module paths, banners and packages a bundler leaves", async (t) => {
  const code = [
    "//#region src/notes/list.ts",
    "const a = 1;",
    "//#endregion",
    "// ../node_modules/.pnpm/demo-dates@2.4.1/node_modules/demo-dates/index.js",
    "const b = 2;",
    "/*! demo-sorter v1.2.3 | MIT */",
    "/**",
    " * @license React",
    " * react-dom.production.js",
    " */",
    'import x from "@demo/ui/button"; const y = require("fs"); import("./lazy.js"); import("./" + name);',
    'var m = { "node_modules/demo-keys/index.js"(exports) {} };',
    "//# sourceMappingURL=main.js.map",
  ].join("\n");
  const { data, limitations } = await inventory(t, {
    "main.js": code,
    "lazy.js": "export default 1",
    "node_modules/@demo/ui/package.json": '{"version":"3.0.0"}',
    "node_modules/@demo/ui/button.js": "1",
  });
  assert.deepEqual(data.modules.map((m: any) => [m.path, m.origin, m.package, m.line, m.endLine]).slice(0, 2), [
    ["src/notes/list.ts", "first-party", null, 1, 3],
    ["../node_modules/.pnpm/demo-dates@2.4.1/node_modules/demo-dates/index.js", "package", "demo-dates", 4, 13],
  ]);
  const packages = new Map<string, any>(data.packages.map((p: any) => [p.name, p]));
  assert.deepEqual([...packages.keys()].sort(), ["@demo/ui", "demo-dates", "demo-keys", "demo-sorter", "react-dom"]);
  assert.deepEqual(packages.get("demo-dates").versions, ["2.4.1"]);
  assert.deepEqual(packages.get("demo-sorter").versions, ["1.2.3"]);
  assert.deepEqual(packages.get("@demo/ui").versions, ["3.0.0"]);
  assert.deepEqual(data.chunks.map((c: any) => [c.from, c.to, c.resolved]), [["main.js", "lazy.js", true]]);
  assert.equal(data.files.find((f: any) => f.path === "main.js").sourceMap, "external");
  assert.ok(limitations.some((line) => line.includes("dynamic import targets")));
  assert.ok(limitations.some((line) => line.includes("node_modules were not read")));
});

test("routes, endpoints and classified strings", async (t) => {
  const code = `
    const router = createBrowserRouter([{ path: "/settings", element: x, children: [{ path: "profile", lazy: y }] }, { path: "/about" }]);
    jsx(Route, { path: "/notes", element: jsx(Page, {}), children: jsx(Route, { path: ":id", element: e }) });
    createFileRoute("/tags/$tag")({});
    fetch(\`https://user:pw@api.demo.test/v1/notes/\${id}?token=abc&page=2\`, { method: "post" });
    new WebSocket("wss://live.demo.test/socket"); new EventSource("/api/events"); apiClient.delete("/v1/notes/" + id);
    jsxs("button", { "aria-label": "Close note", className: "btn primary btn", children: ["Save note", "${"long ".repeat(20)}"] });
    const menu = [{ label: "Open Demo Notes", click: open }];
    analytics.track("note_created", {}); useFeatureFlag("new-editor");
    localStorage.setItem("demo-theme", "dark"); indexedDB.open("demo-db");
    process.env.DEMO_HOST; import.meta.env.VITE_DEMO; const { DEMO_PORT } = process.env;
    if ((e.metaKey || e.ctrlKey) && e.key === "k") {} if (e.key === "Escape") {} if (item.key === "name") {}
    bind("mod+shift+p"); throw new NoteError("NOTE_NOT_FOUND"); const c = "ERR_DEMO_SYNC";
  `;
  const { data } = await inventory(t, { "app.js": code });
  assert.deepEqual(data.routes.map((r: any) => [r.path, r.parent, r.confidence]).sort(), [
    ["/about", null, "inferred"],
    ["/notes", null, "confirmed"],
    ["/settings", null, "confirmed"],
    ["/tags/$tag", null, "confirmed"],
    [":id", "/notes", "confirmed"],
    ["profile", "/settings", "confirmed"],
  ]);
  const endpoints = data.endpoints.map((e: any) => [e.kind, e.host, e.path, e.methods.join(), e.query.join()]).sort();
  assert.deepEqual(endpoints, [
    ["event-source", null, "/api/events", "", ""],
    ["http", "api.demo.test", "/v1/notes/{…}", "POST", "token,page"],
    ["http", null, "/v1/notes/{…}", "DELETE", ""],
    ["websocket", "live.demo.test", "/socket", "", ""],
  ].sort());
  assert.ok(!JSON.stringify(data).includes("abc&") && !JSON.stringify(data).includes("user:pw"));
  const s = data.strings;
  assert.deepEqual(values(s.ui, "text"), ["Close note", "Open Demo Notes", "Save note"]);
  assert.equal(data.totals.longUiStringsOmitted, 1);
  assert.deepEqual(data.totals.classNames, { uses: 3, distinct: 2 });
  assert.deepEqual(values(s.analyticsEvents, "name"), ["note_created"]);
  assert.deepEqual(values(s.featureFlags, "key"), ["new-editor"]);
  assert.deepEqual(values(s.storageKeys, "key"), ["demo-db", "demo-theme"]);
  assert.deepEqual(values(s.environment, "name"), ["DEMO_HOST", "DEMO_PORT", "VITE_DEMO"]);
  assert.deepEqual(values(s.errorCodes, "code"), ["ERR_DEMO_SYNC", "NOTE_NOT_FOUND"]);
  assert.deepEqual(values(s.shortcuts, "key"), ["Escape", "k", "mod+shift+p"]);
  assert.deepEqual(s.shortcuts.find((r: any) => r.key === "k").modifiers, ["ctrl", "meta"]);
});

test("secrets are counted, never printed", async (t) => {
  const token = `ghp_${"a1B2".repeat(9)}`;
  const { data } = await inventory(t, {
    "a.js": `track("${token}"); localStorage.getItem("${token}"); fetch("https://hooks.demo.test/services/AbCdXy0123456789QrStUv01"); jsx("p", { title: "${token}" }); const id = "123e4567-e89b-12d3-a456-426614174000";`,
  });
  const out = JSON.stringify(data);
  assert.ok(!out.includes(token) && !out.includes("AbCdXy0123456789"));
  assert.equal(data.suppressed.count, 3);
  assert.equal(data.endpoints[0].path, "/services/{redacted}");
});

test("hostile input: broken files, huge lines and prototype names", async (t) => {
  const { data } = await inventory(t, {
    "bad.js": "function ( {{{",
    "deep.js": `x=${"[".repeat(100_000)}`,
    "huge.js": `var a=[${'"__proto__",'.repeat(200_000)}0];track("constructor");track("__proto__");localStorage.getItem("toString");jsx("p",{title:"constructor"})`,
  });
  const status = Object.fromEntries(data.files.map((f: any) => [f.path, f.status]));
  assert.deepEqual(status, { "bad.js": "parse_error", "deep.js": "parse_error", "huge.js": "parsed" });
  assert.equal(data.files.find((f: any) => f.path === "huge.js").minified, true);
  assert.deepEqual(values(data.strings.analyticsEvents, "name"), ["__proto__", "constructor"]);
  assert.deepEqual(values(data.strings.storageKeys, "key"), ["toString"]);
  assert.deepEqual(values(data.strings.ui, "text"), ["constructor"]);
});

test("long runs and long operator chains stay linear", async (t) => {
  const run = (character: string) => character.repeat(400_000);
  const started = Date.now();
  await inventory(t, {
    "runs.js": `/*!${run("a-")}*/\n//#region ${run("a")}\n//${run(" ")}x\nconst a = ["${run("_")}", "${run("a")}", "https://${run("a")}", "/api/${run("?")}", "mod+${run("a")}", "${run("__a1B")}="];`,
    "chain.js": `x(${'e.key === "a" || '.repeat(30_000)}0); y = ${"f() + ".repeat(30_000)}0; z = [${'{ path: "/a" },'.repeat(5000)}]`,
  });
  assert.ok(Date.now() - started < 20_000);
});

test("glob, row limits and paths outside the roots", async (t) => {
  const { data, limitations } = await inventory(t, { "a/x.js": 'track("one"); track("two"); track("two")', "b/y.js": 'track("three")' }, { glob: "a/**", max_strings: 1 });
  assert.deepEqual(values(data.strings.analyticsEvents, "name"), ["two"]);
  assert.equal(data.totals.analyticsEvents.distinct, 2);
  assert.ok(limitations.some((line) => line.includes("max_strings")));
  const root = await tempDir(t);
  await assert.rejects(jsInventory.run({ target: root }, { policy: { readRoots: [path.join(root, "in")], writeRoots: [] } }), { code: "outside_roots" });
});

test("path and banner readers", () => {
  assert.deepEqual(packageOfPath("node_modules/a/node_modules/@b/c/d.js"), { name: "@b/c", version: null });
  assert.equal(packageOfPath("src/a.ts"), null);
  const code = "// see docs\n// main.ts\nx\n";
  const position = lineIndex(code);
  assert.deepEqual(pathMarkers(code, (offset) => position(offset).line, 4), []);
  assert.deepEqual(licenseBanners("/*! note to self */ /** @preserve Copyright */"), []);
});
