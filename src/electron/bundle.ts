/**
 * Which JavaScript of an application runs where. The main process and preload scripts are parsed together so
 * names can be followed between chunks; renderer files are only listed, to be read one at a time.
 */
import path from "node:path";
import type { AppSource } from "../core/source.ts";
import { errorMessage } from "../core/types.ts";
import { JsProgram, type Module, parseModule, propertyName } from "../js/program.ts";
import { type Node, isJavaScript } from "../js/parse.ts";
import { walk } from "../js/scope.ts";
import { indexProgram, trace } from "./flow.ts";
import { type Located, filePaths, property } from "./values.ts";

export type ProcessKind = "main" | "preload" | "utility" | "renderer";

export interface Bundle {
  /** Main process, preload and utility files. */
  program: JsProgram;
  kinds: Map<string, ProcessKind>;
  renderer: string[];
  entry: string | null;
  limitations: string[];
}

const isPackaged = (file: string): boolean => /(^|\/)node_modules\//.test(file);

/** Relative modules a file pulls in: static imports, re-exports, literal `import()` and `require()`. */
function references(module: Module): string[] {
  const found: string[] = [];
  const add = (node: Node | null | undefined): void => {
    if (node?.type === "Literal" && typeof node.value === "string" && node.value.startsWith(".")) found.push(node.value);
    else if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
      const text = node.quasis[0]?.value.cooked;
      if (text?.startsWith(".")) found.push(text);
    }
  };
  walk(module.ast, module.scopes, (node) => {
    if (node.type === "ImportDeclaration" || node.type === "ExportAllDeclaration" || node.type === "ImportExpression") add(node.source);
    else if (node.type === "ExportNamedDeclaration") add(node.source);
    else if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "require") add(node.arguments[0] as Node | undefined);
  });
  return found;
}

export function resolveFile(files: ReadonlySet<string>, base: string): string | null {
  const normal = path.posix.normalize(base || ".");
  for (const candidate of [normal, `${normal}.js`, `${normal}.cjs`, `${normal}.mjs`, path.posix.join(normal, "index.js"), path.posix.join(normal, "index.cjs"), path.posix.join(normal, "index.mjs")]) {
    if (files.has(candidate) && isJavaScript(candidate)) return candidate;
  }
  return null;
}

interface Entries {
  preload: string[];
  utility: string[];
  unresolved: Set<string>;
}

/** Preload scripts and child process entry points named by main process code. */
function entryPoints(program: JsProgram): Entries {
  const preload: string[] = [];
  const utility: string[] = [];
  const unresolved = new Set<string>();
  const index = indexProgram(program);
  const addPreload = (at: Located, certain: boolean): void => {
    const found = filePaths(program, at);
    preload.push(...found);
    if (found.length === 0 && certain) unresolved.add(`A preload script path is computed at run time (${at.module.file}).`);
  };
  for (const module of program.modules.values()) {
    walk(module.ast, module.scopes, (node, scope) => {
      if (node.type === "ObjectExpression") {
        const own = (key: string): Node | undefined => node.properties.flatMap((item) => (item.type === "Property" && !item.computed && item.key.type === "Identifier" && item.key.name === key ? [item.value as Node] : [])).at(-1);
        const value = own("preload") ?? own("preloadPath");
        // Other libraries use `preload` for flags; only report a miss next to window preferences.
        const preferences = ["contextIsolation", "nodeIntegration", "sandbox"].some((key) => own(key));
        if (value && !(value.type === "Literal" && typeof value.value !== "string") && value.type !== "UnaryExpression") addPreload({ module, scope, node: value }, preferences);
      } else if (node.type === "AssignmentExpression" && node.left.type === "MemberExpression" && propertyName(node.left) === "preload") {
        addPreload({ module, scope, node: node.right }, false);
      } else if (node.type === "CallExpression" && node.callee.type === "MemberExpression") {
        const method = propertyName(node.callee);
        const [first] = node.arguments;
        if (method === "registerPreloadScript" && first?.type === "ObjectExpression") {
          const file = property(program, { module, scope, node: first }, "filePath");
          if (file) addPreload(file, false);
        } else if (method === "setPreloads" && first?.type === "ArrayExpression") {
          for (const element of first.elements) if (element && element.type !== "SpreadElement") addPreload({ module, scope, node: element }, true);
        }
      }
    });
  }
  const { hits } = trace(index, (site) => {
    const { module, scope, node } = site;
    if (node.callee.type === "Super") return null;
    const member = program.packageMember(module, scope, node.callee);
    const name = member?.path.join(".");
    if (node.type === "NewExpression") return member?.source === "worker_threads" && name === "Worker" ? { verb: "Worker", argument: 0 } : null;
    if (program.electronMember(module, scope, node.callee) === "utilityProcess.fork") return { verb: "utilityProcess.fork", argument: 0 };
    return member?.source === "child_process" && name === "fork" ? { verb: "child_process.fork", argument: 0 } : null;
  });
  for (const hit of hits) {
    const found = hit.value ? filePaths(program, hit.value) : [];
    utility.push(...found);
    if (found.length === 0) unresolved.add(`A child process or worker entry point is computed at run time (${hit.site.module.file}).`);
  }
  return { preload, utility, unresolved };
}

/** Cheap text test before the cost of parsing: the file could reach electron's IPC or window APIs. */
const MENTIONS = /\b(?:contextBridge|ipcRenderer|ipcMain|BrowserWindow|globalShortcut)\b/;
const MENTIONS_MODULE = /["'`]electron(?:\/(?:main|renderer|common))?["'`]/;
/** Properties that only electron is likely to have. */
const USES = /\.\s{0,8}(?:ipcMain|ipcRenderer|BrowserWindow|contextBridge|globalShortcut)\b|\{[^{}]{0,200}\b(?:ipcMain|ipcRenderer|BrowserWindow|contextBridge|globalShortcut)\b/;
const USE_NAME = /^(?:ipcMain|ipcRenderer|BrowserWindow|contextBridge|globalShortcut)$/;
/**
 * Files of a split bundle are loaded by the bundler's runtime, so no import names them. Node chunks set
 * `exports.modules`; `webpackChunk` files are page code, read only when they use the names above.
 */
const NODE_CHUNK = /\bexports(?:\.|\[["'])(?:modules|ids)(?:["']\])?\s{0,8}=|\bexports\s{0,8}=\s{0,8}\{\s{0,200}["']?(?:ids?|modules)["']?\s{0,8}:/;
/** Chunks written as ES modules, for a page or for Node: which one the file does not say. */
const MODULE_CHUNK = /\bexport\s{1,8}const\s{1,8}__webpack_(?:modules|ids?)__\b/;
const PAGE_CHUNK = /webpackChunk/;

/** `n.d(t, { W: () => r.BrowserWindow })`: webpack handing a name to other modules, where it is not followed. */
function isExportGetter(node: Node, ancestors: readonly Node[]): boolean {
  const [call, object, property, getter] = ancestors.slice(-4);
  return getter?.type === "ArrowFunctionExpression" && getter.body === node && property?.type === "Property" && object?.type === "ObjectExpression" && call?.type === "CallExpression" && call.callee.type === "MemberExpression" && propertyName(call.callee) === "d";
}

/** Uses of those names that lead to no package, or that are passed on where they are not followed. */
function lostUses(program: JsProgram, module: Module): number {
  let count = 0;
  walk(module.ast, module.scopes, (node, scope, ancestors) => {
    if (node.type === "MemberExpression") {
      if (node.object.type === "Super" || !USE_NAME.test(propertyName(node) ?? "")) return;
      if (isExportGetter(node, ancestors) || !program.packageMember(module, scope, node.object)) count += 1;
    } else if (node.type === "ObjectPattern") {
      const names = node.properties.filter((item) => item.type === "Property" && item.key.type === "Identifier" && USE_NAME.test(item.key.name)).length;
      // A parameter, or anything but a declaration from something that leads to a package.
      const parent = ancestors.at(-1);
      if (names > 0 && !(parent?.type === "VariableDeclarator" && parent.init && program.packageMember(module, scope, parent.init))) count += names;
    }
  });
  return count;
}

const unresolvedElectron = (file: string): string => `Electron APIs are mentioned in ${file} but none could be resolved, so what it does with them is missing.`;

/** A script written into the page: a `<script>` without `src` that has something in it. */
function hasInlineScript(html: string): boolean {
  for (const tag of html.matchAll(/<script\b[^<>]{0,1000}>/gi)) {
    if (/\ssrc\s*=/i.test(tag[0]) || /\btype\s*=\s*["']?(?:application\/(?:ld\+)?json|importmap)/i.test(tag[0])) continue;
    const after = html.slice(tag.index + tag[0].length, tag.index + tag[0].length + 200).trimStart();
    if (after !== "" && !after.startsWith("</")) return true;
  }
  return false;
}

/** The electron exports a file reaches; with `first`, stops looking after one. */
function usedRoots(program: JsProgram, module: Module, first = false): Set<string> {
  const roots = new Set<string>();
  walk(module.ast, module.scopes, (node, scope) => {
    if ((first && roots.size > 0) || (node.type !== "MemberExpression" && node.type !== "Identifier")) return;
    const [root] = program.electronMember(module, scope, node)?.split(".") ?? [];
    if (root) roots.add(root);
  });
  return roots;
}

export async function loadBundle(source: AppSource): Promise<Bundle> {
  const limitations = [...source.problems];
  const files = new Set(source.files.map((file) => file.path));
  const kinds = new Map<string, ProcessKind>();
  const modules = new Map<string, Module>();
  const failed = new Set<string>();

  const parse = async (file: string): Promise<Module | null> => {
    const known = modules.get(file);
    if (known) return known;
    if (failed.has(file)) return null;
    try {
      const module = parseModule(file, await source.readText(file));
      modules.set(file, module);
      return module;
    } catch (error) {
      failed.add(file);
      limitations.push(`Not analysed, could not parse ${file}: ${errorMessage(error)}`);
      return null;
    }
  };
  const load = async (start: string, kind: ProcessKind): Promise<void> => {
    const pending = [start];
    while (pending.length > 0) {
      const file = pending.pop() as string;
      if (kinds.has(file)) continue;
      kinds.set(file, kind);
      if (kind === "renderer") renderer.push(file);
      const module = await parse(file);
      if (!module) continue;
      for (const specifier of references(module)) {
        const next = resolveFile(files, path.posix.join(path.posix.dirname(file), specifier));
        if (next) pending.push(next);
      }
    }
  };

  const renderer: string[] = [];
  let entry: string | null = null;
  if (files.has("package.json")) {
    try {
      const manifest = JSON.parse(await source.readText("package.json")) as { main?: unknown };
      entry = resolveFile(files, typeof manifest.main === "string" ? manifest.main : "index.js");
    } catch (error) {
      limitations.push(`Could not read package.json: ${errorMessage(error)}`);
    }
  }
  if (entry) await load(entry, "main");
  else limitations.push("No main process entry point was found through package.json; files are classified by what they use.");

  // Read before entry points are looked for, since a chunk may name one.
  const chunks: Module[] = [];
  let unread = 0;
  for (const { path: file } of source.files) {
    if (!isJavaScript(file) || isPackaged(file) || kinds.has(file)) continue;
    const text = await source.readText(file).catch(() => "");
    const either = MODULE_CHUNK.test(text);
    if (!NODE_CHUNK.test(text) && !((PAGE_CHUNK.test(text) || either) && USES.test(text))) {
      if (either) unread += 1;
      continue;
    }
    const module = await parse(file);
    if (module) chunks.push(module);
  }

  if (unread > 0) limitations.push(`${unread} webpack chunks in ES module form were taken for page code and not analysed, because they do not use IPC or windows.`);

  // Preload scripts are claimed before utilities and both may name further entry points.
  const unresolved = new Set<string>();
  for (let round = 0; round < 3; round += 1) {
    const before = kinds.size;
    const found = entryPoints(new JsProgram([...modules.values()].filter((module) => kinds.get(module.file) !== "preload")));
    for (const [list, kind] of [[found.preload, "preload"], [found.utility, "utility"]] as const) {
      for (const target of list) {
        const file = resolveFile(files, target);
        if (file) await load(file, kind);
        else unresolved.add(`A ${kind} script named by the main process is not among the files: ${target}`);
      }
    }
    for (const message of found.unresolved) unresolved.add(message);
    if (kinds.size === before) break;
  }

  // Files nothing names, that still use electron directly.
  const lost = new Map<string, number>();
  for (const { path: file } of source.files) {
    if (!isJavaScript(file) || isPackaged(file) || kinds.has(file) || chunks.some((chunk) => chunk.file === file)) continue;
    const text = await source.readText(file).catch((error: unknown) => {
      limitations.push(`Could not read ${file}: ${errorMessage(error)}`);
      return null;
    });
    if (text === null) continue;
    let kind: ProcessKind = "renderer";
    if (MENTIONS.test(text) && MENTIONS_MODULE.test(text)) {
      const module = await parse(file);
      if (!module) continue;
      const roots = usedRoots(new JsProgram([module]), module);
      if (roots.has("contextBridge")) kind = "preload";
      // A page with node integration also uses ipcRenderer; only the name tells an unlisted preload apart.
      else if (roots.has("ipcRenderer")) kind = /preload/i.test(file) ? "preload" : "renderer";
      else if (roots.has("ipcMain") || roots.has("BrowserWindow") || roots.has("globalShortcut")) kind = "main";
      if (roots.size === 0) {
        limitations.push(unresolvedElectron(file));
        modules.delete(file);
      } else if (kind === "renderer" && !roots.has("ipcRenderer")) modules.delete(file);
    }
    // A renderer file that reaches electron stays in the program, so its channels are mapped.
    if (kind === "renderer" && !modules.has(file)) {
      if (USES.test(text)) {
        // Read on its own and dropped again; a file that does not parse is not worth keeping either.
        const module = await parse(file);
        const count = module ? lostUses(new JsProgram([module]), module) : 0;
        if (count > 0) lost.set(file, count);
        modules.delete(file);
      }
      kinds.set(file, kind);
      renderer.push(file);
    } else await load(file, kind);
  }

  const program = new JsProgram(modules.values());
  for (const module of chunks) {
    if (kinds.has(module.file)) continue;
    const roots = usedRoots(program, module);
    const page = !NODE_CHUNK.test(module.code) ? !roots.has("ipcMain") && !roots.has("BrowserWindow") && !roots.has("globalShortcut") : roots.has("ipcRenderer") && !roots.has("ipcMain");
    const kind: ProcessKind = roots.has("contextBridge") ? "preload" : page ? "renderer" : "main";
    kinds.set(module.file, kind);
    if (kind === "renderer") renderer.push(module.file);
  }
  for (const module of program.modules.values()) {
    const count = USES.test(module.code) ? lostUses(program, module) : 0;
    if (count > 0) lost.set(module.file, count);
  }
  if (lost.size > 0) {
    const total = [...lost.values()].reduce((sum, count) => sum + count, 0);
    const files = [...lost.keys()].sort();
    limitations.push(`${total} uses of names such as .ipcMain or .BrowserWindow could not be followed to a package or to where they are used, so they are not mapped (${files.slice(0, 5).join(", ")}${files.length > 5 ? " and other files" : ""}).`);
  }
  for (const module of program.modules.values()) {
    if (kinds.get(module.file) !== "renderer" && MENTIONS.test(module.code) && MENTIONS_MODULE.test(module.code) && usedRoots(program, module, true).size === 0) limitations.push(unresolvedElectron(module.file));
  }
  for (const { path: file } of source.files) {
    if (!/\.html?$/i.test(file) || isPackaged(file)) continue;
    if (hasInlineScript(await source.readText(file).catch(() => ""))) {
      limitations.push(`Scripts written inside HTML files, such as ${file}, are not analysed.`);
      break;
    }
  }

  if ([...files].some((file) => file.endsWith(".jsc"))) limitations.push("Compiled V8 bytecode (.jsc) is present and was not analysed.");
  limitations.push(...unresolved);
  return { program, kinds, renderer, entry, limitations };
}
