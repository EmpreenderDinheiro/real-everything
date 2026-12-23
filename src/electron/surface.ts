/**
 * What an Electron application can do to the machine and its user: windows, shortcuts, menus, protocols,
 * processes and the settings that weaken its sandbox. Values are read from the code, never computed by running it.
 */
import { z } from "zod";
import { defineOperation } from "../core/operation.ts";
import { excerpt } from "../core/redact.ts";
import { type AppSource, withSource } from "../core/source.ts";
import type { Evidence } from "../core/types.ts";
import { type JsProgram, propertyName } from "../js/program.ts";
import type { Node } from "../js/parse.ts";
import { type Binding, isFunctionNode, walk } from "../js/scope.ts";
import { LIMITS, Output } from "./budget.ts";
import { type Bundle, loadBundle } from "./bundle.ts";
import { type Index, type Sink, type Site, indexProgram, trace } from "./flow.ts";
import { WEAKENING, securityFindings } from "./security.ts";
import { COMPUTED, type Located, conditionOf, constantOf, describeText, filePaths, follow, property, shown, unwrap } from "./values.ts";
import { type Write, type Writes, indexWrites, reachCondition } from "./writes.ts";

type Value = string | number | boolean | null | Value[] | { [key: string]: Value };

interface Conditional {
  /** The nested key the options belong under, empty for the top level. */
  path: string;
  condition: string;
  options: Value;
}

const WINDOW_CLASSES = new Set(["BrowserWindow", "BaseWindow", "WebContentsView", "BrowserView"]);
const MAX_DEPTH = 8;
const MAX_TEXT = 200;
/** Values that repeat each other grow exponentially, so each one read has a budget of nodes. */
const MAX_NODES = 2000;
const MAX_CALLS = 100;

interface Budget {
  left: number;
}

/** The index of the program, with what is done to values after they are written and what is left to list. */
type Reader = Index & { writes: Writes; output: Output };

type Record_ = { [key: string]: Value };
const isPlain = (value: Value | undefined): value is Record_ => value !== null && typeof value === "object" && !Array.isArray(value);

/** Something unseen may replace these, so the written security preferences cannot be stated. */
function doubt(result: Record_): void {
  for (const [key, value] of Object.entries(result)) {
    if (WEAKENING.has(key)) result[key] = COMPUTED;
    else if (key === "webPreferences" && isPlain(value)) doubt(value);
  }
}

/** Marks what is assigned after the object is written. */
function overwrite(result: Record_, writes: readonly Write[]): void {
  for (const { path } of writes.slice(0, 64)) {
    let target = result;
    for (const [position, name] of path.entries()) {
      if (name === null) {
        target["..."] = COMPUTED;
        doubt(target);
        break;
      }
      const child = Object.hasOwn(target, name) ? target[name] : undefined;
      if (position === path.length - 1 || !isPlain(child)) {
        target[excerpt(name)] = COMPUTED;
        break;
      }
      target = child;
    }
  }
}

/** The single object or array a helper function returns, so `new BrowserWindow(options())` still reads. */
function returned(index: Index, at: Located): Located | null {
  if (at.node.type !== "CallExpression" || at.node.callee.type === "Super") return null;
  const target = index.functionAt({ ...at, node: at.node.callee });
  if (!target) return null;
  const module = [...index.program.modules.values()].find((candidate) => candidate.scopes.byNode.get(target) !== undefined);
  const scope = module?.scopes.byNode.get(target);
  if (!module || !scope) return null;
  if (target.body.type !== "BlockStatement") return { module, scope, node: target.body };
  const returns = target.body.body.filter((statement) => statement.type === "ReturnStatement");
  const value = returns.length === 1 ? returns[0]?.argument : null;
  return value ? { module, scope: module.scopes.byNode.get(target.body) ?? scope, node: value } : null;
}

/** The branches a spread can take, each with what it takes for that branch to happen. */
function branches(program: JsProgram, at: Located): { condition: string | null; at: Located }[] {
  const node = unwrap(at.node);
  if (node.type === "ConditionalExpression") {
    const test = { ...at, node: node.test };
    return [
      { condition: conditionOf(program, test), at: { ...at, node: node.consequent } },
      { condition: conditionOf(program, test, true), at: { ...at, node: node.alternate } },
    ];
  }
  if (node.type === "LogicalExpression" && node.operator === "&&") return [{ condition: conditionOf(program, { ...at, node: node.left }), at: { ...at, node: node.right } }];
  return [{ condition: null, at }];
}

function evaluate(index: Reader, at: Located, conditional: Conditional[] | null = null, path = "", depth = 0, budget: Budget = { left: MAX_NODES }): Value {
  if (depth > MAX_DEPTH || --budget.left < 0 || !index.output.take()) return COMPUTED;
  const { writes } = index;
  const trail: { binding: Binding; base: boolean }[] = [];
  const found = follow(index.program, at, 0, undefined, (binding, base) => trail.push({ binding, base }));
  // Assigned only on some paths, or taken from an object that may have changed: no single value can be stated.
  if (trail.some(({ binding, base }) => writes.conditional.has(binding) || (base && (binding.mutated || writes.passed.has(binding))))) return COMPUTED;
  const result = valueOf(index, found, conditional, path, depth, budget);
  if (!isPlain(result)) return result;
  for (const { binding, base } of trail) {
    if (base) continue;
    const later = writes.properties.get(binding) ?? [];
    overwrite(result, later);
    if (writes.passed.has(binding) || (binding.mutated && later.length === 0)) {
      doubt(result);
      result["..."] = COMPUTED;
    }
  }
  return result;
}

function valueOf(index: Reader, found: Located, conditional: Conditional[] | null, path: string, depth: number, budget: Budget): Value {
  const { program } = index;
  const { node } = found;
  const next = (child: Node, key: string = path): Value => evaluate(index, { ...found, node: child }, conditional, key, depth + 1, budget);
  switch (node.type) {
    case "Literal":
      return typeof node.value === "string" ? excerpt(node.value.slice(0, 4 * MAX_TEXT), MAX_TEXT) : typeof node.value === "number" || typeof node.value === "boolean" || node.value === null ? node.value : COMPUTED;
    case "Identifier":
      return node.name === "undefined" && !found.scope.lookup("undefined") ? null : COMPUTED;
    case "UnaryExpression": {
      if (node.operator === "void") return null;
      const inner = next(node.argument);
      if (node.operator === "!" && inner !== COMPUTED) return !inner;
      return node.operator === "-" && typeof inner === "number" ? -inner : COMPUTED;
    }
    case "TemplateLiteral":
    case "BinaryExpression": {
      if (node.type === "BinaryExpression" && node.left.type !== "PrivateIdentifier") {
        const [left, right] = [next(node.left), next(node.right)];
        if (node.operator !== "+") return COMPUTED;
        if (typeof left === "number" && typeof right === "number") return left + right;
      }
      const [file] = filePaths(program, found);
      return file ?? constantOf(program, found) ?? COMPUTED;
    }
    case "ArrayExpression":
      if (node.elements.length > MAX_NODES) return COMPUTED;
      return node.elements.map((element) => (element && element.type !== "SpreadElement" ? next(element) : element ? COMPUTED : null));
    case "ObjectExpression": {
      const result: Record_ = {};
      for (const property of node.properties) {
        if (budget.left < 0) {
          result["..."] = COMPUTED;
          break;
        }
        if (property.type === "SpreadElement") {
          for (const branch of branches(program, { ...found, node: property.argument })) {
            const value = evaluate(index, branch.at, conditional, path, depth + 1, budget);
            const plain = isPlain(value);
            if (branch.condition === null && plain) {
              if ("..." in value) doubt(result);
              Object.assign(result, value);
            } else if (plain && conditional) {
              // What the condition may replace is no longer known for certain.
              for (const key of Object.keys(value)) if (Object.hasOwn(result, key)) result[key] = COMPUTED;
              if (Object.keys(value).length > 0) conditional.push({ path, condition: branch.condition as string, options: value });
            } else if (branch.condition === null || (value !== false && value !== null)) {
              doubt(result);
              result["..."] = COMPUTED;
            }
          }
          continue;
        }
        const key = !property.computed && property.key.type === "Identifier" ? property.key.name : constantOf(program, { ...found, node: property.key as Node });
        if (key === null) {
          result["..."] = COMPUTED;
          continue;
        }
        result[excerpt(key)] = property.kind !== "init" || property.method || isFunctionNode(property.value as Node) ? COMPUTED : next(property.value as Node, path ? `${path}.${key}` : key);
      }
      return result;
    }
    case "ConditionalExpression": {
      const [first, second] = [next(node.consequent), next(node.alternate)];
      return JSON.stringify(first) === JSON.stringify(second) ? first : COMPUTED;
    }
    default: {
      const [file] = filePaths(program, found);
      if (file !== undefined) return file;
      const result = returned(index, found);
      return result ? evaluate(index, result, conditional, path, depth + 1, budget) : COMPUTED;
    }
  }
}

/** Scheme, host and path only: queries, fragments and credentials can carry secrets. */
export function urlTarget(text: string): string {
  const bare = text.split(/[?#]/)[0] as string;
  return bare.replace(/^([a-z][\w+.-]*:\/\/)[^/]*@/i, "$1");
}

interface MenuItem {
  label?: string;
  role?: string;
  type?: string;
  accelerator?: string;
  condition?: string;
  submenu?: MenuItem[];
}

/** Later `push` and `unshift` calls on a binding, and `append` calls on a `new Menu()`, with their condition. */
type Additions = Map<Binding | Node, { values: Located[]; condition: string | null }[]>;

function menuItems(index: Reader, additions: Additions, at: Located, condition: string | null, depth = 0, budget: Budget = { left: MAX_NODES }): MenuItem[] {
  const { program } = index;
  const join = (other: string | null): string | null => (condition && other ? `${condition} and ${other}` : (condition ?? other));
  const tagged = (item: MenuItem): MenuItem => (condition ? { ...item, condition } : item);
  if (!index.output.take()) return [];
  if (depth > MAX_DEPTH * 2 || --budget.left < 0) return [tagged({ label: COMPUTED })];
  const written = unwrap(at.node);
  if (written.type === "ConditionalExpression" || (written.type === "LogicalExpression" && written.operator === "&&")) {
    return branches(program, at).flatMap((branch) => menuItems(index, additions, branch.at, join(branch.condition), depth + 1, budget));
  }
  const found = follow(program, at);
  const { node } = found;
  const more: MenuItem[] = [];
  if (written.type === "Identifier") {
    const binding = at.scope.lookup(written.name);
    for (const addition of (binding && additions.get(binding)) || []) {
      for (const value of addition.values) more.push(...menuItems(index, additions, value, join(addition.condition), depth + 1, budget));
    }
  }
  const nested = (child: Node, extra: string | null = null): MenuItem[] => menuItems(index, additions, { ...found, node: child }, join(extra), depth + 1, budget);
  switch (node.type) {
    case "ArrayExpression":
      return [...node.elements.flatMap((element) => (element ? nested(element.type === "SpreadElement" ? element.argument : element) : [])), ...more];
    case "ObjectExpression": {
      const item: MenuItem = {};
      for (const key of ["label", "role", "type", "accelerator"] as const) {
        const value = property(program, found, key);
        if (value) item[key] = describeText(program, value);
      }
      const submenu = property(program, found, "submenu");
      if (submenu) item.submenu = menuItems(index, additions, submenu, null, depth + 1, budget);
      return [tagged(item)];
    }
    case "CallExpression": {
      if (node.callee.type === "MemberExpression" && node.callee.object.type !== "Super") {
        const method = propertyName(node.callee);
        if (method === "filter") return [...nested(node.callee.object), ...more];
        if (method === "concat") return [node.callee.object, ...node.arguments].flatMap((part) => (part.type === "SpreadElement" ? [] : nested(part)));
      }
      const result = returned(index, found);
      if (result) return menuItems(index, additions, result, condition, depth + 1, budget);
      return [tagged({ label: COMPUTED }), ...more];
    }
    case "Literal":
      return more;
    case "NewExpression": {
      const kind = program.electronMember(found.module, found.scope, node.callee as Node);
      if (kind === "Menu") {
        const appended = (additions.get(node) ?? []).flatMap((addition) => addition.values.flatMap((value) => menuItems(index, additions, value, join(addition.condition), depth + 1, budget)));
        return [...appended, ...more];
      }
      const [options] = node.arguments;
      if (kind === "MenuItem" && options && options.type !== "SpreadElement") return nested(options);
      return [tagged({ label: COMPUTED }), ...more];
    }
    default:
      return [tagged({ label: COMPUTED }), ...more];
  }
}

/** The expression a menu value comes from, through a helper that returns it. */
function builtBy(index: Reader, at: Located): Node {
  const found = follow(index.program, at);
  const result = returned(index, found);
  return result ? follow(index.program, result).node : found.node;
}

interface Call {
  method: string;
  args: Value[];
  evidence: Evidence;
  /** The variable holds more than one instance and the code does not show which one is meant. */
  shared?: true;
}

interface Instance {
  node: Node;
  /** The function that creates it, null at module level. */
  owner: Node | null;
  /** The innermost branch, loop or handler it is created in, null when it always is. */
  branch: Node | null;
}

/** The part of the enclosing function that has to run for this one to run. */
function branchOf(node: Node, ancestors: readonly Node[]): Node | null {
  let child = node;
  for (let depth = ancestors.length - 1; depth >= 0; depth -= 1) {
    const parent = ancestors[depth] as Node;
    if (isFunctionNode(parent)) return null;
    if ((parent.type === "IfStatement" || parent.type === "ConditionalExpression") && child !== parent.test) return child;
    if (parent.type === "LogicalExpression" && child === parent.right) return child;
    if (parent.type === "SwitchCase" || parent.type === "CatchClause" || parent.type === "TryStatement" || /^(?:For|While|DoWhile)/.test(parent.type)) return child;
    child = parent;
  }
  return null;
}

/**
 * The instances a call may be made on. Those made by other functions are ruled out only when the calling
 * function, not the top of a module, has certainly made one of its own by then. Functions inside it still count,
 * because it may have called them since.
 */
function possible(held: readonly Instance[], use: Node, owner: Node | null): readonly Instance[] {
  if (held.length < 2) return held;
  const near: Instance[] = [];
  const elsewhere: Instance[] = [];
  for (const instance of held) (instance.owner === owner ? near : elsewhere).push(instance);
  const before = near.filter((instance) => instance.node.start < use.start);
  const certain = before.findLastIndex(({ branch }) => !branch || (branch.start <= use.start && use.end <= branch.end));
  const local = before.length === 0 ? near : before.slice(Math.max(certain, 0));
  if (certain < 0 || owner === null) return [...local, ...elsewhere];
  return [...local, ...elsewhere.filter((instance) => instance.owner !== null && owner.start <= instance.owner.start && instance.owner.end <= owner.end)];
}

/** Calls made on whatever a `new` expression was stored in, keyed by the `new` node. */
function callsOnInstances(index: Reader, created: ReadonlySet<Node>, menus: ReadonlySet<Node>): { calls: Map<Node, Call[]>; additions: Additions; unlisted: boolean } {
  const { program, output } = index;
  const holders = new Map<Binding | string, Instance[]>();
  const uses: { key: Binding | string; method: string; site: Site; owner: Node | null }[] = [];
  const appends: { key: Binding | string; value: Located; condition: string | null }[] = [];
  const additions: Additions = new Map();
  const add = (key: Binding | Node, values: Located[], condition: string | null): void => {
    const list = additions.get(key);
    if (!list) additions.set(key, [{ values, condition }]);
    else if (list.length < MAX_CALLS) list.push({ values, condition });
  };
  for (const module of program.modules.values()) {
    walk(module.ast, module.scopes, (node, scope, ancestors) => {
      /** A binding, or a `this.field` within its class. */
      const keyOf = (target: Node): Binding | string | null => {
        if (target.type === "Identifier") return scope.lookup(target.name);
        if (target.type !== "MemberExpression" || target.object.type !== "ThisExpression") return null;
        const owner = ancestors.findLast((ancestor) => ancestor.type === "ClassBody");
        const field = target.property.type === "PrivateIdentifier" ? `#${target.property.name}` : propertyName(target);
        return owner && field ? `${module.file}:${owner.start}:${field}` : null;
      };
      const owner = (): Node | null => ancestors.findLast((ancestor) => isFunctionNode(ancestor)) ?? null;
      if (node.type === "NewExpression" && created.has(node)) {
        for (let depth = ancestors.length - 1; depth >= 0; depth -= 1) {
          const parent = ancestors[depth] as Node;
          if (parent.type === "ConditionalExpression" || parent.type === "LogicalExpression" || parent.type === "SequenceExpression") continue;
          const target = parent.type === "VariableDeclarator" ? parent.id : parent.type === "AssignmentExpression" ? parent.left : null;
          const key = target && keyOf(target as Node);
          if (key) {
            const instance = { node, owner: owner(), branch: branchOf(node, ancestors) };
            const held = holders.get(key);
            if (!held) holders.set(key, [instance]);
            else if (held.length < MAX_CALLS) held.push(instance);
          }
          // `a = b = new X()` stores the instance in both.
          if (parent.type !== "AssignmentExpression") break;
        }
      }
      if (node.type !== "CallExpression" || node.callee.type !== "MemberExpression" || node.callee.object.type === "Super") return;
      const method = propertyName(node.callee);
      if (!method) return;
      let receiver = unwrap(node.callee.object);
      if (receiver.type === "MemberExpression" && propertyName(receiver) === "webContents" && receiver.object.type !== "Super") receiver = unwrap(receiver.object);
      const key = keyOf(receiver);
      if (!key) return;
      const guarded = (): string | null => reachCondition(program, { module, scope, node }, ancestors, null);
      const values = () => node.arguments.flatMap((argument) => (argument.type === "SpreadElement" ? [] : [{ module, scope, node: argument as Node }]));
      if (/^(?:set|load)/.test(method)) uses.push({ key, method, site: { module, scope, node }, owner: owner() });
      else if (method === "append" || method === "insert") {
        const value = values().at(-1);
        if (value && appends.length < LIMITS.values) appends.push({ key, value, condition: guarded() });
      } else if ((method === "push" || method === "unshift") && typeof key !== "string") add(key, values(), guarded());
    });
  }
  let unlisted = false;
  for (const { key, value, condition } of appends) {
    unlisted ||= typeof key !== "string" && key.parameter !== null && !holders.has(key);
    for (const instance of holders.get(key) ?? []) if (menus.has(instance.node)) add(instance.node, [value], condition);
  }
  const calls = new Map<Node, Call[]>();
  for (const { key, method, site, owner } of uses) {
    const held = holders.get(key) ?? [];
    const chosen = possible(held, site.node, owner);
    for (const instance of chosen) {
      const list = calls.get(instance.node) ?? [];
      if (list.length >= MAX_CALLS || !output.take()) continue;
      calls.set(instance.node, list);
      const args = site.node.arguments.slice(0, 10).map((argument) => {
        if (argument.type === "SpreadElement") return COMPUTED;
        const at = { module: site.module, scope: site.scope, node: argument as Node };
        if (method === "loadURL") return urlTarget(describeText(program, at));
        if (method === "loadFile") return filePaths(program, at)[0] ?? describeText(program, at);
        return evaluate(index, at);
      });
      list.push({ method, args: method.startsWith("load") ? args.slice(0, 1) : args, evidence: site.module.at(site.node.start), ...(chosen.length > 1 ? { shared: true as const } : {}) });
    }
  }
  return { calls, additions, unlisted };
}

/** The package and member a callee stands for, also through `promisify`. */
function processCall(program: JsProgram, at: Located): string | null {
  const member = program.packageMember(at.module, at.scope, at.node);
  if (member?.source === "child_process") return member.path.join(".");
  if (at.node.type !== "Identifier") return null;
  const value = program.resolve(at.module, at.scope, at.node.name)?.binding;
  if (value?.value?.type !== "CallExpression") return null;
  const [first] = value.value.arguments;
  if (!first || first.type === "SpreadElement") return null;
  const wrapped = program.packageMember(at.module, value.valueScope, first);
  const by = value.value.callee.type === "Super" ? null : program.packageMember(at.module, value.valueScope, value.value.callee);
  return by?.source === "util" && by.path.at(-1) === "promisify" && wrapped?.source === "child_process" ? wrapped.path.join(".") : null;
}

const PROTOCOL_METHODS = /^(?:handle|register\w*Protocol|intercept\w*Protocol)$/;
const PERMISSION_HANDLERS = /^set(?:PermissionRequest|PermissionCheck|DevicePermission|DisplayMediaRequest|USBProtectedClasses|BluetoothPairing)Handler$/;

/** Sinks whose value of interest may arrive through wrapper functions. */
function sinks(program: JsProgram): (site: Site) => Sink | null {
  return (site) => {
    const { module, scope, node } = site;
    if (node.callee.type === "Super") return null;
    const electron = program.electronMember(module, scope, node.callee) ?? "";
    const sink = (verb: string): Sink => ({ verb, argument: 0 });
    if (node.type === "NewExpression") {
      const member = program.packageMember(module, scope, node.callee);
      return member?.source === "worker_threads" && member.path.join(".") === "Worker" ? sink("Worker") : null;
    }
    const spawned = processCall(program, { module, scope, node: node.callee });
    if (spawned && /^(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)$/.test(spawned)) return sink(`child_process.${spawned}`);
    if (/^(?:utilityProcess\.fork|globalShortcut\.(?:register|registerAll)|app\.(?:setAsDefaultProtocolClient|removeAsDefaultProtocolClient|on|once)|powerMonitor\.(?:on|once|addListener))$/.test(electron)) return sink(electron);
    if (node.callee.type !== "MemberExpression" || node.callee.object.type === "Super") return null;
    const method = propertyName(node.callee) ?? "";
    const object = node.callee.object;
    const onProtocol = /^protocol\./.test(electron) || (object.type === "MemberExpression" && propertyName(object) === "protocol");
    return onProtocol && PROTOCOL_METHODS.test(method) ? sink(`protocol.${method}`) : null;
  };
}

/** Packages in the application that ship compiled add-ons. */
function nativePackages(source: AppSource): Set<string> {
  const found = new Set<string>();
  for (const { path } of source.files) {
    if (!path.endsWith(".node")) continue;
    const owner = [...path.matchAll(/node_modules\/((?:@[^/]+\/)?[^/]+)/g)].at(-1)?.[1];
    if (owner) found.add(owner);
  }
  return found;
}

export async function analyseSurface(source: AppSource) {
  const bundle: Bundle = await loadBundle(source);
  const { program } = bundle;
  const limitations = new Set(bundle.limitations);
  const output = new Output();
  const index: Reader = Object.assign(indexProgram(program), { writes: indexWrites(program), output });
  const natives = nativePackages(source);

  const security = securityFindings(program, index.writes);
  const findings = security.findings.filter(() => output.take());
  if (security.undecided.length > 0) limitations.add(`A security preference could not be decided from the code in: ${security.undecided.slice(0, 5).join(", ")}${security.undecided.length > 5 ? " and other files" : ""}.`);
  for (const module of program.modules.values()) {
    walk(module.ast, module.scopes, (node, scope) => {
      if ((node.type !== "ClassDeclaration" && node.type !== "ClassExpression") || !node.superClass) return;
      if (WINDOW_CLASSES.has(program.electronMember(module, scope, node.superClass as Node) ?? "")) limitations.add(`A subclass of a window class is defined in ${module.file}; windows created from it are not listed.`);
    });
  }

  const windows: { type: string; site: Site; node: Node }[] = [];
  const trays: Site[] = [];
  const menuSites: Site[] = [];
  const menuUses: { kind: string; at: Located }[] = [];
  const notifications: { title: string; evidence: Evidence }[] = [];
  const schemes: { scheme: string; privileges: Value; evidence: Evidence }[] = [];
  const permissionHandlers: { handler: string; evidence: Evidence }[] = [];
  const singleInstanceLock: Evidence[] = [];
  const loginItem: { method: string; settings: Value; evidence: Evidence }[] = [];
  const dialogs: { method: string; evidence: Evidence }[] = [];
  const autoUpdater: { source: string; method: string; evidence: Evidence }[] = [];
  const nativeModules: { module: string; evidence: Evidence }[] = [];
  const switches: { name: string; value?: string; evidence: Evidence }[] = [];

  for (const site of index.sites) {
    const { module, scope, node } = site;
    if (node.callee.type === "Super") continue;
    const electron = program.electronMember(module, scope, node.callee) ?? "";
    const evidence = module.at(node.start);
    const argument = (position: number): Located | null => {
      const given = node.arguments[position];
      return given && given.type !== "SpreadElement" ? { module, scope, node: given as Node } : null;
    };
    const first = argument(0);
    if (node.type === "NewExpression") {
      if (WINDOW_CLASSES.has(electron)) output.add(windows, { type: electron, site, node });
      else if (electron === "Tray") output.add(trays, site);
      else if (electron === "Menu") output.add(menuSites, site);
      else if (electron === "Notification") {
        const title = first && property(program, first, "title");
        output.add(notifications, { title: title ? describeText(program, title) : COMPUTED, evidence });
      }
      continue;
    }
    const required = node.callee.type === "Identifier" && node.callee.name === "require" && !scope.lookup("require") && first ? constantOf(program, first) : null;
    if (required && (required.endsWith(".node") || natives.has(required) || required === "bindings")) output.add(nativeModules, { module: excerpt(required), evidence });
    const method = node.callee.type === "MemberExpression" ? (propertyName(node.callee) ?? "") : "";
    if (PERMISSION_HANDLERS.test(method)) output.add(permissionHandlers, { handler: method, evidence });
    if (electron === "Menu.buildFromTemplate") output.add(menuSites, site);
    else if (electron === "Menu.setApplicationMenu" && first) menuUses.push({ kind: "application", at: first });
    else if ((method === "setContextMenu" || method === "popUpContextMenu") && first) menuUses.push({ kind: "tray", at: first });
    else if (method === "popup" && node.callee.type === "MemberExpression" && node.callee.object.type !== "Super") menuUses.push({ kind: "context", at: { module, scope, node: node.callee.object } });
    else if (electron === "app.requestSingleInstanceLock") output.add(singleInstanceLock, evidence);
    else if (electron === "app.setLoginItemSettings" || electron === "app.getLoginItemSettings") output.add(loginItem, { method: electron.slice(4), settings: first ? evaluate(index, first) : null, evidence });
    else if (/^dialog\.show/.test(electron)) output.add(dialogs, { method: electron.slice(7), evidence });
    else if (/^app\.commandLine\.append(?:Switch|Argument)$/.test(electron)) {
      const value = argument(1);
      output.add(switches, { name: describeText(program, first), ...(value ? { value: describeText(program, value) } : {}), evidence });
    } else if (/(?:^|\.)registerSchemesAsPrivileged$/.test(electron || method) && first) {
      const list = follow(program, first);
      if (list.node.type !== "ArrayExpression") output.add(schemes, { scheme: COMPUTED, privileges: COMPUTED, evidence });
      else {
        for (const element of list.node.elements) {
          if (!element || element.type === "SpreadElement" || !output.take()) continue;
          const item = { ...list, node: element as Node };
          const privileges = property(program, item, "privileges");
          schemes.push({ scheme: describeText(program, property(program, item, "scheme")), privileges: privileges ? evaluate(index, privileges) : {}, evidence });
        }
      }
    }
    const updater = program.packageMember(module, scope, node.callee);
    if (electron.startsWith("autoUpdater.")) output.add(autoUpdater, { source: "electron", method: electron.slice(12), evidence });
    else if (updater?.source === "electron-updater" && updater.path[0] === "autoUpdater" && updater.path.length > 1) output.add(autoUpdater, { source: "electron-updater", method: updater.path.slice(1).join("."), evidence });
  }
  for (const module of program.modules.values()) {
    for (const statement of module.ast.body) {
      if (statement.type !== "ImportDeclaration") continue;
      const name = String(statement.source.value);
      if (name.endsWith(".node") || natives.has(name)) output.add(nativeModules, { module: excerpt(name), evidence: module.at(statement.start) });
    }
  }

  const shortcuts: { accelerator: string; evidence: Evidence; via: string[] }[] = [];
  const clientProtocols: { scheme: string; method: string; evidence: Evidence }[] = [];
  const appEvents = new Map<string, Evidence[]>();
  const powerEvents = new Map<string, Evidence[]>();
  const childProcesses: { method: string; target: string; evidence: Evidence; via: string[] }[] = [];
  const { hits } = trace(index, sinks(program));
  for (const hit of hits) {
    const evidence = hit.site.module.at(hit.site.node.start);
    const parts = hit.text();
    const value = parts.every((part) => part === null) ? COMPUTED : shown(parts);
    if (hit.verb.startsWith("globalShortcut.")) {
      const list = hit.verb.endsWith("registerAll") && hit.value ? follow(program, hit.value) : null;
      if (list?.node.type === "ArrayExpression") {
        for (const element of list.node.elements) if (element && element.type !== "SpreadElement") output.add(shortcuts, { accelerator: describeText(program, { ...list, node: element }), evidence, via: hit.via });
      } else output.add(shortcuts, { accelerator: value, evidence, via: hit.via });
    } else if (hit.verb.startsWith("protocol.") || hit.verb.endsWith("DefaultProtocolClient")) {
      output.add(clientProtocols, { scheme: value, method: hit.verb, evidence });
    } else if (hit.verb.startsWith("app.") || hit.verb.startsWith("powerMonitor.")) {
      if (!output.take()) continue;
      const events = hit.verb.startsWith("app.") ? appEvents : powerEvents;
      const list = events.get(value);
      if (list) list.push(evidence);
      else events.set(value, [evidence]);
    } else {
      const [file] = hit.value ? filePaths(program, hit.value) : [];
      output.add(childProcesses, { method: hit.verb, target: file ?? value, evidence, via: hit.via });
    }
  }

  const instances = new Set<Node>([...windows.map((window) => window.node), ...trays.map((site) => site.node)]);
  const menuInstances = new Set<Node>(menuSites.filter((site) => site.node.type === "NewExpression").map((site) => site.node));
  const { calls, additions, unlisted } = callsOnInstances(index, new Set([...instances, ...menuInstances]), menuInstances);
  let computed = false;
  const windowList = windows.map(({ type, site }) => {
    const { module, scope, node } = site;
    const [given] = node.arguments;
    const conditional: Conditional[] = [];
    const options = given && given.type !== "SpreadElement" ? evaluate(index, { module, scope, node: given as Node }, conditional) : given ? COMPUTED : {};
    computed ||= JSON.stringify(options).includes(COMPUTED);
    return { type, evidence: module.at(node.start), options, ...(conditional.length > 0 ? { conditional } : {}), calls: calls.get(node) ?? [] };
  });
  if (computed) limitations.add(`Some window options are only known at run time and are shown as ${COMPUTED}.`);
  if (windows.length > 0) limitations.add("Calls on a window are listed when they are made on the variable or field that received it, not after it is passed elsewhere. When a function makes a window and then calls another that replaces it, later calls are listed for the first only.");

  if (windows.length > 0 || findings.length > 0) limitations.add("Preferences that are not set use the defaults of the application's Electron version.");
  if (findings.some((finding) => finding.confidence === "confirmed")) limitations.add("A confirmed preference is written in the window's own options and no change to it was seen in the code that was read. Code that was not read, or that is built at run time, may still change it.");

  if (unlisted && menuSites.length > 0) limitations.add("Items that a function appends to a menu passed to it are not listed.");
  // The first use of each menu says what kind it is.
  const menuKinds = new Map<Node, string>();
  for (const use of menuUses) {
    const built = builtBy(index, use.at);
    if (!menuKinds.has(built)) menuKinds.set(built, use.kind);
  }

  const menus = menuSites.map((site) => {
    const { module, scope, node } = site;
    const [template] = node.arguments;
    const kind = menuKinds.get(node) ?? "template";
    const source = node.type === "NewExpression" && menuInstances.has(node) ? node : template && template.type !== "SpreadElement" ? (template as Node) : null;
    const items = source ? menuItems(index, additions, { module, scope, node: source }, null) : [];
    return { kind, evidence: module.at(node.start), items };
  });
  const trayList = trays.map(({ module, scope, node }) => {
    const [icon] = node.arguments;
    const at = icon && icon.type !== "SpreadElement" ? { module, scope, node: icon as Node } : null;
    return { icon: (at && filePaths(program, at)[0]) ?? describeText(program, at), evidence: module.at(node.start), calls: calls.get(node) ?? [] };
  });
  const events = (map: Map<string, Evidence[]>) => [...map].map(([event, evidence]) => ({ event, evidence })).sort((a, b) => a.event.localeCompare(b.event));

  return {
    data: {
      windows: windowList,
      shortcuts,
      menus,
      trays: trayList,
      protocols: { handlers: clientProtocols, privilegedSchemes: schemes },
      appEvents: events(appEvents),
      powerEvents: events(powerEvents),
      permissionHandlers,
      notifications,
      singleInstanceLock,
      loginItem,
      dialogs,
      autoUpdater,
      nativeModules: { required: nativeModules, packaged: [...natives].sort() },
      childProcesses,
      commandLineSwitches: switches,
      securityFindings: findings,
    },
    limitations: [...limitations, ...output.limitations()],
  };
}

export const electronSurface = defineOperation({
  name: "electron.surface",
  title: "Map an Electron app's desktop surface",
  description:
    "Lists what an Electron application does on the desktop: windows with their options and later calls, global shortcuts, menus and tray, protocols, app and power events, permission handlers, notifications, dialogs, updates, native modules, child processes, command line switches and weakened security preferences. Reads code, never runs it.",
  input: { target: z.string().min(1).describe("Path to an installed Electron application, its .asar archive, or a directory of its files") },
  positional: ["target"],
  run: async (input, { policy }) => withSource(policy, input.target, analyseSurface),
});
