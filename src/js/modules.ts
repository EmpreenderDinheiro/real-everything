/** Facts about a bundle that live in its text rather than its syntax tree: comments the bundler and authors left. */

export interface PathMarker {
  path: string;
  line: number;
  endLine: number;
  offset: number;
  marker: "comment" | "region" | "module-key";
}

const SEGMENT = "[\\w@.+$~()\\[\\]-]+";
export const MODULE_PATH = new RegExp(`^(?:${SEGMENT}/)*${SEGMENT}\\.(?:[cm]?[jt]sx?|json|vue|svelte|astro)$`);
const MARKER = /^[ \t]*\/\/(#region|#endregion)?(?:[ \t]+(\S+))?[ \t]*\r?$/gm;

/** `// src/a.ts` (esbuild, rolldown) and `//#region src/a.ts` comments, with the lines each one covers. */
export function pathMarkers(code: string, lineOf: (offset: number) => number, lastLine: number): PathMarker[] {
  const result: PathMarker[] = [];
  const open: (PathMarker | null)[] = [];
  let plain: PathMarker | null = null;
  for (const match of code.matchAll(MARKER)) {
    const [, directive, name] = match;
    const line = lineOf(match.index);
    if (directive === "#endregion") {
      const region = open.pop();
      if (region) region.endLine = line;
      continue;
    }
    const known = name !== undefined && name.length < 300 && MODULE_PATH.test(name) && (directive === "#region" || name.includes("/"));
    const found: PathMarker | null = known ? { path: name, line, endLine: lastLine, offset: match.index, marker: directive ? "region" : "comment" } : null;
    // Any new marker ends the module announced by a plain comment.
    if (plain && (found || directive)) plain.endLine = line - 1;
    if (found || directive) plain = null;
    if (directive === "#region") open.push(found);
    else if (found) plain = found;
    if (found) result.push(found);
  }
  return result;
}

const NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;

export function isPackageName(name: string): boolean {
  return name.length <= 214 && NAME.test(name);
}

/** The package a module path belongs to; pnpm directory names also carry the version. */
export function packageOfPath(path: string): { name: string; version: string | null } | null {
  const parts = path.split("/");
  const at = parts.lastIndexOf("node_modules");
  const first = at < 0 ? undefined : parts[at + 1];
  if (first === undefined) return null;
  const name = first.startsWith("@") ? `${first}/${parts[at + 2] ?? ""}` : first;
  if (!isPackageName(name)) return null;
  const store = parts.indexOf(".pnpm");
  const prefix = `${name.replace("/", "+")}@`;
  const directory = store < 0 ? undefined : parts[store + 1];
  const version = directory?.startsWith(prefix) ? (/^\d+\.\d+\.\d+[\w.+-]*?(?=_|$)/.exec(directory.slice(prefix.length))?.[0] ?? null) : null;
  return { name, version };
}

export interface Banner {
  name: string;
  version: string | null;
  offset: number;
}

const BANNER = /(?:\/\*!|@license|@preserve)[\s*]*(?:@license[\s*]+|@preserve[\s*]+)?((?:@[\w.-]+\/)?[A-Za-z][\w.-]*)(?:[\s*]+(?:-[\s*]+)?v?(\d+\.\d+\.\d+(?:-[\w.]+)?))?/y;
/** Words that precede a number in a comment without naming a package. */
const NOT_NAMES = /^(?:v|version|ver|release|build|built|copyright|license|licence|revision|rev|updated|since|date|compiled|generated)$/;
const BUILD_FILE = /^[\s\S]{0,40}?\n[ \t]*\*[ \t]*([a-z][a-z0-9-]*)(?:-[a-z]+)*?\.(?:production|development|profiling)\b/;

/** License comments that name a package. A name without a version is kept only in the React build style. */
export function licenseBanners(code: string): Banner[] {
  const starts: number[] = [];
  for (const needle of ["/*!", "@license", "@preserve"]) {
    for (let at = code.indexOf(needle); at >= 0 && starts.length < 5000; at = code.indexOf(needle, at + needle.length)) starts.push(at);
  }
  const result: Banner[] = [];
  let covered = -1;
  for (const start of starts.sort((a, b) => a - b)) {
    if (start < covered) continue;
    const window = code.slice(start, start + 240);
    BANNER.lastIndex = 0;
    const match = BANNER.exec(window);
    if (!match) continue;
    const word = (match[1] as string).toLowerCase();
    const version = match[2] ?? null;
    const built = word === "react" ? BUILD_FILE.exec(window.slice(match[0].length))?.[1] : undefined;
    const name = built ?? word;
    if (!isPackageName(name) || NOT_NAMES.test(name) || (version === null && built === undefined)) continue;
    covered = start + match[0].length;
    result.push({ name, version, offset: start });
  }
  return result;
}
