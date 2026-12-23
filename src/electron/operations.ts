import path from "node:path";
import { z } from "zod";
import { defineOperation } from "../core/operation.ts";
import type { Evidence } from "../core/types.ts";
import { type FuseWire, securityNotes } from "./fuses.ts";
import { type BinaryFacts, findInstallation, readResources, scanBinary } from "./runtime.ts";

// The largest program is usually Electron's, but an installation can ship a bigger one beside it.
const MAX_FALLBACKS = 8;

export const electronRuntime = defineOperation({
  name: "electron.runtime",
  title: "Describe an Electron runtime",
  description:
    "For an installed Electron application or its executable: the fuse settings with their security meaning, Electron, Chrome and Node versions, application name and version, unpacked native modules and the update provider. Never runs it.",
  input: { target: z.string().min(1).describe("Installed application directory, .app bundle or Electron executable") },
  positional: ["target"],
  run: async (input, { policy }) => {
    const installation = await findInstallation(policy, input.target);
    const relative = (file: string): string => path.relative(installation.root, file).split(path.sep).join("/");
    const limitations = [
      "Fuses and versions are read from the files; the application was not run, and its signature was not checked, so a fuse may have been changed after signing.",
      ...installation.notes,
    ];
    let { executable } = installation;
    let scans: { binary: string; facts: BinaryFacts }[] = [];
    for (const binary of installation.binaries) scans.push({ binary, facts: await scanBinary(binary) });
    if (scans.every(({ facts }) => facts.wires.length === 0)) {
      for (const other of installation.others.slice(0, MAX_FALLBACKS)) {
        const facts = await scanBinary(other);
        if (facts.wires.length === 0) continue;
        limitations.push(`${relative(executable)} has no fuse wire, so ${relative(other)} was taken as the Electron executable.`);
        executable = other;
        scans = [{ binary: other, facts }];
        break;
      }
    }
    const wires: (FuseWire & { evidence: Evidence })[] = [];
    const found = { electron: new Set<string>(), chrome: new Set<string>(), node: new Set<string>() };
    let strayMarkers = 0;
    for (const { binary, facts } of scans) {
      wires.push(...facts.wires.map((wire) => ({ ...wire, evidence: { file: relative(binary), offset: wire.offset } })));
      strayMarkers += facts.strayMarkers;
      for (const key of ["electron", "chrome", "node"] as const) for (const version of facts[key]) found[key].add(version);
    }
    if (wires.length === 0) limitations.push("No fuse wire was found: this may not be an Electron executable.");
    if (strayMarkers > 0) limitations.push(`The fuse sentinel appears ${strayMarkers} more time(s) without a readable wire.`);
    if (new Set(wires.map((wire) => JSON.stringify([wire.version, wire.fuses]))).size > 1) {
      limitations.push("The fuse wires differ from each other; which one applies depends on the architecture or binary that runs.");
    }
    if (wires.some((wire) => wire.version !== 1)) limitations.push("A fuse wire uses an unknown schema version, so its fuses are not named.");
    else if (wires.some((wire) => wire.fuses.some((fuse) => fuse.name === null))) limitations.push("Some fuses are newer than the known schema and are listed by index only.");
    const versions = Object.fromEntries(
      Object.entries(found).map(([key, values]) => {
        const [first, ...rest] = values;
        if (first === undefined) limitations.push(`No ${key} version string was found.`);
        else if (rest.length > 0) limitations.push(`Several ${key} version strings were found; the most frequent is reported, others: ${rest.join(", ")}`);
        return [key, first ?? null];
      }),
    );
    const resources = await readResources(policy, installation.resources, limitations);
    return {
      data: {
        root: installation.root,
        executable: relative(executable),
        otherExecutables: [installation.executable, ...installation.others].filter((file) => file !== executable).map(relative),
        versions,
        fuseWires: wires,
        securityNotes: securityNotes(wires),
        ...resources,
      },
      limitations,
    };
  },
});
