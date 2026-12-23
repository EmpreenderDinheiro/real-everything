import { asarExtract, asarList } from "./asar/operations.ts";
import { electronIpc } from "./electron/ipc.ts";
import { electronSurface } from "./electron/surface.ts";
import type { Operation } from "./core/operation.ts";

/** Every operation, exposed identically by the CLI and the MCP server. */
export const operations: readonly Operation[] = [asarList, asarExtract, electronIpc, electronSurface];
