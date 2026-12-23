import { z } from "zod";
import { defineOperation } from "../core/operation.ts";
import { excerpt } from "../core/redact.ts";
import { type AppSource, withSource } from "../core/source.ts";
import { type Evidence, errorMessage } from "../core/types.ts";
import { type JsProgram, type Module, parseModule, propertyName } from "../js/program.ts";
import { type Node, childrenOf } from "../js/parse.ts";
import { type FunctionNode, type Scope, isFunctionNode, walk } from "../js/scope.ts";
import { Output } from "./budget.ts";
import { type Bundle, type ProcessKind, loadBundle } from "./bundle.ts";
import { type Hit, type Index, type Sink, type Site, type Wrapper, indexProgram, trace } from "./flow.ts";
import { type Located, follow, marked, nameKey, shown, textOf, unwrap } from "./values.ts";

type Direction = "renderer-to-main" | "main-to-renderer" | "renderer-to-host";
type Role = "registration" | "use" | "removal";

const MAIN_VERBS: Record<string, Role> = { handle: "registration", handleOnce: "registration", on: "registration", once: "registration", addListener: "registration", removeHandler: "removal" };
const RENDERER_VERBS: Record<string, Role> = { invoke: "use", send: "use", sendSync: "use", sendToHost: "use", postMessage: "use", on: "registration", once: "registration", addListener: "registration" };
const REQUEST_RESPONSE = /\.(?:handle|handleOnce|invoke|sendSync)$/;
const WINDOW_CLASSES = /^(?:BrowserWindow|BaseWindow|WebContentsView|BrowserView)$/;

function meaning(verb: string): { direction: Direction; role: Role } {
  const [object, method] = verb.split(".") as [string, string];
  if (object === "ipcMain") return { direction: "renderer-to-main", role: MAIN_VERBS[method] ?? "registration" };
  if (object !== "ipcRenderer") return { direction: "main-to-renderer", role: "use" };
  if (method === "sendToHost") return { direction: "renderer-to-host", role: "use" };
  const role = RENDERER_VERBS[method] ?? "use";
  return { direction: role === "registration" ? "main-to-renderer" : "renderer-to-main", role };
}

/** Functions handed straight to `ipcMain.on` and friends, whose first parameter is therefore an IPC event. */
function listeners(index: Index): Set<FunctionNode> {
  const found = new Set<FunctionNode>();
  for (const site of index.sites) {
    if (site.node.type !== "CallExpression" || site.node.callee.type === "Super") continue;
    if (!/^ipcMain\.(?:on|once|handle|handleOnce)$/.test(index.program.electronMember(site.module, site.scope, site.node.callee) ?? "")) continue;
    const listener = site.node.arguments[1];
    const target = listener && listener.type !== "SpreadElement" ? index.functionAt({ module: site.module, scope: site.scope, node: listener }) : null;
    if (target) found.add(target);
  }
  return found;
}

/** The property names that lead to a receiver, following aliases, and what they start from. */
function chain(program: JsProgram, at: Located): { segments: string[]; root: Located } {
  const segments: string[] = [];
  let current = at;
  for (let hops = 0; hops < 24; hops += 1) {
    const node = unwrap(current.node);
    current = { ...current, node };
    if (node.type === "MemberExpression" && node.object.type !== "Super") {
      segments.unshift(propertyName(node) ?? "?");
      current = { ...current, node: node.object };
      continue;
    }
    if (node.type === "Identifier") {
      const resolved = program.resolve(current.module, current.scope, node.name);
      const value = resolved?.binding.value;
      if (resolved && value && resolved.binding.path.length === 0 && (value.type === "MemberExpression" || value.type === "ChainExpression" || value.type === "Identifier") && value !== node) {
        current = { module: resolved.module, scope: resolved.binding.valueScope, node: value };
        continue;
      }
    }
    break;
  }
  return { segments, root: current };
}

/** Whether a call sends to a renderer, and whether that is proven or only its shape. */
function rendererSend(index: Index, site: Site, events: Set<FunctionNode>): Sink | null {
  const { module, scope, node } = site;
  if (node.type !== "CallExpression" || node.callee.type !== "MemberExpression" || node.callee.object.type === "Super") return null;
  const method = propertyName(node.callee);
  const { program } = index;
  const receiver = node.callee.object;
  const isEvent = (root: Located): boolean => {
    if (root.node.type !== "Identifier") return false;
    const parameter = root.scope.lookup(root.node.name)?.parameter;
    return parameter?.index === 0 && events.has(parameter.function);
  };
  if (method === "reply") return isEvent({ module, scope, node: receiver }) ? { verb: "event.reply", argument: 0 } : null;
  if (method !== "send" && method !== "postMessage" && method !== "sendToFrame") return null;

  const { segments, root } = chain(program, { module, scope, node: receiver });
  const argument = method === "sendToFrame" ? 1 : 0;
  const electron = (at: Located): string => program.electronMember(at.module, at.scope, at.node) ?? "";
  // What the receiver chain starts from: an electron export, a call on one, or a window made here.
  const origin = follow(program, root);
  const source =
    origin.node.type === "NewExpression" || origin.node.type === "CallExpression"
      ? origin.node.callee.type === "Super" ? "" : electron({ ...origin, node: origin.node.callee })
      : electron(root);
  const fromElectron = /^(?:webContents|webFrameMain|BrowserWindow)\b/.test(source) || (WINDOW_CLASSES.test(source) && origin.node.type === "NewExpression");
  const segment = segments.find((name) => /^(?:webContents|sender|senderFrame|mainFrame|focusedFrame)$/.test(name));
  if (segment) {
    const proven = fromElectron || (segment.startsWith("sender") && isEvent(root));
    return { verb: `webContents.${method}`, argument, inferred: !proven };
  }
  const last = segments.at(-1) ?? (receiver.type === "Identifier" ? receiver.name : "");
  if (fromElectron && /^(?:webContents|webFrameMain)\./.test(source)) return { verb: `webContents.${method}`, argument };
  return /^(?:frame|webContents|contents|wc)$/i.test(last) && method !== "postMessage" ? { verb: `webContents.${method}`, argument, inferred: true } : null;
}

function ipcSink(index: Index, events: Set<FunctionNode>): (site: Site) => Sink | null {
  const { program } = index;
  return (site) => {
    const { module, scope, node } = site;
    if (node.type !== "CallExpression" || node.callee.type === "Super") return null;
    const member = program.electronMember(module, scope, node.callee);
    if (member) {
      const [object, method, extra] = member.split(".") as [string, string?, string?];
      if (!method || extra) return null;
      const known = object === "ipcMain" ? MAIN_VERBS : object === "ipcRenderer" ? RENDERER_VERBS : null;
      if (known) return Object.hasOwn(known, method) ? { verb: member, argument: 0 } : null;
    }
    // `webContents.ipc` is an ipcMain scoped to one window.
    const { callee } = node;
    if (callee.type === "MemberExpression" && callee.object.type === "MemberExpression" && propertyName(callee.object) === "ipc") {
      const method = propertyName(callee) ?? "";
      const { segments } = chain(program, { module, scope, node: callee.object });
      if (Object.hasOwn(MAIN_VERBS, method) && segments.some((name) => name === "webContents" || name === "mainFrame")) return { verb: `ipcMain.${method}`, argument: 0 };
    }
    return rendererSend(index, site, events);
  };
}

export interface Member {
  path: string;
  kind: "function" | "object" | "value";
  arity: number | null;
  channels: { channel: string; verb: string }[];
  /** The member hands a caller-chosen channel to this IPC call. */
  passthrough?: string;
  /** Calls found in renderer files. */
  calls: number;
}

interface Exposure {
  global: string;
  members: Member[];
  passthrough: Map<string, Wrapper>;
  evidence: Evidence;
}

interface Exposed {
  exposures: Exposure[];
  /** Hit to the first exposed member that reaches it. */
  exposedAs: Map<Hit, string>;
  /** Functions whose caller-chosen channel is reachable through an exposed member. */
  forwarders: Set<FunctionNode>;
}

const MAX_MEMBER_DEPTH = 6;
const MAX_VIA = 20;
/** Shared by all members: every one of them may call the same large helper. */
const MAX_VISITS = 2_000_000;
const MAX_VISITS_PER_MEMBER = 20_000;

function exposures(index: Index, hits: readonly Hit[], wrappers: Map<FunctionNode, Wrapper[]>, output: Output, limitations: Set<string>): Exposed {
  const { program } = index;
  const bySite = new Map<Node, Hit[]>();
  for (const hit of hits) {
    const list = bySite.get(hit.site.node);
    if (list) list.push(hit);
    else bySite.set(hit.site.node, [hit]);
  }
  let visits = MAX_VISITS;
  const exposedAs = new Map<Hit, string>();
  const forwarders = new Set<FunctionNode>();
  const result: Exposure[] = [];
  /** What each member reaches, applied at the end: a later property may remove the member. */
  const reaches = new Map<Member, { hits: Hit[]; full: string; forwarders: FunctionNode[] }>();

  /** The IPC calls a member's code reaches, through local helper functions too. */
  const reached = (at: Located): Hit[] => {
    const found = new Set<Hit>();
    const visited = new Set<Node>();
    const pending: { node: Node; depth: number }[] = [{ node: at.node, depth: 0 }];
    const enter = (target: FunctionNode, depth: number): void => {
      if (depth < 4 && !visited.has(target)) pending.push({ node: target, depth: depth + 1 });
    };
    if (at.node.type === "Identifier" || at.node.type === "MemberExpression") {
      const target = index.functionAt(at);
      if (target) enter(target, 0);
    }
    while (pending.length > 0) {
      if (visits <= 0 || visited.size >= MAX_VISITS_PER_MEMBER) {
        limitations.add("Some exposed members reach more code than is followed; their channels may be incomplete.");
        break;
      }
      const { node, depth } = pending.pop() as { node: Node; depth: number };
      if (visited.has(node)) continue;
      visits -= 1;
      visited.add(node);
      for (const hit of bySite.get(node) ?? []) if (hit.verb.startsWith("ipcRenderer.")) found.add(hit);
      const site = index.siteOf.get(node);
      if (site && site.node.type === "CallExpression" && site.node.callee.type !== "Super") {
        const target = index.functionAt({ module: site.module, scope: site.scope, node: site.node.callee });
        if (target) enter(target, depth);
      }
      for (const child of childrenOf(node)) pending.push({ node: child, depth });
    }
    return [...found];
  };

  const forwarding = (at: Located): { verb: string; wrapper: Wrapper | null; target: FunctionNode | null } | null => {
    const direct = program.electronMember(at.module, at.scope, at.node.type === "CallExpression" && at.node.callee.type === "MemberExpression" && propertyName(at.node.callee) === "bind" ? at.node.callee.object : at.node);
    const method = direct?.match(/^ipcRenderer\.(\w+)$/)?.[1];
    if (method && Object.hasOwn(RENDERER_VERBS, method)) return { verb: direct as string, wrapper: { argument: 0, verb: direct as string, prefix: [], suffix: [], via: [], inferred: false }, target: null };
    const target = index.functionAt(at);
    const wrapper = target && wrappers.get(target)?.find((item) => item.verb.startsWith("ipcRenderer."));
    return wrapper ? { verb: wrapper.verb, wrapper, target } : null;
  };

  const arityOf = (at: Located): number | null => {
    const target = index.functionAt(at);
    if (target) return target.params.length;
    // A factory: `on: listen("changed")` exposes whatever `listen` returns.
    if (at.node.type !== "CallExpression" || at.node.callee.type === "Super") return null;
    const factory = index.functionAt({ ...at, node: at.node.callee });
    if (!factory) return null;
    const returned =
      factory.body.type === "BlockStatement" ? factory.body.body.find((statement) => statement.type === "ReturnStatement")?.argument : factory.body;
    const inner = returned && unwrap(returned as Node);
    return inner && isFunctionNode(inner) ? inner.params.length : null;
  };

  /** Every path under which something is listed, so a later property can replace it. */
  const listed = new Map<Exposure, Set<string>>();
  const replace = (exposure: Exposure, path: string): void => {
    if (!listed.get(exposure)?.has(path)) return;
    const under = (other: string): boolean => other === path || other.startsWith(`${path}.`);
    exposure.members = exposure.members.filter((member) => !under(member.path));
    for (const key of exposure.passthrough.keys()) if (under(key)) exposure.passthrough.delete(key);
  };

  const describe = (exposure: Exposure, at: Located, path: string[], depth: number): void => {
    const isName = at.node.type === "Identifier" || at.node.type === "MemberExpression";
    const followed = isName ? follow(program, at) : at;
    const dotted = path.join(".");
    if (followed.node.type === "ObjectExpression" && depth < MAX_MEMBER_DEPTH) {
      for (const property of followed.node.properties) {
        if (property.type === "SpreadElement") {
          const spread = follow(program, { ...followed, node: property.argument });
          if (spread.node.type === "ObjectExpression" && depth < MAX_MEMBER_DEPTH) describe(exposure, spread, path, depth + 1);
          else limitations.add(`A spread into the exposed global ${exposure.global} could not be followed.`);
          continue;
        }
        const key = !property.computed && property.key.type === "Identifier" ? property.key.name : textOf(program, { ...followed, node: property.key as Node }).join("");
        const child = [...path, excerpt(key || "(computed)")];
        replace(exposure, child.join("."));
        describe(exposure, { ...followed, node: property.value as Node }, child, depth + 1);
      }
      return;
    }
    if (!output.take("members")) return;
    let paths = listed.get(exposure);
    if (!paths) listed.set(exposure, (paths = new Set()));
    for (let length = 1; length <= path.length; length += 1) paths.add(path.slice(0, length).join("."));
    const full = dotted ? `${exposure.global}.${dotted}` : exposure.global;
    const forwarded = forwarding(at);
    const channels = new Map<string, { channel: string; verb: string }>();
    const hitsReached: Hit[] = [];
    const through: FunctionNode[] = [];
    for (const hit of reached(at)) {
      const text = hit.text();
      if (hit.forwarder) {
        through.push(hit.forwarder);
        // `file:${id}` still says something about the channel; a bare pass-through does not.
        if (text.every((part) => part === null)) continue;
      }
      hitsReached.push(hit);
      const key = `${hit.verb} ${nameKey(marked(text))}`;
      if (!channels.has(key) && output.take()) channels.set(key, { channel: shown(text), verb: hit.verb });
    }
    if (forwarded?.target) through.push(forwarded.target);
    if (forwarded?.wrapper) exposure.passthrough.set(dotted, forwarded.wrapper);
    const arity = arityOf(at);
    const callable = arity !== null || isFunctionNode(at.node) || forwarded !== null || index.functionAt(at) !== null || at.node.type === "CallExpression";
    const member: Member = { path: dotted, kind: callable ? "function" : "value", arity, channels: [...channels.values()], ...(forwarded ? { passthrough: forwarded.verb } : {}), calls: 0 };
    exposure.members.push(member);
    reaches.set(member, { hits: hitsReached, full, forwarders: through });
  };

  for (const site of index.sites) {
    const { module, scope, node } = site;
    if (node.type !== "CallExpression" || node.callee.type === "Super") continue;
    const member = program.electronMember(module, scope, node.callee);
    const first = member === "contextBridge.exposeInMainWorld" ? 0 : member === "contextBridge.exposeInIsolatedWorld" ? 1 : null;
    if (first === null) continue;
    const [name, api] = [node.arguments[first], node.arguments[first + 1]];
    if (!name || !api || name.type === "SpreadElement" || api.type === "SpreadElement") continue;
    const parts = textOf(program, { module, scope, node: name });
    const exposure: Exposure = { global: shown(parts), members: [], passthrough: new Map(), evidence: module.at(node.start, member as string) };
    const at = { module, scope, node: api as Node };
    if (api.type === "Identifier" && program.resolve(module, scope, api.name)?.binding.mutated) limitations.add(`Members are assigned to the exposed global ${exposure.global} after it is written; those are not listed.`);
    const whole = follow(program, at);
    if (!output.take()) break;
    if (whole.node.type === "ObjectExpression") describe(exposure, whole, [], 0);
    else {
      describe(exposure, at, [], 0);
      if (index.functionAt(at) === null) limitations.add(`The members of the exposed global ${exposure.global} are built at run time and are not listed.`);
    }
    result.push(exposure);
  }
  for (const member of result.flatMap((exposure) => exposure.members)) {
    const found = reaches.get(member);
    for (const target of found?.forwarders ?? []) forwarders.add(target);
    for (const hit of found?.hits ?? []) if (!exposedAs.has(hit)) exposedAs.set(hit, found?.full as string);
  }
  return { exposures: result, exposedAs, forwarders };
}

const GLOBAL_OBJECTS = /^(?:window|globalThis|self)$/;

/** ["api", "files", "open"] for every spelling of a renderer reaching an exposed global. */
function globalPath(scope: Scope, node: Node, globals: ReadonlySet<string>, hops = 0): string[] | null {
  if (hops > 16) return null;
  const expression = unwrap(node);
  if (expression.type === "Identifier") {
    const binding = scope.lookup(expression.name);
    if (!binding) return globals.has(expression.name) ? [expression.name] : null;
    if (!binding.value || binding.value === expression) return null;
    const base = globalPath(binding.valueScope, binding.value, globals, hops + 1);
    return base && [...base, ...binding.path];
  }
  if (expression.type === "LogicalExpression") return globalPath(scope, expression.left, globals, hops + 1);
  if (expression.type !== "MemberExpression" || expression.object.type === "Super") return null;
  const key = propertyName(expression);
  if (key === null) return null;
  const { object } = expression;
  if (object.type === "Identifier" && GLOBAL_OBJECTS.test(object.name) && !scope.lookup(object.name)) return globals.has(key) ? [key] : null;
  const base = globalPath(scope, object, globals, hops + 1);
  return base && [...base, key];
}

interface Observation {
  /** Stands for the unshortened name: two channels that look alike once redacted stay apart. */
  name: string;
  /** Made only for a channel not seen before. */
  channel: () => string;
  dynamic: boolean;
  direction: Direction;
  role: Role;
  verb: string;
  side: ProcessKind;
  evidence: Evidence;
  inferred: boolean;
  via: string[];
  exposedAs?: string;
}

function observe(channelParts: (string | null)[], verb: string, side: ProcessKind, evidence: Evidence, inferred: boolean, via: string[], exposedAs?: string): Observation {
  return {
    name: nameKey(marked(channelParts)),
    channel: () => shown(channelParts),
    dynamic: channelParts.includes(null),
    ...meaning(verb),
    verb,
    side,
    evidence,
    inferred,
    via,
    ...(exposedAs === undefined ? {} : { exposedAs }),
  };
}

/** Renderer files are read one at a time, and only those that name an exposed global. */
async function rendererCalls(source: AppSource, bundle: Bundle, exposed: readonly Exposure[], limitations: Set<string>, add: (observation: Observation) => void): Promise<void> {
  const byGlobal = new Map<string, Exposure[]>();
  for (const exposure of exposed) {
    const list = byGlobal.get(exposure.global);
    if (list) list.push(exposure);
    else byGlobal.set(exposure.global, [exposure]);
  }
  const globals = new Set(byGlobal.keys());
  if (globals.size === 0) return;
  const members = new Map<string, Member[]>();
  for (const exposure of exposed) {
    for (const member of exposure.members) {
      const key = JSON.stringify([exposure.global, member.path]);
      const list = members.get(key);
      if (list) list.push(member);
      else members.set(key, [member]);
    }
  }
  for (const file of bundle.renderer) {
    let module: Module;
    try {
      const text = await source.readText(file);
      if (![...globals].some((name) => text.includes(name))) continue;
      module = parseModule(file, text);
    } catch (error) {
      limitations.add(`Not analysed, could not parse ${file}: ${errorMessage(error)}`);
      continue;
    }
    walk(module.ast, module.scopes, (node, scope) => {
      if (node.type !== "CallExpression" || node.callee.type === "Super") return;
      const reached = globalPath(scope, node.callee, globals);
      if (!reached) return;
      const [global, ...rest] = reached as [string, ...string[]];
      const path = rest.join(".");
      for (const member of members.get(JSON.stringify([global, path])) ?? []) member.calls += 1;
      const wrapper = byGlobal.get(global)?.map((exposure) => exposure.passthrough.get(path)).find(Boolean);
      const given = wrapper && node.arguments[wrapper.argument];
      if (!wrapper || !given || given.type === "SpreadElement") return;
      const program = bundle.program;
      const parts = [...wrapper.prefix, ...textOf(program, { module, scope, node: given }), ...wrapper.suffix];
      add(observe(parts, wrapper.verb, "renderer", module.at(node.start, wrapper.verb), true, wrapper.via, path ? `${global}.${path}` : global));
    });
  }
}

interface Channel {
  channel: string;
  dynamic: boolean;
  direction: Direction;
  kind: "request-response" | "one-way";
  registrations: Evidence[];
  uses: { evidence: Evidence; side: ProcessKind; exposedAs?: string; confidence?: "inferred" }[];
  removals: Evidence[];
  via: string[];
}

/** Takes observations one at a time, so only what will be listed is kept. */
function grouping(output: Output): { add: (item: Observation) => void; channels: () => Channel[] } {
  const channels = new Map<string, Channel>();
  const seen = new Set<string>();
  const add = (item: Observation): void => {
    const key = JSON.stringify([item.name, item.direction]);
    let channel = channels.get(key);
    if (!channel) {
      if (!output.take("channels")) return;
      channel = { channel: item.channel(), dynamic: item.dynamic, direction: item.direction, kind: "one-way", registrations: [], uses: [], removals: [], via: [] };
      channels.set(key, channel);
    }
    if (REQUEST_RESPONSE.test(item.verb)) channel.kind = "request-response";
    for (const name of item.via) if (channel.via.length < MAX_VIA && !channel.via.includes(name)) channel.via.push(name);
    const identity = JSON.stringify([key, item.verb, item.evidence.file, item.evidence.offset]);
    if (seen.has(identity) || !output.take()) return;
    seen.add(identity);
    const evidence = { ...item.evidence, note: `${item.verb}${item.inferred ? " (inferred receiver or wrapper)" : ""}${item.role !== "use" && item.exposedAs ? `, exposed as ${item.exposedAs}` : ""}` };
    if (item.role === "registration") channel.registrations.push(evidence);
    else if (item.role === "removal") channel.removals.push(evidence);
    else channel.uses.push({ evidence, side: item.side, ...(item.exposedAs ? { exposedAs: item.exposedAs } : {}), ...(item.inferred ? { confidence: "inferred" as const } : {}) });
  };
  return { add, channels: () => [...channels.values()].sort((a, b) => a.channel.localeCompare(b.channel) || a.direction.localeCompare(b.direction)) };
}

/** `invoke` is only answered by `handle`, and `send` only heard by `on`: a name on both sides is not enough. */
function mismatches(channel: Channel, computed: Set<string>): { channel: string; direction: Direction; problem: string; confidence: "inferred"; explanation: string; evidence: Evidence }[] {
  if (channel.direction !== "renderer-to-main") return [];
  const verb = (evidence: Evidence): string => evidence.note?.split(/[ ,]/)[0] ?? "";
  const handled = channel.registrations.some((evidence) => /^ipcMain\.handle/.test(verb(evidence)));
  const heard = channel.registrations.some((evidence) => !/^ipcMain\.handle/.test(verb(evidence)));
  const invoked = channel.uses.find((use) => verb(use.evidence) === "ipcRenderer.invoke");
  const sent = channel.uses.find((use) => /^ipcRenderer\.(?:send|sendSync|postMessage)$/.test(verb(use.evidence)));
  const doubt = computed.has(`${channel.direction}:registration`) ? ", but some registrations have channels computed at run time" : "";
  const report = (problem: string, evidence: Evidence) => ({ channel: channel.channel, direction: channel.direction, problem, confidence: "inferred" as const, explanation: `Both ends name the channel, but this kind of call never reaches this kind of registration${doubt}.`, evidence });
  return [
    ...(invoked && !handled ? [report("invoked but never handled with ipcMain.handle", invoked.evidence)] : []),
    ...(sent && !heard ? [report("sent but never listened for with ipcMain.on", sent.evidence)] : []),
  ];
}

function orphansOf(channels: readonly Channel[], passthrough: boolean): { channel: string; direction: Direction; problem: string; confidence: "inferred"; explanation: string; evidence: Evidence }[] {
  const dynamic = new Set(channels.filter((channel) => channel.dynamic).flatMap((channel) => [`${channel.direction}:${channel.registrations.length > 0 ? "registration" : ""}`, `${channel.direction}:${channel.uses.length > 0 ? "use" : ""}`]));
  return channels.flatMap((channel) => {
    if (channel.dynamic || channel.direction === "renderer-to-host") return [];
    const used = channel.uses.length > 0;
    if (used && channel.registrations.length > 0) return mismatches(channel, dynamic);
    if (used === channel.registrations.length > 0) return [];
    const evidence = used ? (channel.uses[0] as Channel["uses"][number]).evidence : channel.registrations[0];
    if (!evidence) return [];
    const other = used ? "registration" : "use";
    const doubts = [
      ...(dynamic.has(`${channel.direction}:${other}`) ? [`some ${other}s have channels computed at run time`] : []),
      ...(passthrough && !used && channel.direction === "renderer-to-main" ? ["an exposed member lets the renderer choose the channel"] : []),
    ];
    const explanation = `No matching ${other} was found in the analysed JavaScript${doubts.length > 0 ? `, but ${doubts.join(" and ")}` : ""}.`;
    return [{ channel: channel.channel, direction: channel.direction, problem: used ? "used but never registered" : "registered but never used", confidence: "inferred" as const, explanation, evidence }];
  });
}

export async function analyseIpc(source: AppSource): Promise<{ data: ReturnType<typeof assemble>; limitations: string[] }> {
  const bundle = await loadBundle(source);
  const limitations = new Set(bundle.limitations);
  const output = new Output();
  const index = indexProgram(bundle.program);
  const { hits, wrappers, truncated } = trace(index, ipcSink(index, listeners(index)));
  if (truncated) limitations.add("Wrapper inference stopped at its size limit; some channels may be missing.");
  const { exposures: exposed, exposedAs, forwarders } = exposures(index, hits, wrappers, output, limitations);
  const side = (hit: Hit): ProcessKind => bundle.kinds.get(hit.site.module.file) ?? "main";
  const grouped = grouping(output);
  for (const hit of hits) {
    const text = hit.text();
    // A forwarder that is exposed to the renderer is reported as a passthrough member, not as an unknown channel.
    if (hit.forwarder && forwarders.has(hit.forwarder) && text.every((part) => part === null)) continue;
    grouped.add(observe(text, hit.verb, side(hit), hit.site.module.at(hit.site.node.start), hit.inferred, hit.via, exposedAs.get(hit)));
  }
  await rendererCalls(source, bundle, exposed, limitations, grouped.add);
  const data = assemble(bundle, grouped.channels(), exposed);
  for (const message of output.limitations()) limitations.add(message);
  const unknown = data.channels.filter((channel) => channel.dynamic).length;
  if (unknown > 0) limitations.add(`${unknown} channel entries have names that are wholly or partly computed at run time.`);
  if (data.channels.length > 0) limitations.add("Wrappers are followed through functions and imports, not through class methods or callbacks held in collections.");
  return { data, limitations: [...limitations] };
}

function assemble(bundle: Bundle, channels: Channel[], exposed: readonly Exposure[]) {
  const files = (kind: ProcessKind): string[] => [...bundle.kinds].filter(([, value]) => value === kind).map(([file]) => file).sort();
  return {
    files: { entry: bundle.entry, main: files("main").length, preload: files("preload"), utility: files("utility"), renderer: bundle.renderer.length },
    channels,
    exposed: exposed.map(({ global, evidence, members }) => ({ global, evidence, members })),
    orphans: orphansOf(channels, exposed.some((exposure) => exposure.passthrough.size > 0)),
  };
}

export const electronIpc = defineOperation({
  name: "electron.ipc",
  title: "Map an Electron app's IPC",
  description:
    "Maps every IPC channel of an Electron application: where the main process handles it, which preload call sends it, what contextBridge exposes to the page, how often renderer code calls each exposed member, and channels with only one end. Follows wrapper functions across minified chunks. Reads code, never runs it.",
  input: { target: z.string().min(1).describe("Path to an installed Electron application, its .asar archive, or a directory of its files") },
  positional: ["target"],
  run: async (input, { policy }) => withSource(policy, input.target, analyseIpc),
});
