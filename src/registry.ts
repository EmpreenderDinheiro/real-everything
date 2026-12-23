import { asarExtract, asarList } from "./asar/operations.ts";
import type { Operation } from "./core/operation.ts";
import { electronIpc } from "./electron/ipc.ts";
import { electronRuntime } from "./electron/operations.ts";
import { electronSurface } from "./electron/surface.ts";
import { ledgerDiff, ledgerParity, ledgerRender, ledgerValidate } from "./ledger/operations.ts";
import { nativeBackends, nativeQuery } from "./native/operations.ts";
import { peInspect, peScan } from "./pe/operations.ts";

/** Every operation, exposed identically by the CLI and the MCP server. */
export const operations: readonly Operation[] = [
  asarList,
  asarExtract,
  electronRuntime,
  electronIpc,
  electronSurface,
  peInspect,
  peScan,
  ledgerValidate,
  ledgerRender,
  ledgerParity,
  ledgerDiff,
  nativeBackends,
  nativeQuery,
];
