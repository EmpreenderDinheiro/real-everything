import path from "node:path";
import postcss, { type AtRule, type Declaration, type Rule } from "postcss";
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

export type TokenKind = "color" | "length" | "duration" | "easing" | "shadow" | "font" | "number" | "other";

interface Definition {
  scope: string;
  name: string;
  raw: string;
  evidence: Evidence;
}

interface Use {
  property: string;
  value: string;
  scope: string;
  evidence: Evidence;
}

interface Sheet {
  path: string;
  bytes: number;
  rules: number;
  declarations: number;
  customProperties: number;
  twInternals: number;
  cssModuleClasses: number;
  status: "parsed" | "parse_error";
}

/* ---- where a declaration applies ---- */

function themeOf(declaration: Declaration): string {
  const parts: string[] = [];
  let selector = "";
  for (let node = declaration.parent as postcss.Container | postcss.Document | undefined; node && node.type !== "root"; node = node.parent) {
    if (node.type === "atrule") {
      const rule = node as AtRule;
      const scheme = /prefers-color-scheme\s*:\s*(dark|light)/i.exec(rule.params)?.[1];
      if (scheme) parts.push(`prefers-color-scheme: ${scheme.toLowerCase()}`);
    } else if (node.type === "rule" && selector === "") selector = (node as Rule).selector;
  }
  const theme = /\[data-(?:theme|mode|color-scheme)\s*[~|^$*]?=\s*["']?([\w-]{1,30})/.exec(selector)?.[1];
  if (theme) parts.push(`[data-theme=${theme}]`);
  else if (/\.dark(?![\w-])/.test(selector)) parts.push(".dark");
  else if (/\.light(?![\w-])/.test(selector)) parts.push(".light");
  else if (/(?:^|,)\s*(?::root|html|body|:host|\*)(?![\w-])/.test(selector) || selector === "") parts.push(":root");
  else parts.push("component");
  return parts.join(" ");
}

/* ---- var() ---- */

/** Follows var() chains. A visited set stops cycles and a step budget stops exponential expansion. */
export function resolver(definitions: ReadonlyMap<string, ReadonlyMap<string, string>>): (value: string, scope: string) => string | null {
  const memo = new Map<string, string | null>();
  const lookup = (name: string, scope: string): string | undefined =>
    definitions.get(scope)?.get(name) ?? definitions.get(":root")?.get(name) ?? definitions.get("component")?.get(name);
  /** Whole values, failures included, so a hopeless chain used by many rules is followed once. */
  const results = new Map<string, string | null>();
  const resolve = (value: string, scope: string): string | null => {
    let budget = 200;
    const visiting = new Set<string>();
    const expand = (text: string): string | null => {
      if (!text.includes("var(")) return text.length > MAX_VALUE ? null : text;
      if (text.length > 4000 || budget-- <= 0) return null;
      const parsed = valueParser(text);
      let failed = false;
      parsed.walk((node) => {
        if (failed || node.type !== "function" || node.value.toLowerCase() !== "var") return;
        const name = node.nodes[0]?.value ?? "";
        const comma = node.nodes.findIndex((part) => part.type === "div" && part.value === ",");
        const fallback = comma < 0 ? null : valueParser.stringify(node.nodes.slice(comma + 1));
        const next = lookup(name, scope);
        let result: string | null = null;
        const key = `${scope}\n${name}`;
        if (memo.has(key)) result = memo.get(key) as string | null;
        else if (next !== undefined && !visiting.has(name) && visiting.size < 32) {
          visiting.add(name);
          result = expand(next);
          visiting.delete(name);
          // Only successes are remembered: a failure may depend on the path taken.
          if (result !== null) memo.set(key, result);
        }
        if (result === null && fallback !== null) result = expand(fallback);
        if (result === null) {
          failed = true;
          return false;
        }
        Object.assign(node, { type: "word", value: result, nodes: undefined });
        return false;
      });
      if (failed) return null;
      const result = parsed.toString().trim();
      return result.length > MAX_VALUE ? null : result;
    };
    return expand(value);
  };
  return (value, scope) => {
    if (!value.includes("var(")) return value.length > MAX_VALUE ? null : value;
    const key = `${scope}\n${value}`;
    let result = results.get(key);
    if (result === undefined) results.set(key, (result = resolve(value, scope)));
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
  const product = /^calc\(\s*(-?[\d.]+(?:px|rem)?)\s*\*\s*(-?[\d.]+)\s*\)$/.exec(text) ?? /^calc\(\s*(-?[\d.]+)\s*\*\s*(-?[\d.]+(?:px|rem))\s*\)$/.exec(text);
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
      if (node.value.toLowerCase() === "url") return false;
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
    ];
    for (const [feature, size] of found as [string, string][]) {
      // em in a media query is relative to the initial font size, like rem.
      const px = measure(size.replace(/(?<!r)em$/i, "rem"));
      const query = `${feature.toLowerCase()} ${size}`;
      measures.breakpoints.add(query, { query, px: px ? Number.parseFloat(px) : null }, evidence);
    }
  }
}

const CLASS = /\.([A-Za-z_][\w-]*)/g;
const HASHED = /^(?:_[A-Za-z][\w-]*_[A-Za-z0-9-]{5,}(?:_\d+)?|[A-Za-z][\w-]*__[A-Za-z0-9-]{5,}|[A-Za-z][A-Za-z0-9-]*_[A-Za-z0-9-]+_(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{5})$/;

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

/** The most used values that together make 90 percent of the uses. */
function most(rows: readonly { value: string; count: number }[]): { values: { value: string; count: number }[]; distinct: number; uses: number } {
  const uses = rows.reduce((sum, row) => sum + row.count, 0);
  const values: { value: string; count: number }[] = [];
  let covered = 0;
  for (const { value, count } of rows) {
    if (covered >= uses * 0.9) break;
    values.push({ value, count });
    covered += count;
  }
  return { values, distinct: rows.length, uses };
}

export const designTokens = defineOperation({
  name: "design.tokens",
  title: "Measure the design tokens of an application",
  description: "Measures the values an application's CSS actually uses: custom properties per theme, colours, typography, spacing, radii, shadows, z-index, motion, breakpoints and a summary of the scale. Returns values and counts, not stylesheet text.",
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
        const sheet: Sheet = { path: entry.path, bytes: entry.size, rules: 0, declarations: 0, customProperties: 0, twInternals: 0, cssModuleClasses: 0, status: "parsed" };
        files.push(sheet);
        const moduleClasses = new Set<string>();
        const themes = new WeakMap<object, string>();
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
              if (node.type === "rule") {
                sheet.rules += 1;
                for (const [, found] of node.selector.matchAll(CLASS)) if (found && found.length <= 120 && HASHED.test(found)) moduleClasses.add(found);
              } else if (node.type === "atrule") atRule(measures, node, evidence);
              else if (node.type === "decl") {
                sheet.declarations += 1;
                const custom = node.prop.startsWith("--");
                const property = custom ? node.prop : node.prop.toLowerCase();
                const value = node.value.trim();
                // Once per rule: a long selector read for each of its declarations is quadratic.
                let scope = themes.get(node.parent as object);
                if (scope === undefined) themes.set(node.parent as object, (scope = themeOf(node)));
                if (custom) {
                  const internal = property.startsWith("--tw-");
                  if (internal) sheet.twInternals += 1;
                  else sheet.customProperties += 1;
                  definitions.push({ scope, name: property, raw: value, evidence });
                  if (internal) uses.push({ property, value, scope, evidence });
                } else uses.push({ property, value, scope, evidence });
              }
            });
          } catch (error) {
            sheet.status = "parse_error";
            limitations.push(`Not fully analysed, ${entry.path} is nested too deeply: ${errorMessage(error).slice(0, 80)}`);
          }
        }
        sheet.cssModuleClasses = moduleClasses.size;
      }

      const table = new Map<string, Map<string, string>>();
      for (const { scope, name, raw } of definitions) {
        let names = table.get(scope);
        if (!names) table.set(scope, (names = new Map()));
        // Component scopes repeat names with different values; the first stands for them.
        if (scope !== "component" || !names.has(name)) names.set(name, raw);
      }
      const resolve = resolver(table);

      const properties = new Map<string, { scope: string; name: string; value: string; kind: TokenKind; resolved: boolean; count: number; evidence: Evidence }>();
      for (const definition of definitions) {
        if (definition.name.startsWith("--tw-")) continue;
        const full = resolve(definition.raw, definition.scope);
        const value = shown(full ?? definition.raw);
        const name = printable(definition.name, 80);
        if (value === null || name === null) continue;
        const key = `${definition.scope}\n${name}\n${value}`;
        const row = properties.get(key);
        if (row) {
          row.count += 1;
          continue;
        }
        properties.set(key, { scope: definition.scope, name, value, kind: kindOf(name, full ?? ""), resolved: full !== null, count: 1, evidence: definition.evidence });
        if (full !== null) for (const color of colorsIn(definition.name, full)) colorRow(measures, color, definition.name, definition.evidence, "definitions");
      }

      for (const use of uses) {
        const value = resolve(use.value, use.scope);
        if (value === null) {
          // Unresolved Tailwind plumbing is expected and says nothing about the design.
          if (!use.value.includes("--tw-")) measures.unresolved += 1;
          continue;
        }
        measureUse(measures, use, value.replace(/\s*!important$/i, ""));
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
      if (measures.unresolved > 0) limitations.push(`${measures.unresolved} declarations use a var() with no value in the stylesheets, or in a cycle, and were not measured.`);
      if (measures.longCalc > 0) limitations.push(`${measures.longCalc} computed lengths are too long to report and were not measured.`);
      limitations.push(
        `rem is converted to px assuming a root font size of ${REM_PX}px.`,
        "Counts are declarations in the stylesheets, not elements on screen; unused rules count too. Styles set from JavaScript are not seen.",
        "var() is resolved by theme scope, then :root, not by the cascade of a real page.",
      );

      return {
        data: {
          files,
          customProperties: [...properties.values()],
          colors,
          typography: { families: rows.fontFamilies, sizes: rows.fontSizes, weights: rows.fontWeights, lineHeights: rows.lineHeights, letterSpacing: rows.letterSpacing },
          spacing: rows.spacing,
          radii: rows.radii,
          shadows: rows.shadows,
          zIndex: rows.zIndex,
          motion: { durations: rows.durations, easings: rows.easings, keyframes: measures.keyframes.list() },
          breakpoints: measures.breakpoints.list(),
          containerQueries: measures.containers.list(),
          scale: {
            colors: most(colors.filter((row) => row.count > 0)),
            fontSizes: most(rows.fontSizes),
            fontWeights: most(rows.fontWeights),
            spacing: most(rows.spacing),
            radii: most(rows.radii),
            durations: most(rows.durations),
          },
        },
        limitations,
      };
    }),
});
