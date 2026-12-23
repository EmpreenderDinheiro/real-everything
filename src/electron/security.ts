/**
 * Window preferences that weaken the sandbox. A finding is confirmed only when the value is written in the
 * window's constructor call, or in a constant used only for such calls; anything else is inferred, and says why.
 */
import type { Evidence } from "../core/types.ts";
import type { JsProgram } from "../js/program.ts";
import type { Node } from "../js/parse.ts";
import { type Binding, type Scope, walk } from "../js/scope.ts";
import { COMPUTED, type Located, type Trail, conditionOf, constantOf, follow, unwrap } from "./values.ts";
import { type Write, type Writes, reachCondition } from "./writes.ts";

export const WEAKENING: ReadonlyMap<string, boolean> = new Map([
  ["nodeIntegration", true],
  ["nodeIntegrationInWorker", true],
  ["nodeIntegrationInSubFrames", true],
  ["contextIsolation", false],
  ["sandbox", false],
  ["webSecurity", false],
  ["allowRunningInsecureContent", true],
]);

export interface Finding {
  preference: string;
  value: boolean;
  evidence: Evidence;
  confidence: "confirmed" | "inferred";
  condition?: string;
  reason?: string;
}

interface Candidate {
  /** Null when the value cannot be read. */
  value: boolean | null | "unset";
  at: Located;
  conditions: string[];
  doubts: string[];
}

interface Reading {
  state: Map<string, Candidate[]>;
  undecided: boolean;
  budget: number;
}

const WINDOW_CLASSES = /^(?:BrowserWindow|BaseWindow|WebContentsView|BrowserView)$/;
const MAX_DEPTH = 8;
const MAX_STEPS = 400;

const newReading = (): Reading => ({ state: new Map(), undecided: false, budget: MAX_STEPS });

function doubtAll(reading: Reading, doubt: string): void {
  for (const list of reading.state.values()) for (const candidate of list) if (!candidate.doubts.includes(doubt)) candidate.doubts.push(doubt);
}

/** Without a condition the new value replaces the old; with one, both remain possible. */
function set(reading: Reading, name: string, candidate: Candidate): void {
  const known = reading.state.get(name) ?? [];
  if (candidate.conditions.length === 0 && candidate.doubts.length === 0) {
    reading.state.set(name, [candidate]);
    return;
  }
  for (const other of known) other.doubts.push("it may be overridden");
  reading.state.set(name, [...known.slice(-8), candidate]);
}

/** What the bindings passed through on the way to a value say about it. */
function traced(program: JsProgram, writes: Writes, at: Located) {
  const trail: { binding: Binding; base: boolean }[] = [];
  const follower: Trail = (binding, base) => trail.push({ binding, base });
  const found = follow(program, at, 0, undefined, follower);
  const conditions = trail.flatMap(({ binding }) => writes.conditional.get(binding) ?? []);
  const changed = trail.some(({ binding, base }) => base && (binding.mutated || writes.passed.has(binding)));
  const doubts = changed ? ["the object it comes from may be written to"] : [];
  if (trail.some(({ binding }) => binding.kind === "let" || binding.kind === "var")) doubts.push("it comes from a variable that can be reassigned");
  return { found, trail, conditions, doubts };
}

function candidateOf(program: JsProgram, writes: Writes, at: Located, conditions: string[], doubts: string[]): Candidate {
  const origin = traced(program, writes, at);
  const { node } = origin.found;
  let value: Candidate["value"] = null;
  if (node.type === "Literal") value = typeof node.value === "boolean" ? node.value : node.value === null ? "unset" : null;
  else if (node.type === "UnaryExpression" && node.operator === "!" && node.argument.type === "Literal") value = !node.argument.value;
  else if ((node.type === "Identifier" && node.name === "undefined") || (node.type === "UnaryExpression" && node.operator === "void")) value = "unset";
  // The evidence is where the preference is written, not where its value comes from.
  return { value, at, conditions: [...conditions, ...origin.conditions], doubts: [...doubts, ...origin.doubts] };
}

/** Applies what one expression says about the preferences onto what is already known. */
function read(program: JsProgram, writes: Writes, reading: Reading, at: Located, conditions: string[], depth: number): void {
  reading.budget -= 1;
  const unknown = (): void => {
    reading.undecided = true;
    doubtAll(reading, "a later value that cannot be read may override it");
  };
  if (depth > MAX_DEPTH || reading.budget < 0) return unknown();
  const written = unwrap(at.node);
  const branch = (node: Node, condition: string) => read(program, writes, reading, { ...at, node }, [...conditions, condition], depth + 1);
  if (written.type === "ConditionalExpression") {
    const test = { ...at, node: written.test };
    branch(written.consequent, conditionOf(program, test));
    branch(written.alternate, conditionOf(program, test, true));
    return;
  }
  if (written.type === "LogicalExpression") {
    if (written.operator === "&&") return branch(written.right, conditionOf(program, { ...at, node: written.left }));
    branch(written.left, COMPUTED);
    branch(written.right, COMPUTED);
    return;
  }
  const origin = traced(program, writes, at);
  const within = [...conditions, ...origin.conditions];
  const { found } = origin;
  const { node } = found;
  if (node.type === "ObjectExpression") {
    for (const property of node.properties) {
      if (property.type === "SpreadElement") {
        read(program, writes, reading, { ...found, node: property.argument }, within, depth + 1);
        continue;
      }
      const key = !property.computed && property.key.type === "Identifier" ? property.key.name : constantOf(program, { ...found, node: property.key as Node });
      if (key === null) unknown();
      else if (WEAKENING.has(key)) set(reading, key, candidateOf(program, writes, { ...found, node: property.value as Node }, within, []));
    }
  } else if (!(node.type === "Literal" && !node.value) && !(node.type === "Identifier" && node.name === "undefined") && !(node.type === "UnaryExpression" && node.operator === "void")) {
    unknown();
  }
  for (const doubt of origin.doubts) doubtAll(reading, doubt);
  for (const { binding, base } of origin.trail) {
    if (base) continue;
    const later = writes.properties.get(binding) ?? [];
    if (binding.mutated && later.length === 0) doubtAll(reading, "the object is written to later");
    if (writes.passed.has(binding)) doubtAll(reading, "the object is passed to a function, which may change it");
    apply(program, writes, reading, later, 0, within);
  }
}

/** Writes made to the object after it is written; `skip` is how many names of the path lead to it. */
function apply(program: JsProgram, writes: Writes, reading: Reading, later: readonly Write[], skip: number, conditions: string[]): void {
  for (const write of later.slice(0, 64)) {
    const name = write.path[skip];
    if (name === null) doubtAll(reading, "a property with a computed name is assigned later");
    if (!name || write.path.length !== skip + 1 || !WEAKENING.has(name)) continue;
    const within = write.condition ? [...conditions, write.condition] : conditions;
    for (const other of reading.state.get(name) ?? []) other.doubts.push("it is assigned again later");
    if (!write.value) {
      reading.undecided = true;
      continue;
    }
    const candidate = candidateOf(program, writes, write.value, within, ["it is assigned after the object is written"]);
    reading.state.set(name, [...(reading.state.get(name) ?? []).slice(-8), candidate]);
  }
}

type Keys = ReadonlySet<string> | "*";
/** Only these can replace a finding, so no others are kept: spreads of large objects would multiply them. */
const matters = (key: string): boolean => key === "webPreferences" || WEAKENING.has(key);

function union(parts: readonly Keys[]): Keys {
  const all = new Set<string>();
  for (const part of new Set(parts)) {
    if (part === "*") return "*";
    for (const key of part) all.add(key);
  }
  return all;
}

/**
 * The keys that matter which a spread value may set, "*" when that cannot be told. `known` keeps the answer for each
 * constant, and starts with "*" for those that something else may write to.
 */
function mayBeSet(writes: Writes, scope: Scope, node: Node, known: Map<Binding, Keys>, depth = 0): Keys {
  const written = unwrap(node);
  if (depth > MAX_DEPTH) return "*";
  if (written.type === "ObjectExpression") {
    return union(written.properties.map((item) => {
      if (item.type === "SpreadElement") return mayBeSet(writes, scope, item.argument, known, depth + 1);
      const key = keyOf(item);
      return key === null ? "*" : new Set(matters(key) ? [key] : []);
    }));
  }
  if (written.type === "ConditionalExpression") return union([mayBeSet(writes, scope, written.consequent, known, depth + 1), mayBeSet(writes, scope, written.alternate, known, depth + 1)]);
  if (written.type === "LogicalExpression" && written.operator === "&&") return mayBeSet(writes, scope, written.right, known, depth + 1);
  if (written.type === "Literal" || (written.type === "Identifier" && written.name === "undefined")) return new Set();
  if (written.type === "Identifier") {
    const binding = scope.lookup(written.name);
    // What is written to the object later, or by a function it is passed to, may add keys.
    if (binding?.kind === "const" && binding.value && binding.path.length === 0 && !binding.mutated && !writes.passed.has(binding)) {
      let keys = known.get(binding);
      if (keys === undefined) {
        known.set(binding, "*");
        known.set(binding, (keys = mayBeSet(writes, binding.valueScope, binding.value, known, depth + 1)));
      }
      return keys;
    }
  }
  return "*";
}

function keyOf(property: Node): string | null {
  if (property.type !== "Property") return null;
  if (property.key.type === "Literal") return String(property.key.value);
  return property.key.type === "Identifier" && !property.computed ? property.key.name : null;
}

/**
 * The values written in a window's constructor call, or in a constant used only on the way to one: the ones
 * nothing can change. A value that a later property or spread may replace is not among them.
 */
function writtenInPlace(program: JsProgram, writes: Writes): Set<Node> {
  const uses = new Map<Binding, number>();
  const known = new Map<Binding, Keys>();
  const windows: Located[] = [];
  for (const module of program.modules.values()) {
    walk(module.ast, module.scopes, (node, scope, ancestors) => {
      if (node.type === "NewExpression" && WINDOW_CLASSES.test(program.electronMember(module, scope, node.callee as Node) ?? "")) {
        const [first] = node.arguments;
        if (first && first.type !== "SpreadElement") windows.push({ module, scope, node: first as Node });
      }
      if (node.type !== "Identifier") return;
      const parent = ancestors.at(-1);
      if (parent?.type === "VariableDeclarator" && parent.id === node) return;
      if (parent?.type === "MemberExpression" && parent.property === node && !parent.computed) return;
      if (parent?.type === "Property" && parent.key === node && !parent.computed) return;
      const binding = program.resolve(module, scope, node.name)?.binding;
      if (!binding) return;
      uses.set(binding, (uses.get(binding) ?? 0) + 1);
      // Anything but a spread or a member hands the object on, and it can be written to from there.
      const holder = ancestors.findLast((ancestor) => ancestor.type !== "ConditionalExpression" && ancestor.type !== "LogicalExpression");
      if (holder?.type !== "SpreadElement" && !(parent?.type === "MemberExpression" && parent.object === node)) known.set(binding, "*");
    });
  }
  const found = new Set<Node>();
  /** For each constant, the uses seen on the way to a window so far, and the keys replaced after any of them. */
  const reached = new Map<Binding, { from: Set<Node>; replaced: Set<string> }>();
  const mark = (scope: Scope, node: Node, replaced: ReadonlySet<string>, depth: number): void => {
    if (depth > MAX_DEPTH * 2) return;
    found.add(node);
    const written = unwrap(node);
    const next = (child: Node, within: ReadonlySet<string> = replaced) => mark(scope, child, within, depth + 1);
    if (written.type === "ObjectExpression") {
      // From last to first, so each value knows what comes after it.
      const later = new Set(replaced);
      for (const item of [...written.properties].reverse()) {
        if (item.type === "SpreadElement") {
          next(item.argument, later);
          const set = mayBeSet(writes, scope, item.argument, known);
          for (const key of set === "*" ? ["*"] : set) later.add(key);
        } else {
          const key = keyOf(item);
          if (!later.has("*") && !(key !== null && later.has(key))) next(item.value as Node, new Set());
          if (key === null || matters(key)) later.add(key ?? "*");
        }
      }
    } else if (written.type === "ConditionalExpression") {
      next(written.consequent);
      next(written.alternate);
    } else if (written.type === "LogicalExpression") {
      next(written.right);
    } else if (written.type === "Identifier") {
      const binding = scope.lookup(written.name);
      if (binding?.kind !== "const" || !binding.value || binding.path.length > 0) return;
      let seen = reached.get(binding);
      if (!seen) reached.set(binding, (seen = { from: new Set(), replaced: new Set() }));
      if (seen.from.has(written)) return;
      seen.from.add(written);
      for (const key of replaced) seen.replaced.add(key);
      if (seen.from.size === uses.get(binding)) mark(binding.valueScope, binding.value, seen.replaced, depth + 1);
    }
  };
  for (const window of windows) mark(window.scope, window.node, new Set(), 0);
  return found;
}

export function securityFindings(program: JsProgram, writes: Writes): { findings: Finding[]; undecided: string[] } {
  const findings = new Map<string, Finding>();
  const undecided = new Set<string>();
  /** Whether an object may bring preferences of its own when spread. Kept, because one object may be spread many times. */
  const replacing = new Map<Node, boolean>();
  const mayReplace = (node: Node): boolean => {
    let answer = replacing.get(node);
    if (answer === undefined) {
      answer = node.type !== "ObjectExpression" || node.properties.some((item) => item.type === "SpreadElement" || keyOf(item) === null || keyOf(item) === "webPreferences");
      replacing.set(node, answer);
    }
    return answer;
  };
  const inPlace = writtenInPlace(program, writes);
  const report = (reading: Reading, file: string): void => {
    if (reading.undecided) undecided.add(file);
    for (const [preference, candidates] of reading.state) {
      const weak = WEAKENING.get(preference) as boolean;
      for (const candidate of candidates) {
        if (candidate.value === null) undecided.add(candidate.at.module.file);
        if (candidate.value !== weak) continue;
        const evidence = candidate.at.module.at(candidate.at.node.start);
        const key = `${preference}:${evidence.file}:${evidence.offset}`;
        const conditions = [...new Set(candidate.conditions)];
        const doubts = [...new Set(candidate.doubts)];
        if (!inPlace.has(candidate.at.node)) doubts.push("it may be changed before use");
        const inferred = conditions.length > 0 || doubts.length > 0;
        if (findings.get(key)?.confidence === "inferred") continue;
        findings.set(key, {
          preference,
          value: weak,
          evidence,
          confidence: inferred ? "inferred" : "confirmed",
          ...(conditions.length > 0 ? { condition: conditions.join(" and ") } : {}),
          ...(inferred ? { reason: doubts.length > 0 ? `Written as ${weak}, but ${doubts.join(" and ")}.` : `Applies only under a condition.` } : {}),
        });
      }
    }
  };

  for (const module of program.modules.values()) {
    walk(module.ast, module.scopes, (node, scope, ancestors) => {
      if (node.type !== "ObjectExpression") return;
      const position = node.properties.findLastIndex((item) => keyOf(item) === "webPreferences");
      const property = node.properties[position];
      if (property?.type !== "Property") return;
      const reading = newReading();
      const here = { module, scope, node };
      // A choice made in the expression around this object is a condition on what it holds.
      const boundary = ancestors.findLast((ancestor) => ancestor.type.endsWith("Statement") || ancestor.type === "VariableDeclaration" || ancestor.type.includes("Function")) ?? null;
      const condition = boundary && reachCondition(program, here, ancestors, boundary);
      read(program, writes, reading, { module, scope, node: property.value as Node }, condition ? [condition] : [], 0);
      for (const item of node.properties.slice(position + 1)) {
        if (item.type !== "SpreadElement") continue;
        const spread = follow(program, { module, scope, node: item.argument });
        if (mayReplace(spread.node)) {
          reading.undecided = true;
          doubtAll(reading, "a later spread may replace the preferences");
        }
      }
      // Writes to the object that holds them: `options.webPreferences.sandbox = true`.
      const parent = ancestors.at(-1);
      const holder = parent?.type === "VariableDeclarator" ? parent.id : parent?.type === "AssignmentExpression" ? parent.left : null;
      const binding = holder?.type === "Identifier" ? scope.lookup(holder.name) : null;
      const later = ((binding && writes.properties.get(binding)) || []).slice(0, 256).filter((write) => write.path[0] === "webPreferences" || write.path[0] === null);
      if (later.some((write) => write.path.length === 1)) doubtAll(reading, "the preferences are replaced later");
      apply(program, writes, reading, later, 1, []);
      report(reading, module.file);
    });
  }

  for (const write of writes.preferences) {
    const reading = newReading();
    const position = write.path.indexOf("webPreferences");
    const conditions = write.condition ? [write.condition] : [];
    if (position === write.path.length - 1) {
      if (write.value) read(program, writes, reading, write.value, conditions, 0);
      else reading.undecided = true;
    } else if (position === write.path.length - 2) {
      const name = write.path.at(-1);
      if (name === null) reading.undecided = true;
      else if (name && WEAKENING.has(name)) {
        if (write.value) set(reading, name, candidateOf(program, writes, write.value, conditions, []));
        else reading.undecided = true;
      }
    }
    report(reading, write.at.module.file);
  }
  return { findings: [...findings.values()], undecided: [...undecided].sort() };
}
