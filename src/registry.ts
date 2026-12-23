import { asarExtract, asarList } from "./asar/operations.ts";
import type { Operation } from "./core/operation.ts";
import { electronRuntime } from "./electron/operations.ts";
import { ledgerDiff, ledgerParity, ledgerRender, ledgerValidate } from "./ledger/operations.ts";
import { nativeBackends, nativeQuery } from "./native/operations.ts";
import { peInspect, peScan } from "./pe/operations.ts";

/** Every operation, exposed identically by the CLI and the MCP server. */
export const operations: readonly Operation[] = [
  asarExtract,
  asarList,
  nativeBackends,
  nativeQuery,
  ledgerDiff,
  ledgerParity,
  ledgerRender,
  ledgerValidate,
  electronRuntime,
  peInspect,
  peScan,
];
