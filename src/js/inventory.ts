import { builtinModules } from "node:module";
import path from "node:path";
import { z } from "zod";
import { globToRegExp } from "../asar/operations.ts";
import { defineOperation } from "../core/operation.ts";
import { Tally, printable } from "../core/printable.ts";
import { looksLikeSecret } from "../core/redact.ts";
import { type AppSource, withSource } from "../core/source.ts";
import { type Evidence, errorMessage } from "../core/types.ts";
import { MODULE_PATH, type PathMarker, isPackageName, licenseBanners, packageOfPath, pathMarkers } from "./modules.ts";
import { type Node, childrenOf, type ParsedFile, isJavaScript, lineIndex, parseFile } from "./parse.ts";
import { propertyName } from "./program.ts";
import { GAP, calleeName, dotted, keyName, literalText, properties, traverse } from "./traverse.ts";

const MAX_PARSE_BYTES = 48 * 1024 * 1024;
const MAX_UI = 60;

interface FileRow {
  path: string;
  bytes: number;
  minified: boolean | null;
  bundler: string | null;
  status: "parsed" | "parse_error" | "too_large" | "read_error";
  sourceMap: "inline" | "external" | null;
}

interface RouteRow {
  path: string;
  parent: string | null;
  kind: "object" | "jsx" | "create-route";
  confidence: "confirmed" | "inferred";
}

interface EndpointRow {
  kind: "http" | "websocket" | "event-source";
  scheme: string | null;
  host: string | null;
  path: string;
  query: string[];
  methods: string[];
  /** `call`: the argument of a request function. `literal`: a URL written in the code, which may never be requested. */
  seen: "call" | "literal";
}

const CATEGORIES = ["ui", "analyticsEvents", "featureFlags", "storageKeys", "environment", "errorCodes", "shortcuts"] as const;
type Category = (typeof CATEGORIES)[number];

interface Facts {
  modules: Map<string, { path: string; origin: "first-party" | "package"; package: string | null; marker: PathMarker["marker"]; file: string; line: number; endLine: number }>;
  packages: Tally<{ name: string }>;
  versions: Map<string, Set<string>>;
  evidencedBy: Map<string, Set<string>>;
  chunks: Tally<{ from: string; to: string; kind: "dynamic-import" | "worker" | "webpack-chunk"; resolved: boolean }>;
  routes: Tally<RouteRow>;
  endpoints: Tally<EndpointRow>;
  strings: Record<Category, Tally<Record<string, unknown>>>;
  suppressed: { count: number; evidence: Evidence[] };
  longUi: number;
  classNames: { uses: number; distinct: Set<string> };
  unresolved: Map<string, number>;
  webpackNumericModules: number;
}

function newFacts(): Facts {
  return {
    modules: new Map(),
    packages: new Tally(),
    versions: new Map(),
    evidencedBy: new Map(),
    chunks: new Tally(),
    routes: new Tally(),
    endpoints: new Tally(),
    strings: Object.fromEntries(CATEGORIES.map((category) => [category, new Tally()])) as Facts["strings"],
    suppressed: { count: 0, evidence: [] },
    longUi: 0,
    classNames: { uses: 0, distinct: new Set() },
    unresolved: new Map(),
    webpackNumericModules: 0,
  };
}

const bump = (map: Map<string, number>, key: string): void => void map.set(key, (map.get(key) ?? 0) + 1);

function suppress(facts: Facts, evidence: Evidence): void {
  facts.suppressed.count += 1;
  if (facts.suppressed.evidence.length < 50) facts.suppressed.evidence.push(evidence);
}

/** Gaps shown as `{…}`; null for a value that looks like a secret, which is counted where literals are visited. */
function show(text: string, max = 80): string | null {
  return printable(text.replaceAll(GAP, "{…}"), max);
}

/**
 * Short random tokens pass the general test, which starts at 24 characters. A run of 12 or more letters and digits that
 * keeps changing between lower case, upper case and digits is one; words in camel case change far less.
 */
function isShortToken(text: string): boolean {
  return (text.match(/[A-Za-z0-9]{12,}/g) ?? []).some((run) => {
    if (!/[a-z]/.test(run) || !/[A-Z]/.test(run) || !/\d\D+\d/.test(run)) return false;
    // A capital followed by small letters starts a word and is not counted.
    const changes = run.match(/[a-z](?=[A-Z0-9])|[A-Z](?=\d)|\d(?=[A-Za-z])/g)?.length ?? 0;
    return changes / (run.length - 1) >= 0.4;
  });
}

const isSecret = (text: string): boolean => looksLikeSecret(text) || isShortToken(text);

function addString(facts: Facts, category: Category, text: string, fields: Record<string, unknown>, field: string, evidence: Evidence): void {
  // Longer secrets are already counted where literals are visited.
  if ((category === "storageKeys" || category === "analyticsEvents") && isShortToken(text) && !looksLikeSecret(text)) return suppress(facts, evidence);
  const value = show(text, 100);
  if (value === null || value === "") return;
  facts.strings[category].add(`${JSON.stringify(fields)}${value}`, { [field]: value, ...fields }, evidence);
}

function addPackage(facts: Facts, name: string, by: string, version: string | null, evidence: Evidence): void {
  if (looksLikeSecret(name)) return;
  facts.packages.add(name, { name }, { ...evidence, note: by });
  let sources = facts.evidencedBy.get(name);
  if (!sources) facts.evidencedBy.set(name, (sources = new Set()));
  sources.add(by);
  if (version === null) return;
  let versions = facts.versions.get(name);
  if (!versions) facts.versions.set(name, (versions = new Set()));
  versions.add(version);
}

const BUILTINS = new Set(builtinModules);

function addSpecifier(facts: Facts, specifier: string, evidence: Evidence): void {
  if (/^(?:[./]|node:|#|~|@\/|[a-z]+:)/i.test(specifier) || specifier.includes(GAP)) return;
  const parts = specifier.split("/");
  const name = specifier.startsWith("@") ? `${parts[0]}/${parts[1] ?? ""}` : (parts[0] as string);
  if (isPackageName(name) && !BUILTINS.has(name)) addPackage(facts, name, "import specifier", null, evidence);
}

function addModule(facts: Facts, file: string, marker: Omit<PathMarker, "offset">): void {
  const name = show(marker.path, 200);
  if (name === null) return;
  const key = `${file}\n${name}`;
  if (facts.modules.has(key)) return;
  const owner = packageOfPath(marker.path);
  facts.modules.set(key, { path: name, origin: owner ? "package" : "first-party", package: owner?.name ?? null, marker: marker.marker, file, line: marker.line, endLine: marker.endLine });
}

function guessBundler(code: string, markers: readonly PathMarker[]): string | null {
  if (/__webpack_require__|webpackChunk/.test(code)) return "webpack";
  if (/\bparcelRequire/.test(code)) return "parcel";
  if (markers.some((marker) => marker.marker === "region") || /\b__commonJSMin\b|rolldown[-/:]runtime/.test(code)) return "rolldown";
  if (/__vite(?:Preload|__mapDeps)|__vite__/.test(code)) return "vite";
  if (markers.length > 0 || /\b__toESM\b|\b__commonJS\b|\b__toCommonJS\b/.test(code)) return "esbuild";
  return null;
}

/* ---- URLs and routes ---- */

const URL_TEXT = /^(https?|wss?):\/\/([^/?#\s]*)([^?#\s]*)(\?[^#\s]*)?/i;
const API_PATH = /^\/(?:api|apis|graphql|gql|rest|rpc|trpc|oauth2?|v\d+)(?:\/|$)/i;
const FILE_PATH = /^\/(?:usr|tmp|etc|var|bin|opt|home|proc|dev|Users|Library|Applications|System|Volumes)(?:\/|$)|\.(?:[cm]?js|ts|json|png|jpe?g|svg|gif|css|html|wasm|node|woff2?|mp3|wav|txt|log|db)$/i;
/** XML namespaces are identifiers written as URLs; nothing connects to them. */
const NAMESPACE_HOSTS = new Set(["www.w3.org", "schemas.openxmlformats.org", "schemas.microsoft.com", "schemas.xmlsoap.org", "purl.org", "ns.adobe.com"]);
/** UUIDs and generated class names trip the entropy test; they are still never printed, only not reported as secrets. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isBenign = (text: string): boolean => UUID.test(text) || (text.includes("__") && /^[\w-]+$/.test(text));
/** How far up the tree context is looked for: a long chain of operators nests once per term, and looking to the root each time is quadratic. */
const MAX_UP = 100;

/** Path segments that carry an identifier or a token are replaced by a placeholder. */
function cleanPath(text: string): string {
  return text
    .split("/")
    .map((segment) => {
      const plain = segment.replaceAll(GAP, "{…}");
      if (/^\d{4,}$|^[0-9a-f]{8}-[0-9a-f-]{27}$|^[0-9a-f]{16,}$/i.test(plain)) return "{id}";
      const mixed = plain.length >= 16 && /\d/.test(plain) && /[a-z]/.test(plain) && /[A-Z]/.test(plain);
      if (mixed || isSecret(plain)) return "{redacted}";
      // A long run of lower case and digits, or a very long one of letters alone, is a token rather than a word.
      return (/^[a-z0-9]{16,}$/.test(plain) && /\d/.test(plain) && /[a-z]/.test(plain)) || /^[a-z0-9]{32,}$/.test(plain) ? "{redacted}" : plain;
    })
    .join("/");
}

function queryNames(query: string): string[] {
  const names = query.slice(1).split("&").map((pair) => pair.split("=")[0] as string);
  return [...new Set(names.filter((name) => /^[\w.[\]-]{1,40}$/.test(name) && !looksLikeSecret(name)))].slice(0, 40);
}

function endpointOf(facts: Facts, text: string, kind: EndpointRow["kind"] | null, evidence: Evidence, method: string | null = null, seen: EndpointRow["seen"] = "literal", counted = false): void {
  if (text.length > 2000) return;
  let row: Omit<EndpointRow, "kind" | "methods" | "seen">;
  const url = URL_TEXT.exec(text);
  if (url) {
    const scheme = (url[1] as string).toLowerCase();
    const authority = url[2] as string;
    const at = authority.lastIndexOf("@");
    if (at >= 0 && !counted) suppress(facts, { ...evidence, note: "credentials in a URL" });
    const host = authority.slice(at + 1).replaceAll(GAP, "{…}").toLowerCase();
    if (host === "" || !/^(?:[a-z0-9._-]|\{…\})+(?::(?:\d+|\{…\}))?$|^\[[0-9a-f:]+\](?::\d+)?$/.test(host) || NAMESPACE_HOSTS.has(host) || looksLikeSecret(host)) return;
    kind ??= scheme.startsWith("ws") ? "websocket" : "http";
    row = { scheme, host, path: cleanPath(url[3] as string).slice(0, 200) || "/", query: queryNames(url[4] ?? "") };
  } else {
    const relative = /^((?:\u0000)?\/[\w.~%:@!$&'()*+,;=\/{}\u0000-]*)(\?[^#\s]*)?(?:#\S*)?$/.exec(text);
    if (!relative) return;
    kind ??= "http";
    row = { scheme: null, host: null, path: cleanPath(relative[1] as string).slice(0, 200), query: queryNames(relative[2] ?? "") };
  }
  const stored = facts.endpoints.add(`${kind} ${row.scheme} ${row.host} ${row.path}`, { kind, ...row, methods: [], seen }, evidence);
  if (seen === "call") stored.seen = "call";
  if (method && /^[A-Za-z]{3,7}$/.test(method) && !stored.methods.includes(method.toUpperCase())) stored.methods.push(method.toUpperCase());
  for (const name of row.query) if (stored.query.length < 40 && !stored.query.includes(name)) stored.query.push(name);
}

const ROUTE_KEYS = ["element", "component", "Component", "children", "lazy", "loader", "action", "errorElement"];
/** Keys that say what a route shows; only these, or a router call around the object, make it certain. */
const VIEW_KEYS = ["element", "component", "Component", "lazy"];
const ROUTER_CALL = /^(?:createBrowserRouter|createHashRouter|createMemoryRouter|createStaticRouter|createRouter|createRoute|createFileRoute|createLazyFileRoute|useRoutes|createRoutesFromElements|VueRouter|forRoot|forChild)$/;
const FILE_KEYS = ["isDirectory", "isFile", "isDir", "size", "mtime", "modifiedAt"];
const COOKIE_KEYS = ["maxAge", "expires", "httpOnly", "secure", "sameSite", "domain"];

/** Cookie options, JSON patch operations and file tree entries also have a `path` that starts with a slash. */
function isOtherPath(values: ReadonlyMap<string, Node>): boolean {
  if (COOKIE_KEYS.some((key) => values.has(key)) || /^(?:add|remove|replace|move|copy|test)$/.test(literalText(values.get("op")) ?? "")) return true;
  const isEntry = (entry: ReadonlyMap<string, Node>): boolean => FILE_KEYS.some((key) => entry.has(key)) || /^(?:file|directory|folder|dir)$/.test(literalText(entry.get("type")) ?? "");
  if (isEntry(values)) return true;
  const children = values.get("children");
  return children?.type === "ArrayExpression" && children.elements.some((child) => child?.type === "ObjectExpression" && isEntry(properties(child)));
}

function addRoute(facts: Facts, routes: Map<Node, string>, ancestors: readonly Node[], node: Node, text: string, kind: RouteRow["kind"], confirmed: boolean, evidence: Evidence): void {
  const value = show(cleanPath(text), 160);
  if (value === null) return;
  let parent: string | null = null;
  let routed = false;
  for (let index = ancestors.length - 1; index >= Math.max(0, ancestors.length - MAX_UP); index -= 1) {
    const ancestor = ancestors[index] as Node;
    parent ??= routes.get(ancestor) ?? null;
    routed ||= (ancestor.type === "CallExpression" || ancestor.type === "NewExpression") && ROUTER_CALL.test(calleeName(ancestor.callee) ?? "");
  }
  routes.set(node, value);
  const confidence = confirmed || routed ? "confirmed" : "inferred";
  facts.routes.add(`${kind} ${parent} ${value}`, { path: value, parent, kind, confidence }, evidence);
}

/* ---- the walk ---- */

const EVENT_CALL = /^(?:track|capture|logEvent|trackEvent|sendEvent|logAnalyticsEvent|recordEvent|track[A-Z]\w*Event)$/;
const FLAG_CALL = /^(?:useFeatureFlag\w*|isFeatureEnabled|getFeatureFlag\w*|useFeatureEnabled|useFeature|useFlag|getFlag|isFlagEnabled|useGate|checkGate|useExperiment|getExperiment)$/;
const UI_PROPS = new Set(["aria-label", "ariaLabel", "title", "placeholder", "label", "tooltip", "tooltipText", "alt"]);
const MENU_SIBLINGS = ["click", "role", "accelerator", "submenu", "value", "icon", "onSelect", "onClick"];
const KEY_NAME = /^(?:.|Enter|Escape|Esc|Tab|Space|Spacebar|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Arrow(?:Up|Down|Left|Right)|F\d{1,2}|Key[A-Z]|Digit\d|Numpad\w+|Slash|Comma|Period|Minus|Equal|Backslash|Backquote|Semicolon|Quote|Bracket(?:Left|Right))$/;
const HOTKEY = /^(?:(?:mod|cmd|command|ctrl|control|meta|alt|option|shift|super|win|cmdorctrl|commandorcontrol)\+){1,4}(?:[a-z0-9`\-=[\]\\;',./]|enter|return|escape|esc|tab|space|backspace|delete|up|down|left|right|arrow(?:up|down|left|right)|f\d{1,2}|plus|comma|period|slash)$/i;
const ERROR_PREFIX = /^(?:E|ERR)_[A-Z0-9_]{2,60}$/;
const CONSTANT = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const VERBS = new Set(["get", "post", "put", "patch", "delete", "head"]);

function isJsx(node: Node & { type: "CallExpression" }): boolean {
  const name = calleeName(node.callee);
  if (name === "jsx" || name === "jsxs" || name === "jsxDEV" || name === "_jsx" || name === "_jsxs") return true;
  return name === "createElement" && node.arguments.length >= 2 && (node.arguments[1]?.type === "ObjectExpression" || (node.arguments[1]?.type === "Literal" && node.arguments[1].value === null));
}

const modifierOf = (node: Node): string | null => (node.type === "MemberExpression" ? (/^(meta|ctrl|shift|alt)Key$/.exec(propertyName(node) ?? "")?.[1] ?? null) : null);

/** The modifiers an `||` asks for, when it asks for nothing but modifiers. */
function eitherModifier(node: Node): string[] | null {
  const found: string[] = [];
  const pending = [node];
  while (pending.length > 0) {
    const part = pending.pop() as Node;
    if (part.type === "LogicalExpression" && part.operator === "||") pending.push(part.left, part.right);
    else {
      const name = modifierOf(part);
      if (name === null || found.length > 8) return null;
      found.push(name);
    }
  }
  return found;
}

/** Whether a modifier key is read anywhere inside; an operand too large to search counts as if it were. */
function mentionsModifier(node: Node): boolean {
  let found = mentions.get(node);
  if (found === undefined) mentions.set(node, (found = searchModifier(node)));
  return found;
}

/** An operand is asked about once for every key test beside it. */
const mentions = new WeakMap<Node, boolean>();
/** The first two operands of an expression that read a modifier: enough to know whether another one does. */
const reading = new WeakMap<Node, Node[]>();

function otherMentionsModifier(expression: Node, child: Node): boolean {
  let found = reading.get(expression);
  if (!found) {
    found = [];
    for (const operand of childrenOf(expression)) if (found.length < 2 && mentionsModifier(operand)) found.push(operand);
    reading.set(expression, found);
  }
  return found.some((operand) => operand !== child);
}

function searchModifier(node: Node): boolean {
  const pending = [node];
  for (let seen = 0; pending.length > 0; seen += 1) {
    const part = pending.pop() as Node;
    // A destructured `metaKey` counts too.
    if (seen >= 200 || modifierOf(part) !== null || (part.type === "Identifier" && /^(?:meta|ctrl|shift|alt)Key$/.test(part.name))) return true;
    for (const child of childrenOf(part)) pending.push(child);
  }
  return false;
}

/**
 * Modifiers required, or ruled out, by the operands joined with `&&` to a key test or to a group around it. The other
 * side of an `||` is another way in, so nothing is taken from it. The list is null when it cannot be told: an operand
 * reads a modifier in some other way, anywhere else in the expression, or the climb was cut short.
 */
function modifiersAround(ancestors: readonly Node[], test: Node): { modifiers: string[] | null; excluded: string[] } {
  const required = new Set<string>();
  const excluded = new Set<string>();
  let child = test;
  let budget = 200;
  const floor = Math.max(0, ancestors.length - MAX_UP);
  let unknown = false;
  let index = ancestors.length - 1;
  for (; index >= floor; index -= 1) {
    const ancestor = ancestors[index] as Node;
    if (ancestor.type !== "LogicalExpression") break;
    if (ancestor.operator !== "&&") {
      child = ancestor;
      continue;
    }
    const pending: Node[] = [ancestor.left === child ? ancestor.right : ancestor.left];
    while (pending.length > 0 && budget-- > 0) {
      const part = pending.pop() as Node;
      const name = modifierOf(part);
      if (name !== null) required.add(name);
      else if (part.type === "UnaryExpression" && part.operator === "!") {
        const ruled = modifierOf(part.argument) ?? null;
        if (ruled !== null) excluded.add(ruled);
        else unknown ||= mentionsModifier(part);
      } else if (part.type === "LogicalExpression" && part.operator === "&&") pending.push(part.left, part.right);
      else {
        const either = eitherModifier(part);
        if (either) for (const name of either) required.add(name);
        else unknown ||= mentionsModifier(part);
      }
    }
    if (budget <= 0) {
      unknown = true;
      break;
    }
    child = ancestor;
  }
  // Above the && and || group, a modifier read elsewhere in the expression, as by a ternary's test, may still decide.
  for (; index >= 0 && !unknown; index -= 1) {
    const ancestor = ancestors[index] as Node;
    if (/(?:Statement|Declaration|FunctionExpression|Program)$/.test(ancestor.type)) break;
    unknown = index < floor || otherMentionsModifier(ancestor, child);
    child = ancestor;
  }
  return { modifiers: unknown ? null : [...required].sort(), excluded: [...excluded].sort() };
}

function analyse(facts: Facts, parsed: ParsedFile, files: ReadonlySet<string>): void {
  const { ast, file } = parsed;
  const at = (node: Node, note?: string): Evidence => parsed.at(node.start, note);
  const routes = new Map<Node, string>();
  /** Objects already read as JSX props, so they are not read again as plain objects. */
  const jsxProps = new Set<Node>();
  /** Literals that are routes, so they do not also count as endpoints. */
  const consumed = new Set<Node>();

  const ui = (node: Node | undefined, prop: string): void => {
    if (!node) return;
    if (node.type === "ArrayExpression") {
      for (const item of node.elements) if (item && item.type !== "SpreadElement" && item.type !== "ArrayExpression") ui(item as Node, prop);
      return;
    }
    if (node.type === "ConditionalExpression") {
      ui(node.consequent, prop);
      ui(node.alternate, prop);
      return;
    }
    const text = literalText(node);
    if (text === null || !/\p{L}{2}/u.test(text)) return;
    const clean = text.replaceAll(GAP, "{…}").replace(/\s+/g, " ").trim();
    if (clean.length > MAX_UI) facts.longUi += 1;
    else addString(facts, "ui", clean, { prop }, "text", at(node));
  };

  const classes = (node: Node): void => {
    const text = literalText(node);
    if (text === null) return;
    for (const name of text.split(/[\s\u0000]+/)) {
      if (name === "") continue;
      facts.classNames.uses += 1;
      if (facts.classNames.distinct.size < 200_000) facts.classNames.distinct.add(name);
    }
  };

  const jsx = (call: Node & { type: "CallExpression" }, ancestors: readonly Node[]): void => {
    const [type, props] = call.arguments as Node[];
    if (calleeName(call.callee) === "createElement") for (const child of call.arguments.slice(2)) ui(child as Node, "children");
    if (props?.type !== "ObjectExpression") return;
    jsxProps.add(props);
    const values = properties(props);
    for (const [key, value] of values) {
      if (key === "children") ui(value, "children");
      else if (UI_PROPS.has(key)) ui(value, key === "ariaLabel" ? "aria-label" : key);
      else if (key === "className" || key === "class") classes(value);
    }
    const pathNode = values.get("path");
    const text = literalText(pathNode);
    const keys = ["element", "component", "render"].filter((key) => values.has(key));
    // An icon or a file row can have a `path` prop; a route also says what to show there.
    const routeTag = type !== undefined && /Route$/.test(dotted(type) ?? "");
    if (pathNode && text !== null && (keys.length > 0 || routeTag)) {
      consumed.add(pathNode);
      addRoute(facts, routes, ancestors, call, text, "jsx", VIEW_KEYS.some((key) => values.has(key)), at(call));
    }
  };

  const objectRoute = (node: Node & { type: "ObjectExpression" }, ancestors: readonly Node[]): void => {
    const values = properties(node);
    const label = values.get("label");
    if (label && MENU_SIBLINGS.some((key) => values.has(key))) ui(label, "label");
    const pathNode = values.get("path");
    const text = literalText(pathNode);
    if (!pathNode || text === null || jsxProps.has(node)) return;
    const keys = ROUTE_KEYS.filter((key) => values.has(key));
    if (isOtherPath(values)) {
      consumed.add(pathNode);
      return;
    }
    const nested = ancestors.slice(-MAX_UP).some((ancestor) => routes.has(ancestor));
    if (values.has("method") || API_PATH.test(text)) {
      consumed.add(pathNode);
      endpointOf(facts, text, null, at(pathNode), literalText(values.get("method")));
    } else if ((text.startsWith("/") && !FILE_PATH.test(text) && !/\s/.test(text)) || (nested && keys.length > 0)) {
      consumed.add(pathNode);
      addRoute(facts, routes, ancestors, node, text, "object", VIEW_KEYS.some((key) => values.has(key)), at(node));
    }
  };

  const storage = (store: string, key: Node | undefined, evidence: Evidence): void => {
    const text = literalText(key);
    if (text === null) bump(facts.unresolved, "storage keys");
    else addString(facts, "storageKeys", text, { store }, "key", evidence);
  };

  const request = (urlNode: Node | undefined, kind: EndpointRow["kind"] | null, method: string | null): void => {
    const text = literalText(urlNode);
    if (!urlNode || text === null) bump(facts.unresolved, "request URLs");
    else {
      consumed.add(urlNode);
      // A single literal that looks like a secret is also counted where literals are visited.
      const counted = (urlNode.type === "Literal" || urlNode.type === "TemplateLiteral") && looksLikeSecret(text);
      endpointOf(facts, text, kind, at(urlNode), method, "call", counted);
    }
  };

  const call = (node: Node & { type: "CallExpression" }, ancestors: readonly Node[]): void => {
    if (isJsx(node)) return jsx(node, ancestors);
    const name = calleeName(node.callee);
    const [first, second] = node.arguments as Node[];
    const text = literalText(first);
    const callee = node.callee.type === "Super" ? null : dotted(node.callee);
    if (name === "require" && node.callee.type === "Identifier" && text !== null) addSpecifier(facts, text, at(node));
    if (callee === "__webpack_require__.e" && first?.type === "Literal") {
      const to = show(String(first.value));
      if (to !== null) facts.chunks.add(`${file} webpack ${to}`, { from: file, to, kind: "webpack-chunk", resolved: false }, at(node));
    }
    if (name === "createRoute" || name === "createFileRoute" || name === "createLazyFileRoute") {
      const target = first?.type === "ObjectExpression" ? properties(first).get("path") : first;
      const value = literalText(target);
      if (target && value !== null) {
        consumed.add(target);
        addRoute(facts, routes, ancestors, node, value, "create-route", true, at(node));
      }
    }
    if (name === "fetch") request(first, null, second ? literalText(properties(second).get("method")) : null);
    else if (callee === "axios" && first?.type === "ObjectExpression") request(properties(first).get("url"), null, literalText(properties(first).get("method")));
    else if (name !== null && VERBS.has(name) && node.callee.type === "MemberExpression" && text !== null) {
      const object = dotted(node.callee.object as Node) ?? "";
      if (/(?:axios|api|http|client)$/i.test(object) ? /^(?:\/|\u0000|https?:)/.test(text) : API_PATH.test(text)) request(first, null, name);
    }
    if (callee && /(?:^|\.)(?:localStorage|sessionStorage)\.(?:getItem|setItem|removeItem)$/.test(callee)) storage(callee.includes("session") ? "sessionStorage" : "localStorage", first, at(node));
    else if (callee && /(?:^|\.)indexedDB\.(?:open|deleteDatabase)$/.test(callee)) storage("indexedDB", first, at(node));
    else if (name === "createObjectStore") storage("indexedDB store", first, at(node));
    if (name !== null && EVENT_CALL.test(name)) {
      const values = first?.type === "ObjectExpression" ? properties(first) : null;
      const event = values ? literalText(values.get("event") ?? values.get("name") ?? values.get("eventName")) : text;
      if (event !== null && /\p{L}/u.test(event) && event.length <= 80 && !event.includes("\n")) addString(facts, "analyticsEvents", event, {}, "name", at(node));
    }
    if (name !== null && FLAG_CALL.test(name) && text !== null && /^[\w.:/-]{2,80}$/.test(text)) addString(facts, "featureFlags", text, {}, "key", at(node));
  };

  const environment = (name: string, source: string, evidence: Evidence): void => {
    if (/^[A-Za-z_]\w{0,80}$/.test(name)) addString(facts, "environment", name, { source }, "name", evidence);
  };

  const shortcut = (side: Node, value: Node, comparison: Node, ancestors: readonly Node[]): void => {
    if (side.type !== "MemberExpression") return;
    const property = propertyName(side);
    const text = literalText(value);
    if ((property !== "key" && property !== "code") || text === null || !KEY_NAME.test(text)) return;
    // Only an equality test says which modifiers go with the key; a `!==` guard or a switch case does not.
    const known = comparison.type === "BinaryExpression" && comparison.operator.startsWith("=");
    const { modifiers, excluded } = known ? modifiersAround(ancestors, comparison) : { modifiers: null, excluded: [] };
    addString(facts, "shortcuts", text === " " ? "Space" : text, { source: `event.${property}`, ...(modifiers ? { modifiers } : {}), ...(excluded.length > 0 ? { excluded } : {}) }, "key", at(value));
  };

  traverse(ast, (node, ancestors) => {
    const parent = ancestors.at(-1);
    switch (node.type) {
      case "ImportDeclaration":
      case "ExportNamedDeclaration":
      case "ExportAllDeclaration":
        if (node.source) addSpecifier(facts, String(node.source.value), at(node));
        break;
      case "ImportExpression": {
        const text = literalText(node.source);
        if (text === null || text.includes(GAP)) {
          bump(facts.unresolved, "dynamic import targets");
          break;
        }
        addSpecifier(facts, text, at(node));
        addChunk(facts, files, file, text, "dynamic-import", at(node));
        break;
      }
      case "NewExpression": {
        const name = calleeName(node.callee);
        const [first] = node.arguments as Node[];
        if (name === "WebSocket") request(first, "websocket", null);
        else if (name === "EventSource") request(first, "event-source", null);
        else if (name === "Dexie") storage("indexedDB", first, at(node));
        else if (name === "Worker" || name === "SharedWorker") {
          const url = first?.type === "NewExpression" && calleeName(first.callee) === "URL" ? (first.arguments[0] as Node) : first;
          const text = literalText(url);
          if (text !== null && !text.includes(GAP) && isJavaScript(text)) addChunk(facts, files, file, text, "worker", at(node));
        } else if (name?.endsWith("Error")) {
          const text = literalText(first);
          if (text !== null && CONSTANT.test(text)) addString(facts, "errorCodes", text, {}, "code", at(node));
        }
        break;
      }
      case "CallExpression":
        call(node, ancestors);
        break;
      case "ObjectExpression":
        objectRoute(node, ancestors);
        break;
      case "Property": {
        const key = keyName(node);
        // webpack development builds and esbuild wrappers key each module by its path.
        if (key !== null && (node.value.type === "FunctionExpression" || node.value.type === "ArrowFunctionExpression") && key.includes("/") && key.length < 300 && MODULE_PATH.test(key)) {
          addModule(facts, file, { path: key.replace(/^\.\//, ""), marker: "module-key", line: parsed.at(node.start).line ?? 1, endLine: parsed.at(node.end).line ?? 1 });
        } else if (key !== null && /^\d+$/.test(key) && node.value.type !== "Literal" && /Function/.test(node.value.type)) facts.webpackNumericModules += 1;
        else if (key === "code") {
          const text = literalText(node.value);
          if (text !== null && CONSTANT.test(text)) addString(facts, "errorCodes", text, {}, "code", at(node));
        }
        break;
      }
      case "MemberExpression": {
        const chain = dotted(node);
        if (chain === null) break;
        const env = /^(process\.env|import\.meta\.env)\.([^.]+)$/.exec(chain);
        if (env) environment(env[2] as string, env[1] as string, at(node));
        const stored = /^(?:window\.)?(localStorage|sessionStorage)\.([^.]+)$/.exec(chain);
        const isCall = parent?.type === "CallExpression" && parent.callee === node;
        if (stored && !isCall && !/^(?:getItem|setItem|removeItem|clear|key|length)$/.test(stored[2] as string)) addString(facts, "storageKeys", stored[2] as string, { store: stored[1] }, "key", at(node));
        break;
      }
      case "VariableDeclarator":
        if (node.id.type === "ObjectPattern" && node.init) {
          const source = dotted(node.init);
          if (source !== "process.env" && source !== "import.meta.env") break;
          for (const property of node.id.properties) {
            if (property.type === "Property" && property.key.type === "Identifier" && !property.computed) environment(property.key.name, source, parsed.at(property.start));
          }
        }
        break;
      case "BinaryExpression": {
        if (!/^[!=]==?$/.test(node.operator) || node.left.type === "PrivateIdentifier") break;
        shortcut(node.left, node.right, node, ancestors);
        shortcut(node.right, node.left, node, ancestors);
        const code = literalText(node.right);
        if (node.left.type === "MemberExpression" && propertyName(node.left) === "code" && code !== null && CONSTANT.test(code)) addString(facts, "errorCodes", code, {}, "code", at(node));
        break;
      }
      case "SwitchStatement": {
        if (node.discriminant.type !== "MemberExpression") break;
        for (const item of node.cases) if (item.test) shortcut(node.discriminant, item.test, node, []);
        break;
      }
      case "Literal":
      case "TemplateLiteral": {
        const text = literalText(node);
        if (text === null || text.length < 2) break;
        if (text.length >= 8 && text.length <= 20_000 && looksLikeSecret(text)) {
          if (!isBenign(text)) suppress(facts, at(node));
          break;
        }
        if (consumed.has(node)) break;
        // Parts of a concatenation are read with the whole of it.
        if (parent?.type === "BinaryExpression" && parent.operator === "+") break;
        if (URL_TEXT.test(text) || API_PATH.test(text)) endpointOf(facts, text, null, at(node));
        else if (ERROR_PREFIX.test(text)) addString(facts, "errorCodes", text, {}, "code", at(node));
        else if (text.length <= 40 && HOTKEY.test(text)) addString(facts, "shortcuts", text.toLowerCase(), { source: "hotkey string", modifiers: [] }, "key", at(node));
        break;
      }
    }
    if (node.type === "BinaryExpression" && node.operator === "+" && !(parent?.type === "BinaryExpression" && parent.operator === "+") && !consumed.has(node)) {
      const text = literalText(node);
      if (text !== null && (URL_TEXT.test(text) || API_PATH.test(text))) endpointOf(facts, text, null, at(node));
    }
  });
}

function addChunk(facts: Facts, files: ReadonlySet<string>, from: string, specifier: string, kind: "dynamic-import" | "worker", evidence: Evidence): void {
  let to = specifier;
  let resolved = false;
  if (specifier.startsWith(".")) {
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier));
    const found = [base, `${base}.js`, `${base}.cjs`, `${base}.mjs`, `${base}/index.js`].find((candidate) => files.has(candidate));
    if (found !== undefined) [to, resolved] = [found, true];
  }
  const shown = show(to, 200);
  if (shown !== null) facts.chunks.add(`${from} ${kind} ${shown}`, { from, to: shown, kind, resolved }, evidence);
}

async function packageVersions(source: AppSource, names: readonly string[]): Promise<Map<string, { version: string; file: string }>> {
  const manifests = new Map<string, string>();
  for (const { path: file } of source.files) {
    const match = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\/package\.json$/.exec(file);
    const name = match?.[1];
    // The shallowest copy is the one most imports reach.
    if (name && (manifests.get(name)?.length ?? Number.POSITIVE_INFINITY) > file.length) manifests.set(name, file);
  }
  const result = new Map<string, { version: string; file: string }>();
  for (const name of names) {
    const file = manifests.get(name);
    if (!file) continue;
    try {
      const { version } = JSON.parse(await source.readText(file)) as { version?: unknown };
      if (typeof version === "string" && /^\d[\w.+-]{0,40}$/.test(version)) result.set(name, { version, file });
    } catch {
      // A broken manifest only costs the version.
    }
  }
  return result;
}

export const jsInventory = defineOperation({
  name: "js.inventory",
  title: "Inventory the JavaScript of an application",
  description: "Lists what an application's JavaScript says about itself: bundled modules and packages, lazy chunks, client routes, endpoints, UI labels, analytics events, feature flags, storage keys, environment variables, error codes and shortcuts. Never returns code; secret-looking literals are only counted. Nothing is executed.",
  input: {
    target: z.string().min(1).describe("Path to an .asar archive, an installed Electron application or a directory of JavaScript files"),
    glob: z.string().optional().describe("Only files whose path matches this glob, for example dist/**/*.js"),
    include_node_modules: z.boolean().default(false).describe("Also read files under node_modules"),
    max_strings: z.number().int().positive().default(500).describe("Most rows returned per string category, most frequent first"),
  },
  positional: ["target"],
  run: async (input, { policy }) =>
    withSource(policy, input.target, async (source) => {
      const pattern = input.glob === undefined ? null : globToRegExp(input.glob);
      const all = source.files.filter((entry) => isJavaScript(entry.path));
      const matching = all.filter((entry) => pattern?.test(entry.path) ?? true);
      const selected = matching.filter((entry) => input.include_node_modules || !/(?:^|\/)node_modules\//.test(entry.path));
      const names = new Set(source.files.map((entry) => entry.path));
      const facts = newFacts();
      const files: FileRow[] = [];
      const limitations = [...source.problems];

      // One file at a time: only the extracted facts outlive each syntax tree.
      for (const entry of selected) {
        const row: FileRow = { path: entry.path, bytes: entry.size, minified: null, bundler: null, status: "parsed", sourceMap: null };
        files.push(row);
        if (entry.size > MAX_PARSE_BYTES) {
          row.status = "too_large";
          continue;
        }
        let code: string;
        try {
          code = await source.readText(entry.path);
        } catch (error) {
          row.status = "read_error";
          limitations.push(`Could not read ${entry.path}: ${errorMessage(error)}`);
          continue;
        }
        const position = lineIndex(code);
        const lastLine = position(code.length).line;
        row.minified = code.length > 1000 && code.length / lastLine > 200;
        const markers = pathMarkers(code, (offset) => position(offset).line, lastLine);
        row.bundler = guessBundler(code, markers);
        const map = code.lastIndexOf("//# sourceMappingURL=");
        if (map >= 0 && (map === 0 || code[map - 1] === "\n" || code[map - 1] === ";")) row.sourceMap = code.startsWith("data:", map + 21) ? "inline" : "external";
        const evidence = (offset: number): Evidence => ({ file: entry.path, ...position(offset), offset });
        for (const marker of markers) {
          addModule(facts, entry.path, marker);
          const owner = packageOfPath(marker.path);
          if (owner) addPackage(facts, owner.name, "module path", owner.version, evidence(marker.offset));
        }
        for (const banner of licenseBanners(code)) addPackage(facts, banner.name, "license banner", banner.version, evidence(banner.offset));
        try {
          analyse(facts, parseFile(entry.path, code), names);
        } catch (error) {
          row.status = "parse_error";
          limitations.push(`Not analysed, could not parse ${entry.path}: ${errorMessage(error).slice(0, 120)}`);
        }
      }
      // Module keys are only seen in the syntax tree.
      for (const module of facts.modules.values()) {
        const owner = module.marker === "module-key" ? packageOfPath(module.path) : null;
        if (owner) addPackage(facts, owner.name, "module path", owner.version, { file: module.file, line: module.line });
      }

      const packages = facts.packages.list();
      const manifests = await packageVersions(source, packages.map((row) => row.name));
      const skippedModules = matching.length - selected.length;
      if (skippedModules > 0) limitations.push(`${skippedModules} JavaScript files under node_modules were not read; set include_node_modules to read them.`);
      if (all.length === 0) limitations.push("No JavaScript files in the target.");
      for (const row of files) if (row.status === "too_large") limitations.push(`Not analysed, larger than ${MAX_PARSE_BYTES} bytes: ${row.path}`);
      for (const [what, count] of facts.unresolved) limitations.push(`${count} ${what} are computed at run time and are not listed.`);
      if (facts.webpackNumericModules > 0) limitations.push(`${facts.webpackNumericModules} bundled functions are keyed by number only, so their module paths are unknown.`);
      limitations.push(
        "Static reading of literals only: values built at run time, loaded from a server, or held in variables are missed.",
        "Shortcut modifiers are read from the && operands around a key test only, and left out where they cannot be told; nested if, switch and early returns are not followed.",
        "Calls are recognised by name (track, fetch, jsx and the like); renamed helpers in minified code are missed, and unrelated functions with these names are included.",
      );
      const strings = Object.fromEntries(CATEGORIES.map((category) => [category, facts.strings[category].list(input.max_strings)])) as Record<Category, unknown[]>;
      const totals = Object.fromEntries(CATEGORIES.map((category) => [category, { distinct: facts.strings[category].size, occurrences: facts.strings[category].occurrences }]));
      for (const category of CATEGORIES) if (facts.strings[category].size > input.max_strings) limitations.push(`Only ${input.max_strings} of ${facts.strings[category].size} ${category} rows are returned; raise max_strings for the rest.`);

      return {
        data: {
          files,
          modules: [...facts.modules.values()],
          packages: packages.map((row) => {
            const manifest = manifests.get(row.name);
            const versions = [...new Set([...(facts.versions.get(row.name) ?? []), ...(manifest ? [manifest.version] : [])])];
            return { ...row, versions, evidencedBy: [...(facts.evidencedBy.get(row.name) ?? [])], ...(manifest ? { manifest: manifest.file } : {}) };
          }),
          chunks: facts.chunks.list(),
          routes: facts.routes.list(),
          endpoints: facts.endpoints.list(),
          strings,
          totals: { ...totals, longUiStringsOmitted: facts.longUi, classNames: { uses: facts.classNames.uses, distinct: facts.classNames.distinct.size } },
          suppressed: facts.suppressed,
        },
        limitations,
      };
    }),
});
