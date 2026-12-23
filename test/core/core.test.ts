import assert from "node:assert/strict";
import { mkdir, symlink } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { isInside, resolveReadable, resolveWritable } from "../../src/core/policy.ts";
import { excerpt, looksLikeSecret, redact, redactDeep } from "../../src/core/redact.ts";
import { openSource } from "../../src/core/source.ts";
import { applyView, outline } from "../../src/core/view.ts";
import { packAsar, tempDir, writeTree } from "../support/fixtures.ts";

test("read and write roots hold, links included", async (t) => {
  const root = await tempDir(t);
  await writeTree(root, { "in/a.txt": "a", "out/b.txt": "b" });
  await symlink(path.join(root, "out"), path.join(root, "in", "door"), "junction");
  const allowed = path.join(root, "in");
  const policy = { readRoots: [allowed], writeRoots: [allowed] };
  assert.equal(await resolveReadable(policy, path.join(allowed, "a.txt")), path.join(allowed, "a.txt"));
  for (const outside of [path.join(root, "out", "b.txt"), path.join(allowed, "..", "out", "b.txt"), path.join(allowed, "door", "b.txt")]) {
    await assert.rejects(resolveReadable(policy, outside), { code: "outside_roots" }, outside);
  }
  assert.equal(await resolveWritable(policy, path.join(allowed, "new", "x.json")), path.join(allowed, "new", "x.json"));
  await assert.rejects(resolveWritable(policy, path.join(allowed, "door", "x.json")), { code: "outside_roots" });
  await assert.rejects(resolveWritable({ readRoots: [], writeRoots: [] }, path.join(allowed, "x")), { code: "outside_roots" });
});

test("isInside does not confuse sibling names", () => {
  assert.ok(isInside(path.resolve("/a/b"), path.resolve("/a/b/..c")));
  assert.ok(!isInside(path.resolve("/a/b"), path.resolve("/a/bc")));
  assert.ok(!isInside(path.resolve("/a/b"), path.resolve("/a")));
});

test("secrets do not leave the toolkit", () => {
  const token = `ghp_${"a1B2".repeat(9)}`;
  assert.equal(redact(`x ${token} y`), "x [redacted] y");
  assert.equal(redact("postgres://user:hunter2@host/db"), "postgres://[redacted]@host/db");
  assert.equal(redact('apiKey: "abcdefgh1234"'), 'apiKey: "[redacted]"');
  assert.equal(redact("Copy the meeting token to share"), "Copy the meeting token to share");
  assert.deepEqual(redactDeep({ a: [token], n: 1 }), { a: ["[redacted]"], n: 1 });
  assert.ok(looksLikeSecret("Zx81kQp0LmN4vB7cT2yH9wRe"));
  assert.ok(!looksLikeSecret("open-settings-window-from-tray-2"));
  assert.ok(!looksLikeSecret("NotificationPreferencesPanel"));
  assert.equal(excerpt("a  b\nc", 80), "a b c");
  assert.equal(excerpt("x".repeat(100), 10), `${"x".repeat(9)}…`);
});

test("views pick, filter and page", () => {
  const data = { rows: [{ n: "One" }, { n: "two" }, { n: "ONE more" }], "a/b": 1 };
  assert.deepEqual(applyView(data, { pointer: "/rows", contains: "one", limit: 1 }), { value: [{ n: "One" }], page: { total: 3, matched: 2, offset: 0, returned: 1, nextOffset: 1 } });
  assert.equal(applyView(data, { pointer: "/rows", offset: 2 }).page?.nextOffset, null);
  assert.equal(applyView(data, { pointer: "/a~1b" }).value, 1);
  assert.deepEqual(applyView(data, { pointer: "rows" }), applyView(data, { pointer: "/rows" }));
  assert.throws(() => applyView(data, { pointer: "/nope" }), /Available: rows/);
  assert.throws(() => applyView(data, { pointer: "/constructor" }), { code: "bad_pointer" });
  assert.throws(() => applyView(data, { limit: 1 }), { code: "not_a_list" });
  assert.deepEqual(outline(data), { rows: "list of 3", "a/b": 1 });
});

test("a source reads archives, installs and directories alike", async (t) => {
  const root = await tempDir(t);
  const files = { "package.json": "{}", "lib/a.js": "1" };
  await writeTree(root, { "x.asar": packAsar(files), "app/resources/app.asar": packAsar(files) });
  await writeTree(path.join(root, "dir"), files);
  await mkdir(path.join(root, "elsewhere"));
  await symlink(path.join(root, "elsewhere"), path.join(root, "dir", "loop"), "junction");
  for (const [target, kind] of [["x.asar", "asar"], ["app", "asar"], ["dir", "directory"]] as const) {
    const source = await openSource({ readRoots: [root], writeRoots: [] }, path.join(root, target));
    assert.equal(source.kind, kind);
    assert.deepEqual(source.files.map((file) => file.path).sort(), ["lib/a.js", "package.json"]);
    assert.equal(await source.readText("lib/a.js"), "1");
    await assert.rejects(source.read("../x.asar"), { code: "not_found" });
    if (target === "dir") assert.deepEqual(source.problems, ["Link not followed: loop"]);
    await source.close();
  }
});

test("a broken link is not a place to write", async (t) => {
  const root = await tempDir(t);
  await mkdir(path.join(root, "w"));
  await symlink(path.join(root, "outside"), path.join(root, "w", "d"), "junction");
  const policy = { readRoots: [], writeRoots: [path.join(root, "w")] };
  await assert.rejects(resolveWritable(policy, path.join(root, "w", "d")), { code: "outside_roots" });
  await assert.rejects(resolveWritable(policy, path.join(root, "w", "d", "x.json")), { code: "outside_roots" });
});

test("redaction covers common spellings and stays linear", () => {
  const value = "abcd1234efgh5678";
  for (const text of [`access_token=${value}`, `GITHUB_TOKEN=${value}`, `accessToken: "${value}"`, `DB_PASSWORD=${value}`, `OPENAI_API_KEY=${value}`, `aws_secret_access_key=${value}`, `Authorization: Bearer ${value}`, `redis://:${value}@host`, `-----BEGIN PGP PRIVATE KEY BLOCK-----\n${value}`]) {
    assert.ok(!redact(text).includes(value), text);
  }
  assert.equal(redact(redact(`token=${value}`)), "token=[redacted]");
  const started = Date.now();
  for (const unit of ["eyJ-", "a.", "://", "ya29.", "token ", "sk-", "-----BEGIN ", "xoxb-"]) redact(unit.repeat(Math.ceil(400_000 / unit.length)));
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

test("redaction finds secrets inside longer runs", () => {
  const body = "a1B2".repeat(8);
  for (const secret of [`sk-live-${body}`, `ghp_${body}`, `AIza${body}`, `eyJ${body}.${body}.${body}`, `eyJ${body}.${"p".repeat(20_000)}.${body}`]) {
    for (const prefix of ["", "x-", "id_"]) assert.ok(!redact(`${prefix}${secret}`).includes(body), prefix + secret.slice(0, 12));
  }
  assert.equal(redact("https://user:p@ss@host/x"), "https://[redacted]@host/x");
  assert.equal(redact("https://host/@user and https://host?mail=a@b.c"), "https://host/@user and https://host?mail=a@b.c");
  assert.equal(redact("postgres://user:pa#ss?`1234@host/db"), "postgres://[redacted]@host/db");
  for (const harmless of ["sk_X509_NAME_ENTRY_pop_free", "css/sk-loading-spinner-container.css", "lang-sk-translations-bundle.js", 'credentials:"same-origin"', "cancellationToken=createSource()"]) assert.equal(redact(harmless), harmless);
  assert.equal(redact("task-manager-with-a-long-name"), "task-manager-with-a-long-name");
  const started = performance.now();
  for (const unit of ["://", "://a:", "eyJ-", "-eyJaaaaaaaa", ".eyJaaaaaaaa", "sk-", "-xoxb-"]) redact(unit.repeat(Math.ceil(1_000_000 / unit.length)));
  assert.ok(performance.now() - started < 3000);
});

test("prefixed keys and passwords are redacted whatever they are made of", () => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let state = 7;
  const random = (length: number, letters = alphabet): string => Array.from({ length }, () => letters[(state = (state * 48271) % 2147483647) % letters.length]).join("");
  for (const [prefix, length, letters] of [["sk_live_", 24], ["rk_live_", 24], ["sk_test_", 24], ["sk-", 20], ["sk_", 16], ["sk-", 24, `${alphabet}-_`]] as const) {
    let leaks = 0;
    for (let index = 0; index < 5000; index += 1) if (redact(prefix + random(length, letters)) !== "[redacted]") leaks += 1;
    assert.ok(leaks <= 5, `${prefix}${length}: ${leaks} of 5000`);
  }
  for (const [length, letters, allowed] of [[16, alphabet, 150], [24, alphabet, 25], [32, alphabet, 5], [32, `${alphabet}-_`, 25]] as const) {
    let leaks = 0;
    for (let index = 0; index < 5000; index += 1) if (redact(`token:${random(length, letters)}`) !== "token:[redacted]") leaks += 1;
    assert.ok(leaks <= allowed, `token: with ${length}: ${leaks} of 5000`);
  }
  for (const text of ['password: "Correct(Horse1234"', '{"token":"include-9f8e7d6c5b4a"}', 'credentials:"same-origin-9f8e7d"', "token:`9f8e7d6c5b4a`", "token:9f8e7d6c5b4a", "password = correcthorse"]) assert.match(redact(text), /redacted/, text);
  for (const text of ["token:refresh-all", "password:validate-now", "token:refreshAllUserTokens", "https://localhost:8443?mail=me@x.com", 'credentials: "same-origin"']) assert.equal(redact(text), text);
});
