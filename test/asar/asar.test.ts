import assert from "node:assert/strict";
import { readFile, readdir, symlink } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { openAsar } from "../../src/asar/archive.ts";
import { asarExtract, asarList, globToRegExp } from "../../src/asar/operations.ts";
import { UNRESTRICTED } from "../../src/core/policy.ts";
import { asarContainer, packAsar, tempDir, writeTree } from "../support/fixtures.ts";

const context = { policy: UNRESTRICTED };
const files = { "package.json": '{"name":"demo"}', "dist/main.js": "console.log(1)\n", "dist/deep/é.txt": "olá" };

test("lists entries and sizes by extension", async (t) => {
  const root = await writeTree(await tempDir(t), { "app.asar": packAsar(files) });
  const { data, limitations } = (await asarList.run({ target: path.join(root, "app.asar") }, context)) as { data: any; limitations: string[] };
  assert.deepEqual(data.entries.map((entry: any) => entry.path), Object.keys(files));
  assert.deepEqual(data.byExtension[".json"], { files: 1, bytes: 15 });
  assert.deepEqual(limitations, []);
});

test("finds the archive of an installed application and filters by glob", async (t) => {
  const root = await writeTree(await tempDir(t), { "resources/app.asar": packAsar(files) });
  const { data } = (await asarList.run({ target: root, glob: "dist/**/*.txt" }, context)) as { data: any };
  assert.deepEqual(data.entries.map((entry: any) => entry.path), ["dist/deep/é.txt"]);
});

test("extracts packed and unpacked files byte for byte", async (t) => {
  const root = await tempDir(t);
  const archive = asarContainer(
    { files: { "a.txt": { size: 3, offset: "0" }, native: { files: { "x.node": { size: 4, unpacked: true } } }, "l": { link: "a.txt" } } },
    Buffer.from("abc"),
  );
  await writeTree(root, { "app.asar": archive, "app.asar.unpacked/native/x.node": "NODE" });
  const output = path.join(root, "out");
  const { data, limitations } = (await asarExtract.run({ target: path.join(root, "app.asar"), output }, context)) as { data: any; limitations: string[] };
  assert.equal(data.files, 2);
  assert.equal(await readFile(path.join(output, "a.txt"), "utf8"), "abc");
  assert.equal(await readFile(path.join(output, "native/x.node"), "utf8"), "NODE");
  assert.deepEqual(limitations, ["Link not created: l"]);
});

test("refuses a directory that already has files", async (t) => {
  const root = await writeTree(await tempDir(t), { "app.asar": packAsar(files), "out/keep.txt": "mine" });
  await assert.rejects(asarExtract.run({ target: path.join(root, "app.asar"), output: path.join(root, "out") }, context), { code: "not_empty" });
  assert.deepEqual(await readdir(path.join(root, "out")), ["keep.txt"]);
});

test("skips names that would escape the output directory", async (t) => {
  const root = await tempDir(t);
  const entry = { size: 1, offset: "0" };
  const archive = asarContainer({ files: { "..": { files: { "evil.txt": entry } }, "a/../../b": entry, "C:x": entry, "nul.txt": entry, "ok.txt": entry } }, Buffer.from("!"));
  await writeTree(root, { "app.asar": archive });
  const { data, limitations } = (await asarExtract.run({ target: path.join(root, "app.asar"), output: path.join(root, "out") }, context)) as { data: any; limitations: string[] };
  assert.equal(data.files, 1);
  assert.equal(limitations.length, 4);
  assert.deepEqual((await readdir(root)).sort(), ["app.asar", "out"]);
});

test("reports entries outside the archive and changed content", async (t) => {
  const root = await tempDir(t);
  const archive = asarContainer(
    { files: { "far.txt": { size: 10, offset: "0" }, "changed.txt": { size: 1, offset: "0", integrity: { algorithm: "SHA256", hash: "0".repeat(64) } } } },
    Buffer.from("x"),
  );
  await writeTree(root, { "app.asar": archive });
  const { limitations } = await asarExtract.run({ target: path.join(root, "app.asar"), output: path.join(root, "out") }, context);
  assert.match(limitations[0] as string, /outside the archive: far\.txt/);
  assert.match(limitations[1] as string, /Hash differs.*changed\.txt/);
});

test("rejects files that are not asar archives", async (t) => {
  const root = await writeTree(await tempDir(t), { short: "abc", text: "x".repeat(64), "bad.asar": Buffer.concat([asarContainer({}).subarray(0, 16), Buffer.from("{nope")]) });
  for (const name of ["short", "text", "bad.asar"]) await assert.rejects(openAsar(path.join(root, name)), { code: "bad_asar" }, name);
});

test("does not follow a link planted beside the archive", async (t) => {
  const root = await tempDir(t);
  await writeTree(root, { "app.asar": asarContainer({ files: { d: { files: { "s.txt": { size: 6, unpacked: true } } } } }), "secret/s.txt": "secret", "app.asar.unpacked/k": "" });
  // A junction needs no privilege on Windows.
  await symlink(path.join(root, "secret"), path.join(root, "app.asar.unpacked", "d"), "junction");
  const archive = await openAsar(path.join(root, "app.asar"));
  t.after(() => archive.close());
  await assert.rejects(archive.read(archive.entries[0] as (typeof archive.entries)[0]), { code: "outside_roots" });
});

test("globs", () => {
  assert.ok(globToRegExp("**/*.js").test("a.js"));
  assert.ok(globToRegExp("dist/**").test("dist/a/b.c"));
  assert.ok(!globToRegExp("*.js").test("a/b.js"));
  assert.ok(!globToRegExp("a.js").test("abjs"));
});

test("does not trust an unpacked directory that is itself a link", async (t) => {
  const root = await tempDir(t);
  await writeTree(root, { "app.asar": asarContainer({ files: { "s.txt": { size: 6, unpacked: true } } }), "secret/s.txt": "secret" });
  await symlink(path.join(root, "secret"), path.join(root, "app.asar.unpacked"), "junction");
  const { data, limitations } = (await asarExtract.run({ target: path.join(root, "app.asar"), output: path.join(root, "out") }, context)) as { data: any; limitations: string[] };
  assert.equal(data.files, 0);
  assert.match(limitations[0] as string, /is a link/);
});

test("an unpacked file larger than the header says is read, reported and still limited", async (t) => {
  const root = await tempDir(t);
  await writeTree(root, { "app.asar": asarContainer({ files: { "signed.node": { size: 1, unpacked: true } } }), "app.asar.unpacked/signed.node": "x".repeat(5000) });
  const extract = async (output: string, max_bytes: number) => (await asarExtract.run({ target: path.join(root, "app.asar"), output: path.join(root, output), max_bytes }, context)) as { data: any; limitations: string[] };
  const allowed = await extract("a", 5000);
  assert.deepEqual([allowed.data.files, allowed.data.bytes], [1, 5000]);
  assert.match(allowed.limitations[0] as string, /5000 bytes on disk/);
  const refused = await extract("b", 4999);
  assert.equal(refused.data.files, 0);
  assert.match(refused.limitations[0] as string, /more than the 4999 allowed/);
});

test("reports of skipped entries are bounded", async (t) => {
  const root = await tempDir(t);
  let node: object = { files: Object.fromEntries(Array.from({ length: 50_000 }, (_, index) => [`:${index}`, {}])) };
  for (let depth = 0; depth < 16; depth += 1) node = { files: { ["d".repeat(250)]: node } };
  await writeTree(root, { "app.asar": asarContainer({ files: { deep: node, l: { link: "://".repeat(5000) } } }) });
  const archive = await openAsar(path.join(root, "app.asar"));
  t.after(() => archive.close());
  assert.equal(archive.entries.length, 0);
  assert.equal(archive.problems.length, 1001);
  assert.equal(archive.problems.at(-1), "49001 more entries were skipped.");
  assert.ok(archive.problems.every((problem) => problem.length < 200));
});

test("one entry that cannot be written does not stop the others", async (t) => {
  const root = await tempDir(t);
  const entry = { size: 1, offset: "0" };
  await writeTree(root, { "app.asar": asarContainer({ files: { a: entry, A: { files: { b: entry } }, z: entry } }, Buffer.from("!")) });
  const { data } = (await asarExtract.run({ target: path.join(root, "app.asar"), output: path.join(root, "out") }, context)) as { data: any };
  assert.ok(data.files >= 2);
  assert.equal(await readFile(path.join(root, "out", "z"), "utf8"), "!");
});

test("long names cannot multiply memory", async (t) => {
  const root = await tempDir(t);
  const children = Object.fromEntries(Array.from({ length: 3000 }, (_, index) => [`f${index}`, { size: 0, offset: "0" }]));
  await writeTree(root, { "app.asar": asarContainer({ files: { ["d".repeat(300_000)]: { files: children }, ok: { size: 0, offset: "0" } } }) });
  const archive = await openAsar(path.join(root, "app.asar"));
  t.after(() => archive.close());
  assert.deepEqual(archive.entries.map((entry) => entry.path), ["ok"]);
  assert.ok((archive.problems[0] as string).length < 300);
});
