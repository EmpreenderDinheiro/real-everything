/**
 * The fuse wire: a sentinel, a schema version byte, a count byte, then one byte per fuse.
 * Format and names are those of the public @electron/fuses v1 schema:
 * https://www.electronjs.org/docs/latest/tutorial/fuses
 */
export const SENTINEL = "dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX";

/** Position in the wire is the fuse's identity. */
export const FUSE_NAMES_V1: readonly string[] = [
  "RunAsNode",
  "EnableCookieEncryption",
  "EnableNodeOptionsEnvironmentVariable",
  "EnableNodeCliInspectArguments",
  "EnableEmbeddedAsarIntegrityValidation",
  "OnlyLoadAppFromAsar",
  "LoadBrowserProcessSpecificV8Snapshot",
  "GrantFileProtocolExtraPrivileges",
  "WasmTrapHandlers",
];

export type FuseState = "on" | "off" | "removed" | "inherit";

export interface Fuse {
  index: number;
  /** Null when the schema does not name this position. */
  name: string | null;
  state: FuseState;
}

export interface FuseWire {
  /** Offset of the sentinel in the file. */
  offset: number;
  version: number;
  fuses: Fuse[];
}

const STATES: Record<number, FuseState> = { 0x30: "off", 0x31: "on", 0x72: "removed", 0x90: "inherit" };

/** Sentinel, version, count and the longest wire a count byte can declare. */
export const MAX_WIRE_BYTES = SENTINEL.length + 2 + 255;

/** Null when the bytes after a sentinel are not a wire, as when the string merely appears in data. */
export function parseWire(bytes: Buffer, at: number, fileOffset: number): FuseWire | null {
  const header = at + SENTINEL.length;
  const version = bytes[header];
  const count = bytes[header + 1];
  if (version === undefined || count === undefined || version === 0 || count === 0 || header + 2 + count > bytes.length) return null;
  const fuses: Fuse[] = [];
  for (let index = 0; index < count; index += 1) {
    const state = STATES[bytes[header + 2 + index] as number];
    if (state === undefined) return null;
    fuses.push({ index, name: version === 1 ? (FUSE_NAMES_V1[index] ?? null) : null, state });
  }
  return { offset: fileOffset, version, fuses };
}

/** What a setting means for someone assessing the application; only settings worth a second look. */
const CONCERNS: Record<string, { state: FuseState; meaning: string }> = {
  RunAsNode: { state: "on", meaning: "ELECTRON_RUN_AS_NODE turns the executable into a plain Node.js, so other local programs can run code under this application's name." },
  EnableCookieEncryption: { state: "off", meaning: "Cookies are stored on disk without operating-system encryption." },
  EnableNodeOptionsEnvironmentVariable: { state: "on", meaning: "The NODE_OPTIONS environment variable can change how the application's Node.js starts." },
  EnableNodeCliInspectArguments: { state: "on", meaning: "Command-line switches such as --inspect can attach a debugger to the main process." },
  EnableEmbeddedAsarIntegrityValidation: { state: "off", meaning: "app.asar is not checked against a hash embedded in the executable, so a changed archive still loads." },
  OnlyLoadAppFromAsar: { state: "off", meaning: "Code can be loaded from places other than app.asar, which sidesteps archive integrity checking." },
  GrantFileProtocolExtraPrivileges: { state: "on", meaning: "Pages loaded from file:// get more privileges than a web page would." },
};

export interface SecurityNote {
  fuse: string;
  state: FuseState;
  meaning: string;
}

export function securityNotes(wires: readonly FuseWire[]): SecurityNote[] {
  const notes = new Map<string, SecurityNote>();
  for (const wire of wires) {
    for (const { name, state } of wire.fuses) {
      if (name && CONCERNS[name]?.state === state) notes.set(name, { fuse: name, state, meaning: CONCERNS[name].meaning });
    }
  }
  return [...notes.values()];
}
