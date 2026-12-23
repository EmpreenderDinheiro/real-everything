import { createHash } from "node:crypto";
import path from "node:path";
import postcss, { type AtRule, type Rule } from "postcss";
import valueParser from "postcss-value-parser";
import { z } from "zod";
import { defineOperation } from "../core/operation.ts";
import { Tally, printable } from "../core/printable.ts";
import { withSource } from "../core/source.ts";
import { type Evidence, errorMessage } from "../core/types.ts";
import { COLOR_FUNCTIONS, colorFromFunction, colorFromWord } from "./colors.ts";

const MAX_CSS_BYTES = 32 * 1024 * 1024;
const MAX_VALUE = 300;
const REM_PX = 16;
/** A list of themes multiplies every declaration under it, so the copies and the rows are both limited. */
const MAX_THEME_COPIES = 500_000;
const MAX_PROPERTY_ROWS = 10_000;
/** Conditions are repeated in keys and labels; past this length they are cut, and told apart by a digest. */
const MAX_CONDITION = 200;

export type TokenKind = "color" | "length" | "duration" | "easing" | "shadow" | "font" | "number" | "other";

/** One theme, or component rule, under one condition. Built once and shared by every declaration there. */
interface Target {
  /** As reported: the theme, and the condition it sits under. */
  label: string;
  /** The theme table its definitions are looked up in; null for a component rule. */
  table: string | null;
}

interface Definition {
  targets: readonly Target[];
  name: string;
  raw: string;
  context: Context;
  evidence: Evidence;
}

interface Use {
  property: string;
  value: string;
  context: Context;
  evidence: Evidence;
}

interface Sheet {
  path: string;
  bytes: number;
  rules: number;
  declarations: number;
  customProperties: number;
  status: "parsed" | "parse_error";
}

/* ---- where a declaration applies ---- */

export interface Place {
  /** Theme tables the rule's definitions belong to; empty for a component rule, whose definitions stay its own. */
  themes: string[];
  /** Theme its var() is looked up in. */
  lookup: string;
  /** Media and container queries it sits under, other than the colour scheme, cut when long. */
  condition: string;
  /** Tells conditions apart: the whole text while it is short. */
  conditionKey: string;
  scheme: string;
}

/** The names a rule's var() can see: its own, then those of its theme. */
export interface Context {
  key: string;
  get(name: string): string | undefined;
}

/** `:not(.dark)` says where a rule does not apply, so it must not count as `.dark`. */
function withoutNot(selector: string): string {
  let result = "";
  let depth = 0;
  for (let index = 0; index < selector.length; index += 1) {
    if (depth === 0 && selector[index] === ":" && selector.slice(index, index + 5).toLowerCase() === ":not(") {
      depth = 1;
      index += 4;
    } else if (depth === 0) result += selector[index];
    else if (selector[index] === "(") depth += 1;
    else if (selector[index] === ")") depth -= 1;
  }
  return result;
}

const THEME_ATTRIBUTE = /\[data-(?:theme|mode|color-scheme)\s*[~|^$*]?=\s*["']?([\w-]{1,30})/;
/** A selector for the whole page in some theme, not for something inside it. */
const THEME_ROOT = /^(?:\*|(?:html|body)?(?::root|:host|\.dark|\.light|\[data-(?:theme|mode|color-scheme)[^\]]{0,60}\])*)(?:::?(?:before|after|backdrop))?$/;

/** `:where()` and `:is()` only change how much a selector weighs: their contents are read in their place. */
function selectorParts(selector: string): string[] {
  return postcss.list.comma(selector).flatMap((raw) => {
    const part = withoutNot(raw).trim();
    const whole = /^:(?:where|is)\(([^()]*)\)$/i.exec(part)?.[1];
    const parts = whole === undefined ? [part.replace(/:(?:where|is)\(\s*([^(),\s]+)\s*\)/gi, "$1")] : postcss.list.comma(whole);
    return parts.map((item) => item || ":root");
  });
}

function themeName(part: string): string | null {
  const theme = THEME_ATTRIBUTE.exec(part)?.[1];
  if (theme) return theme === "default" ? ":root" : `[data-theme=${theme}]`;
  if (/\.dark(?![\w-])/.test(part)) return ".dark";
  return /\.light(?![\w-])/.test(part) ? ".light" : null;
}

interface SelectorThemes {
  /** The theme every part of the list is under; null when some part has none. */
  lookup: string | null;
  /** Themes the list styles the whole page in. */
  roots: string[];
  /** The same for parts written as `&…`, null standing for the theme of the rule around. */
  nested: (string | null)[];
}

/** A list of thousands of parts around many small rules is quadratic unless each rule is read once. */
const selectorThemes = new WeakMap<Rule, SelectorThemes>();
const MAX_THEMES = 32;

function themesOf(rule: Rule): SelectorThemes {
  let found = selectorThemes.get(rule);
  if (found) return found;
  const parts = selectorParts(rule.selector);
  const names = parts.map(themeName);
  const roots = new Set<string>();
  const nested = new Set<string | null>();
  parts.forEach((part, index) => {
    const name = names[index] ?? null;
    if (THEME_ROOT.test(part)) roots.add(name ?? ":root");
    if (part.startsWith("&") && THEME_ROOT.test(part.slice(1))) nested.add(name);
  });
  found = { lookup: names.every((name) => name !== null) ? (names[0] ?? null) : null, roots: [...roots].slice(0, MAX_THEMES), nested: [...nested].slice(0, MAX_THEMES) };
  selectorThemes.set(rule, found);
  return found;
}

/** What a block inherits from the ones around it. */
interface Level {
  place: Place;
  /** The theme of the nearest rule that names one. */
  named: string | null;
  ruled: boolean;
  conditions: number;
}

const OUTSIDE: Level = { place: { themes: [":root"], lookup: ":root", condition: "", conditionKey: "", scheme: "" }, named: null, ruled: false, conditions: 0 };
/** Each block is worked out once, from its parent: repeating the outer levels for every inner rule is quadratic. */
const levels = new WeakMap<object, Level>();
const MAX_CONDITIONS = 8;

function levelInside(outer: Level, node: postcss.Container | postcss.Document): Level {
  if (node.type === "atrule") {
    const at = node as AtRule;
    const scheme = /prefers-color-scheme\s*:\s*(dark|light)/i.exec(at.params)?.[1]?.toLowerCase();
    // The outermost colour scheme is the one that counts.
    if (scheme) return outer.place.scheme === "" ? { ...outer, place: { ...outer.place, scheme } } : outer;
    const conditional = (/^(?:media|container)$/i.test(at.name) && !/^\s*(?:screen|all)\s*$/i.test(at.params)) || (/^supports$/i.test(at.name) && /(?:^|[\s(])not[\s(]/i.test(at.params));
    if (!conditional) return outer;
    const join = (before: string, next: string): string => (before === "" ? next : `${before} ${next}`);
    const name = `@${at.name.toLowerCase()}`;
    // Only the label is cut. The key covers all of every condition, so that two that differ anywhere stay apart.
    let { condition } = outer.place;
    if (outer.conditions <= MAX_CONDITIONS) condition = join(condition, outer.conditions === MAX_CONDITIONS ? "…" : `${name} ${at.params.slice(0, MAX_CONDITION)}`);
    if (condition.length > MAX_CONDITION) condition = `${condition.slice(0, MAX_CONDITION)}…`;
    let conditionKey = join(outer.place.conditionKey, `${name} ${at.params}`);
    if (conditionKey.length > MAX_CONDITION) conditionKey = createHash("sha256").update(conditionKey).digest("base64");
    return { ...outer, conditions: outer.conditions + 1, place: { ...outer.place, condition, conditionKey } };
  }
  if (node.type !== "rule") return outer;
  const own = themesOf(node as Rule);
  // A rule inside another is about part of the page, unless `&` keeps it on the root.
  let themes = own.roots;
  if (outer.ruled) {
    themes = own.nested.length === 0 ? [] : [...new Set(outer.place.themes.flatMap((theme) => own.nested.map((name) => name ?? theme)))].slice(0, MAX_THEMES);
  }
  const named = own.lookup ?? outer.named;
  // A list such as `:root, [data-theme=ocean]` is the base theme as well.
  const lookup = themes.includes(":root") ? ":root" : (named ?? ":root");
  return { ...outer, named, ruled: true, place: { ...outer.place, themes, lookup } };
}

export function placeOf(rule: postcss.Container | postcss.Document | undefined): Place {
  const pending: (postcss.Container | postcss.Document)[] = [];
  let level: Level | undefined;
  for (let node = rule; node && node.type !== "root" && !(level = levels.get(node)); node = node.parent) pending.push(node);
  level ??= OUTSIDE;
  for (let index = pending.length - 1; index >= 0; index -= 1) {
    const node = pending[index] as postcss.Container | postcss.Document;
    levels.set(node, (level = levelInside(level, node)));
  }
  return level.place;
}

const schemed = (scheme: string, theme: string): string => (scheme === "" ? theme : `prefers-color-scheme: ${scheme} ${theme}`);

const tableKey = (place: Place, theme: string): string => (place.conditionKey === "" ? theme : `${place.conditionKey}|${theme}`);

/** Where to look, nearest first: the colour scheme's own tables, then the theme's, then the root; conditional ones before plain. */
function tablesFor(place: Place): string[] {
  const names = [...new Set([...(place.scheme === "" ? [] : [schemed(place.scheme, place.lookup), schemed(place.scheme, ":root")]), place.lookup, ":root"])];
  // A light theme under its own attribute stands in only for what :root does not say.
  if (place.lookup === ":root") names.push("[data-theme=light]", ".light");
  return place.conditionKey === "" ? names : [...names.map((name) => tableKey(place, name)), ...names];
}

/* ---- var() ---- */

/** Characters of var() text that may be read for one value, and for all values together. */
const MAX_VALUE_TEXT = 20_000;
const MAX_TOTAL_TEXT = 200_000_000;
/** What starting to parse a text costs, however short it is. */
const STEP_COST = 100;

/** Given up at a limit. It has a value, so neither a fallback nor "not defined" may stand in for it. */
const CUT = Symbol("cut");
/** What the parent element has, which is not known here: a fallback would be a guess. */
const INHERITED = Symbol("inherited");
type Resolved = string | typeof CUT | typeof INHERITED | null;

/** Follows var() chains. A visited set stops cycles, and budgets stop exponential expansion and hopeless chains. */
/** `own` is the name being defined, if any: a value that leads back to it is a cycle. */
export function resolver(): (value: string, context: Context, own?: string) => Resolved {
  const memo = new Map<string, string>();
  /** Whole values, failures included, so a hopeless chain used by many rules is followed once. */
  const results = new Map<string, Resolved>();
  let total = MAX_TOTAL_TEXT;
  const resolve = (value: string, context: Context, own?: string): Resolved => {
    let budget = 200;
    let characters = MAX_VALUE_TEXT;
    /** Names being followed, with their depth. */
    const visiting = new Map<string, number>();
    /** Depth of the outermost name of a cycle that is being left. */
    let loop = Infinity;
    if (own !== undefined) visiting.set(own, 0);
    const expand = (text: string): Resolved => {
      if (!text.includes("var(")) return text.length > MAX_VALUE ? CUT : text;
      if (text.length > 4000 || budget-- <= 0 || (characters -= text.length) < 0 || (total -= text.length + STEP_COST) < 0) return CUT;
      const parsed = valueParser(text);
      /** Set to what the whole text comes to when one of its var() has no text. */
      let stopped: Exclude<Resolved, string> | undefined;
      parsed.walk((node) => {
        if (node.type !== "function" || node.value.toLowerCase() !== "var") return;
        const name = node.nodes[0]?.value ?? "";
        const comma = node.nodes.findIndex((part) => part.type === "div" && part.value === ",");
        const fallback = comma < 0 ? null : valueParser.stringify(node.nodes.slice(comma + 1));
        let result: Resolved = null;
        const key = `${context.key}\n${name}`;
        const known = memo.get(key);
        const next = known === undefined ? context.get(name) : undefined;
        const depth = visiting.get(name);
        if (known !== undefined) result = known;
        else if (next !== undefined && /^inherit(?:\s*!important)?$/i.test(next)) result = INHERITED;
        else if (depth !== undefined) loop = Math.min(loop, depth);
        else if (next !== undefined && visiting.size >= 32) result = CUT;
        else if (next !== undefined) {
          const level = visiting.size;
          visiting.set(name, level);
          result = expand(next);
          visiting.delete(name);
          // No name in a cycle has a value, whatever fallbacks the cycle has inside; one outside still counts.
          if (loop <= level) {
            if (result !== CUT) result = null;
            if (loop === level) loop = Infinity;
          }
          // Only successes are remembered: a failure may depend on the path taken.
          if (typeof result === "string") memo.set(key, result);
        }
        if (result === null && fallback !== null) result = expand(fallback);
        if (typeof result !== "string") {
          // The rest is still read, because it may close a cycle. A missing value decides, whatever else there is.
          if (stopped !== null) stopped = result;
          return false;
        }
        Object.assign(node, { type: "word", value: result, nodes: undefined });
        return false;
      });
      if (stopped !== undefined) return stopped;
      const result = parsed.toString().trim();
      return result.length > MAX_VALUE ? CUT : result;
    };
    const result = expand(value);
    return own !== undefined && loop === 0 && result !== CUT ? null : result;
  };
  return (value, context, own) => {
    if (!value.includes("var(")) return value.length > MAX_VALUE ? CUT : value;
    const key = `${context.key}\n${own ?? ""}\n${value}`;
    let result = results.get(key);
    if (result === undefined) results.set(key, (result = resolve(value, context, own)));
    return result;
  };
}

/* ---- values ---- */

// Written so that no two parts can match the same digits, which keeps long runs linear.
const NUMBER = "-?(?:\\d+(?:\\.\\d+)?|\\.\\d+)";
const TIME = new RegExp(`^(${NUMBER})(ms|s)$`, "i");
const LENGTH = new RegExp(`^${NUMBER}(?:e-?\\d+)?(px|rem|em|%|vh|vw|ch|ex|pt|dvh|dvw|svh|lvh|vmin|vmax|fr|cqw|cqh)$`, "i");
const PLAIN = new RegExp(`^(${NUMBER}(?:e-?\\d+)?)(px|rem)?$`);
const BARE_NUMBER = new RegExp(`^${NUMBER}$`);
const PRODUCT = new RegExp(`^calc\\(\\s*(${NUMBER}(?:px|rem)?)\\s*\\*\\s*(${NUMBER}(?:px|rem)?)\\s*\\)$`);
const EASING = /^(?:ease|ease-in|ease-out|ease-in-out|linear|step-start|step-end)$/i;

/** px for px and rem, `0` as 0px, a simple calc() worked out; other units stay text. Null for keywords. */
export function measure(token: string): string | null {
  const text = token.trim().toLowerCase();
  const plain = PLAIN.exec(text);
  if (plain) {
    const number = Number(plain[1]);
    if (!plain[2] && number !== 0) return null;
    return `${Math.round(number * (plain[2] === "rem" ? REM_PX : 1) * 100) / 100}px`;
  }
  if (LENGTH.test(text)) return Number.parseFloat(text) === 0 ? "0px" : text;
  if (!/^(?:calc|clamp|min|max)\(/.test(text)) return null;
  const product = PRODUCT.exec(text);
  if (product) {
    const [left, right] = [product[1] as string, product[2] as string];
    const [length, factor] = /px|rem/.test(left) ? [left, right] : [right, left];
    const px = measure(length);
    if (px) return `${Math.round(Number.parseFloat(px) * Number(factor) * 100) / 100}px`;
  }
  return text.length <= 40 ? text : null;
}

/** Top-level words and functions of a value, split into comma-separated groups. */
function groups(value: string): string[][] {
  const result: string[][] = [[]];
  for (const node of valueParser(value).nodes) {
    if (node.type === "div" && node.value === ",") result.push([]);
    else if (node.type === "word" || node.type === "function" || node.type === "string") (result.at(-1) as string[]).push(valueParser.stringify(node));
  }
  return result;
}

const COLOR_PROPERTY = /^(?:--|color$|background|border|outline|fill$|stroke$|box-shadow$|text-shadow$|caret|accent|text-decoration|column-rule|stop-color|flood-color|scrollbar-color)/;

function colorsIn(property: string, value: string): string[] {
  const found: string[] = [];
  const named = COLOR_PROPERTY.test(property);
  valueParser(value).walk((node) => {
    if (node.type === "function") {
      // The operands of a mix are not colours the page shows.
      if (/^(?:url|color-mix)$/i.test(node.value)) return false;
      if (!COLOR_FUNCTIONS.test(node.value)) return undefined;
      const color = colorFromFunction(node.value, valueParser.stringify(node.nodes));
      if (color) found.push(color);
      return false;
    }
    if (node.type === "word") {
      const color = colorFromWord(node.value, named);
      if (color) found.push(color);
    }
    return undefined;
  });
  return found;
}

const GENERIC_FAMILY = /^(?:serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-serif|ui-sans-serif|ui-monospace)$/i;

export function kindOf(name: string, value: string): TokenKind {
  const text = value.trim();
  if (text === "") return "other";
  if (TIME.test(text)) return "duration";
  if (EASING.test(text) || /^(?:cubic-bezier|steps|linear)\(/i.test(text)) return "easing";
  const parts = groups(text);
  const words = parts[0] as string[];
  const colors = colorsIn("--", text);
  if (words.length >= 3 && colors.length > 0 && words.filter((word) => measure(word) !== null).length >= 2) return "shadow";
  if (parts.length === 1 && words.length === 1 && colors.length === 1) return "color";
  const stack = parts.length > 1 && GENERIC_FAMILY.test(parts.at(-1)?.join(" ") ?? "");
  if (stack || (/font|family/i.test(name) && !/size|weight/i.test(name) && /[a-z]/i.test(text))) return "font";
  if (BARE_NUMBER.test(text)) return "number";
  if (words.length === 1 && parts.length === 1 && measure(text) !== null) return "length";
  return "other";
}

/** A value as measured, never free text: strings and urls are blanked. */
function shown(value: string, max = 120): string | null {
  // Cut first: an unclosed url( or quote would otherwise be searched for from every position.
  const blanked = value.slice(0, 1000).replace(/url\([^)]*\)?/gi, "url(…)").replace(/(["'])(?:\\.|(?!\1)[^\\])*\1/g, "$1…$1");
  return printable(blanked, max);
}

/* ---- collecting ---- */

interface Measures {
  colors: Map<string, { uses: number; definitions: number; properties: Map<string, number>; evidence: Evidence[] }>;
  tallies: Record<Category, Tally<{ value: string }>>;
  keyframes: Tally<{ name: string }>;
  breakpoints: Tally<{ query: string; px: number | null }>;
  containers: Tally<{ query: string }>;
  unresolved: number;
  longCalc: number;
}

const CATEGORIES = ["fontFamilies", "fontSizes", "fontWeights", "lineHeights", "letterSpacing", "spacing", "radii", "shadows", "zIndex", "durations", "easings"] as const;
type Category = (typeof CATEGORIES)[number];

function count(measures: Measures, category: Category, value: string | null, evidence: Evidence): void {
  if (value !== null && value !== "") measures.tallies[category].add(value, { value }, evidence);
}

function length(measures: Measures, category: Category, token: string, evidence: Evidence): void {
  const value = measure(token);
  if (value === null && /^(?:calc|clamp|min|max)\(/i.test(token)) measures.longCalc += 1;
  count(measures, category, value, evidence);
}

const WEIGHTS = /^(?:[1-9]00|[1-9]\d{0,2}|normal|bold|bolder|lighter)$/;

function typography(measures: Measures, property: string, value: string, evidence: Evidence): void {
  const family = (text: string): void => count(measures, "fontFamilies", printable(text.replace(/["']/g, "").trim(), 160), evidence);
  const weight = (text: string): void => {
    if (WEIGHTS.test(text)) count(measures, "fontWeights", text === "normal" ? "400" : text === "bold" ? "700" : text, evidence);
  };
  const lineHeight = (text: string): void => count(measures, "lineHeights", BARE_NUMBER.test(text) ? text : measure(text), evidence);
  if (property === "font-family") {
    if (!/^(?:inherit|initial|unset|revert)$/i.test(value)) family(value);
  } else if (property === "font-size") length(measures, "fontSizes", value, evidence);
  else if (property === "font-weight") weight(value);
  else if (property === "line-height") lineHeight(value);
  else if (property === "letter-spacing") length(measures, "letterSpacing", value, evidence);
  else {
    // font: [style weight] size[/line-height] family
    const parsed = /^(.*?)(?:^|\s)((?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em|%|pt))(?:\s*\/\s*([\w.%]+))?\s+(.+)$/.exec(value);
    if (!parsed) return;
    for (const word of (parsed[1] as string).split(/\s+/)) weight(word);
    length(measures, "fontSizes", parsed[2] as string, evidence);
    if (parsed[3]) lineHeight(parsed[3]);
    family(parsed[4] as string);
  }
}

function motion(measures: Measures, property: string, value: string, evidence: Evidence): void {
  for (const group of groups(value)) {
    let timed = false;
    for (const token of group) {
      const time = TIME.exec(token);
      if (time) {
        // In the shorthands the second time of a group is the delay.
        if (!timed) count(measures, "durations", `${Math.round(Math.abs(Number(time[1])) * (time[2]?.toLowerCase() === "s" ? 1000 : 1) * 100) / 100}ms`, evidence);
        timed = true;
      } else if (!property.endsWith("duration") && (EASING.test(token) || /^(?:cubic-bezier|steps|linear)\(/i.test(token))) count(measures, "easings", shown(token.toLowerCase().replace(/\s+/g, "")), evidence);
    }
  }
}

const SPACING = /^(?:padding|margin|gap$|row-gap$|column-gap$|grid-gap$)/;
const RADIUS = /^border(?:-(?:top|bottom|start|end)-(?:left|right|start|end))?-radius$/;
const TYPOGRAPHY = /^(?:font|font-family|font-size|font-weight|line-height|letter-spacing)$/;

function measureUse(measures: Measures, use: Use, value: string): void {
  const { property, evidence } = use;
  // Tailwind composes box-shadow from --tw-* parts, which are measured where they are defined.
  if (/shadow$/.test(property) && !property.startsWith("--") && use.value.includes("var(--tw-")) return;
  for (const color of colorsIn(property, value)) colorRow(measures, color, property, evidence, "uses");
  if (TYPOGRAPHY.test(property)) typography(measures, property, value, evidence);
  else if (SPACING.test(property) || RADIUS.test(property)) {
    for (const token of groups(value).flat()) if (token !== "/") length(measures, RADIUS.test(property) ? "radii" : "spacing", token, evidence);
  } else if (property === "box-shadow" || property === "text-shadow" || property === "--tw-shadow" || property === "--tw-inset-shadow") {
    const transparent = /^0(?:px)? 0(?:px)?(?: 0(?:px)?)* (?:#0000|#00000000|transparent)$/;
    if (value !== "none" && !transparent.test(value)) count(measures, "shadows", shown(value, 160), evidence);
  } else if (property === "z-index") {
    if (/^-?\d+$/.test(value)) count(measures, "zIndex", value, evidence);
  } else if (/^(?:transition|animation)(?:-duration|-timing-function)?$|^--tw-(?:duration|ease)$/.test(property)) motion(measures, property, value, evidence);
}

function colorRow(measures: Measures, color: string, property: string, evidence: Evidence, field: "uses" | "definitions"): void {
  let row = measures.colors.get(color);
  if (!row) measures.colors.set(color, (row = { uses: 0, definitions: 0, properties: new Map(), evidence: [] }));
  row[field] += 1;
  if (field === "uses") row.properties.set(property, (row.properties.get(property) ?? 0) + 1);
  if (row.evidence.length < 3) row.evidence.push(evidence);
}

function atRule(measures: Measures, rule: AtRule, evidence: Evidence): void {
  const name = rule.name.toLowerCase();
  if (name.endsWith("keyframes")) {
    const value = printable(rule.params, 80);
    if (value) measures.keyframes.add(value, { name: value }, evidence);
  } else if (name === "container") {
    const query = shown(rule.params, 100);
    if (query) measures.containers.add(query, { query }, evidence);
  } else if (name === "media") {
    // Both `min-width: 40rem` and the range form `width >= 40rem`.
    const found = [
      ...[...rule.params.matchAll(/(min|max)-(width|height)\s*:\s*([\d.]{1,12}(?:px|rem|em))/gi)].map((m) => [`${m[1]}-${m[2]}`, m[3] as string]),
      ...[...rule.params.matchAll(/\b(width|height)\s*([<>]=?)\s*([\d.]{1,12}(?:px|rem|em))/gi)].map((m) => [`${m[1]} ${m[2]}`, m[3] as string]),
      // `400px <= width` reads the other way round: it is `width >= 400px`.
      ...[...rule.params.matchAll(/(?<![\d.])([\d.]{1,12}(?:px|rem|em))\s*([<>])(=?)\s*(width|height)\b/gi)].map((m) => [`${m[4]} ${m[2] === "<" ? ">" : "<"}${m[3]}`, m[1] as string]),
    ];
    for (const [feature, size] of found as [string, string][]) {
      // em in a media query is relative to the initial font size, like rem.
      const px = measure(size.replace(/(?<!r)em$/i, "rem"));
      const query = `${feature.toLowerCase()} ${size}`;
      measures.breakpoints.add(query, { query, px: px ? Number.parseFloat(px) : null }, evidence);
    }
  }
}

/** `unset` and `initial` leave a custom property without a value. */
const UNSET = /^(?:initial|unset)$/i;
/** Keywords that say where a value comes from, and are not one. */
const KEYWORD = /^(?:initial|unset|inherit)$/i;
/** At-rules whose declarations describe something else; nothing on the page is styled by them. */
const DESCRIPTORS = /^(?:font-face|property|counter-style|font-feature-values|font-palette-values)$/i;
/** Tailwind writes these beside the property they stand for, which is measured instead. */
const TWINS = new Map([["--tw-duration", "transition-duration"], ["--tw-ease", "transition-timing-function"]]);

/** Inline sheets of a page, each with the line it starts on. */
export function styleBlocks(html: string): { css: string; line: number }[] {
  const result: { css: string; line: number }[] = [];
  const open = /<style(?=[\s>/])[^<>]*>/gi;
  const close = /<\/style/gi;
  let line = 1;
  let newline = html.indexOf("\n");
  for (let match = open.exec(html); match; match = open.exec(html)) {
    const start = match.index + match[0].length;
    close.lastIndex = start;
    const end = close.exec(html)?.index ?? html.length;
    for (; newline >= 0 && newline < start; newline = html.indexOf("\n", newline + 1)) line += 1;
    result.push({ css: html.slice(start, end), line });
    open.lastIndex = end;
  }
  return result;
}

export const designTokens = defineOperation({
  name: "design.tokens",
  title: "Measure the design tokens of an application",
  description: "Measures the values an application's CSS actually uses: custom properties per theme, colours, typography, spacing, radii, shadows, z-index, motion and breakpoints. Returns values and counts, not stylesheet text.",
  input: {
    target: z.string().min(1).describe("Path to an .asar archive, an installed Electron application or a directory with CSS or HTML files"),
    include_node_modules: z.boolean().default(false).describe("Also read stylesheets under node_modules"),
  },
  positional: ["target"],
  run: async (input, { policy }) =>
    withSource(policy, input.target, async (source) => {
      const all = source.files.filter((entry) => /\.(?:css|html?)$/i.test(entry.path));
      const selected = all.filter((entry) => input.include_node_modules || !/(?:^|\/)node_modules\//.test(entry.path));
      const limitations = [...source.problems];
      const files: Sheet[] = [];
      const definitions: Definition[] = [];
      const uses: Use[] = [];
      /** Theme name to the custom properties defined for it; complete only once every sheet is read. */
      const table = new Map<string, Map<string, string>>();
      let contexts = 0;
      /** Table names per place a var() can be looked up from, and targets per condition and theme. */
      const lookups = new Map<string, string[]>();
      const targets = new Map<string, Map<string, Target>>();
      const targetsOf = (place: Place): Target[] => {
        let under = targets.get(place.conditionKey);
        if (!under) targets.set(place.conditionKey, (under = new Map()));
        const component = schemed(place.scheme, place.lookup === ":root" ? "component" : `${place.lookup} component`);
        const names = place.themes.length > 0 ? place.themes.map((theme) => schemed(place.scheme, theme)) : [component];
        return names.map((name) => {
          let target = under.get(name);
          if (!target) {
            const label = printable(place.condition === "" ? name : `${name} ${place.condition}`, 120) ?? "component";
            under.set(name, (target = { label, table: place.themes.length > 0 ? tableKey(place, name) : null }));
          }
          return target;
        });
      };
      let copies = 0;
      let firstThemeOnly = 0;
      const measures: Measures = {
        colors: new Map(),
        tallies: Object.fromEntries(CATEGORIES.map((category) => [category, new Tally()])) as Measures["tallies"],
        keyframes: new Tally(),
        breakpoints: new Tally(),
        containers: new Tally(),
        unresolved: 0,
        longCalc: 0,
      };

      for (const entry of selected) {
        const isPage = path.posix.extname(entry.path).toLowerCase() !== ".css";
        if (entry.size > MAX_CSS_BYTES) {
          limitations.push(`Not analysed, larger than ${MAX_CSS_BYTES} bytes: ${entry.path}`);
          continue;
        }
        let text: string;
        try {
          text = await source.readText(entry.path);
        } catch (error) {
          limitations.push(`Could not read ${entry.path}: ${errorMessage(error)}`);
          continue;
        }
        const blocks = isPage ? styleBlocks(text) : [{ css: text, line: 1 }];
        if (blocks.length === 0) continue;
        const sheet: Sheet = { path: entry.path, bytes: entry.size, rules: 0, declarations: 0, customProperties: 0, status: "parsed" };
        files.push(sheet);
        const rules = new WeakMap<object, { place: Place; context: Context; targets?: Target[]; properties?: Set<string> }>();
        const owned = new WeakMap<object, Map<string, string>>();
        for (const block of blocks) {
          let root: postcss.Root;
          try {
            root = postcss.parse(block.css, { map: false });
          } catch (error) {
            sheet.status = "parse_error";
            // The reason is given without the source excerpt postcss puts in its message.
            const reason = (error as { reason?: string }).reason ?? "invalid CSS";
            limitations.push(`Not analysed, could not parse ${entry.path}: ${printable(reason, 80) ?? "invalid CSS"}`);
            continue;
          }
          try {
            root.walk((node) => {
              const evidence: Evidence = { file: entry.path, line: (node.source?.start?.line ?? 1) + block.line - 1, column: node.source?.start?.column ?? 1 };
              if (node.type === "rule") sheet.rules += 1;
              else if (node.type === "atrule") atRule(measures, node, evidence);
              else if (node.type === "decl") {
                const parent = node.parent as postcss.Container;
                if (parent.type === "atrule" && DESCRIPTORS.test((parent as AtRule).name)) return;
                sheet.declarations += 1;
                const custom = node.prop.startsWith("--");
                const property = custom ? node.prop : node.prop.toLowerCase();
                const value = node.value.trim();
                // Once per rule: a long selector read for each of its declarations is quadratic.
                let rule = rules.get(parent);
                if (!rule) {
                  const place = placeOf(parent);
                  // The names of this block and of those around it, nearest first; a nested rule sees them all.
                  const own: ReadonlyMap<string, string>[] = [];
                  for (let block = parent as postcss.Container | postcss.Document | undefined, depth = 0; block && block.type !== "root" && depth < 32; block = block.parent, depth += 1) {
                    let names = owned.get(block);
                    if (!names) {
                      names = new Map();
                      for (const child of block.nodes ?? []) if (child.type === "decl" && child.prop.startsWith("--")) names.set(child.prop, child.value.trim());
                      owned.set(block, names);
                    }
                    if (names.size > 0) own.push(names);
                  }
                  const lookup = `${place.scheme}\n${place.lookup}\n${place.conditionKey}`;
                  let tables = lookups.get(lookup);
                  if (!tables) lookups.set(lookup, (tables = tablesFor(place)));
                  const get = (name: string): string | undefined => {
                    for (const names of own) {
                      const near = names.get(name);
                      // An unset name makes var() take its fallback rather than an outer value.
                      if (near !== undefined) return UNSET.test(near) ? undefined : near;
                    }
                    for (const scope of tables) {
                      const found = table.get(scope)?.get(name);
                      if (found !== undefined) return found;
                    }
                    return undefined;
                  };
                  // Rules with no names of their own see the same thing and can share what was resolved.
                  const key = own.length > 0 ? `rule ${(contexts += 1)}` : lookup;
                  rules.set(parent, (rule = { place, context: { key, get } }));
                }
                const { place, context } = rule;
                if (custom) {
                  if (!property.startsWith("--tw-")) sheet.customProperties += 1;
                  // Unsetting a name gives it no value to report or to look up.
                  if (UNSET.test(value)) return;
                  rule.targets ??= targetsOf(place);
                  let under: readonly Target[] = rule.targets;
                  if (under.length > 1 && copies + under.length > MAX_THEME_COPIES) {
                    under = under.slice(0, 1);
                    firstThemeOnly += 1;
                  }
                  copies += under.length;
                  definitions.push({ targets: under, name: property, context, evidence, raw: value });
                  for (const { table: key } of under) {
                    if (key === null) continue;
                    let names = table.get(key);
                    if (!names) table.set(key, (names = new Map()));
                    names.set(property, value);
                  }
                  const twin = TWINS.get(property);
                  if (twin) rule.properties ??= new Set(parent.nodes?.map((child) => (child.type === "decl" ? child.prop : "")));
                  if (property.startsWith("--tw-") && !(twin && rule.properties?.has(twin))) uses.push({ property, value, context, evidence });
                } else uses.push({ property, value, context, evidence });
              }
            });
          } catch (error) {
            sheet.status = "parse_error";
            limitations.push(`Not fully analysed, ${entry.path} is nested too deeply: ${errorMessage(error).slice(0, 80)}`);
          }
        }
      }

      const resolve = resolver();
      let tooLong = 0;

      interface PropertyRow { scope: string; name: string; value: string; kind: TokenKind; resolved: boolean; count: number; evidence: Evidence }
      const properties: PropertyRow[] = [];
      /** Scope label, then name and value, so that the label is not copied into a key per definition. */
      const listed = new Map<string, Map<string, PropertyRow>>();
      let unlisted = 0;
      for (const definition of definitions) {
        if (definition.name.startsWith("--tw-")) continue;
        const resolved = resolve(definition.raw, definition.context, definition.name);
        if (resolved === CUT) tooLong += 1;
        const full = typeof resolved === "string" ? resolved : null;
        const value = shown(full ?? definition.raw);
        const name = printable(definition.name, 80);
        if (value === null || name === null || (full !== null && KEYWORD.test(full))) continue;
        const key = `${name}\n${value}`;
        let described: Pick<PropertyRow, "kind" | "resolved"> | undefined;
        let colors: string[] = [];
        for (const { label: scope } of definition.targets) {
          let rows = listed.get(scope);
          if (!rows) listed.set(scope, (rows = new Map()));
          const row = rows.get(key);
          if (row) {
            row.count += 1;
            continue;
          }
          if (properties.length >= MAX_PROPERTY_ROWS) {
            unlisted += 1;
            continue;
          }
          if (!described) {
            described = { kind: kindOf(name, full ?? ""), resolved: full !== null };
            if (full !== null) colors = colorsIn(definition.name, full);
          }
          const added: PropertyRow = { scope, name, value, ...described, count: 1, evidence: definition.evidence };
          rows.set(key, added);
          properties.push(added);
          for (const color of colors) colorRow(measures, color, definition.name, definition.evidence, "definitions");
        }
      }

      for (const use of uses) {
        const value = resolve(use.value, use.context);
        if (value === CUT) {
          tooLong += 1;
          continue;
        }
        if (value === null || value === INHERITED) {
          // Unresolved Tailwind plumbing is expected and says nothing about the design.
          if (value === INHERITED || !use.value.includes("--tw-")) measures.unresolved += 1;
          continue;
        }
        const plain = value.replace(/\s*!important$/i, "");
        if (!KEYWORD.test(plain)) measureUse(measures, use, plain);
      }

      const rows = Object.fromEntries(CATEGORIES.map((category) => [category, measures.tallies[category].list()])) as Record<Category, { value: string; count: number; evidence: Evidence[] }[]>;
      const colors = [...measures.colors]
        .map(([color, row]) => ({
          value: color,
          count: row.uses,
          definitions: row.definitions,
          properties: [...row.properties].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([property, uses]) => ({ property: printable(property, 60), count: uses })),
          evidence: row.evidence,
        }))
        .sort((a, b) => b.count - a.count || b.definitions - a.definitions);

      if (all.length > selected.length) limitations.push(`${all.length - selected.length} stylesheets or pages under node_modules were not read; set include_node_modules to read them.`);
      if (files.length === 0) limitations.push("No CSS files or style blocks in the target.");
      if (measures.unresolved > 0) limitations.push(`${measures.unresolved} declarations use a var() with no value in their rule, theme or :root, with an inherited one, or in a cycle, and were not measured.`);
      if (tooLong > 0) limitations.push(`${tooLong} declarations have a value of over ${MAX_VALUE} characters or a var() chain that is too long to follow, and were not measured.`);
      if (measures.longCalc > 0) limitations.push(`${measures.longCalc} computed lengths are too long to report and were not measured.`);
      if (firstThemeOnly > 0) limitations.push(`${firstThemeOnly} declarations under lists of themes are recorded under the first theme only: copies for the others stop at ${MAX_THEME_COPIES}.`);
      if (unlisted > 0) limitations.push(`customProperties stops at ${MAX_PROPERTY_ROWS} rows: ${unlisted} further definitions are left out, of it and of the colour definition counts.`);
      limitations.push(
        "Only data-theme, data-mode and data-color-scheme are read as theme attributes: rules under an app's own, such as [data-x-theme=…], count as component rules.",
        "color-mix() values are left out of the colours.",
        `rem is converted to px assuming a root font size of ${REM_PX}px.`,
        "Counts are declarations in the stylesheets, not elements on screen; unused rules count too. Styles set from JavaScript are not seen.",
        "var() is resolved from the same rule, then its theme, then :root, not by the cascade of a real page; a name defined only in another component rule is left unresolved.",
      );

      return {
        data: {
          files,
          customProperties: properties,
          colors,
          typography: { families: rows.fontFamilies, sizes: rows.fontSizes, weights: rows.fontWeights, lineHeights: rows.lineHeights, letterSpacing: rows.letterSpacing },
          spacing: rows.spacing,
          radii: rows.radii,
          shadows: rows.shadows,
          zIndex: rows.zIndex,
          motion: { durations: rows.durations, easings: rows.easings, keyframes: measures.keyframes.list() },
          breakpoints: measures.breakpoints.list(),
          containerQueries: measures.containers.list(),
        },
        limitations,
      };
    }),
});
