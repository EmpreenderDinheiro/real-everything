import { asarExtract, asarList } from "./asar/operations.ts";
import type { Operation } from "./core/operation.ts";
import { nativeBackends, nativeQuery } from "./native/operations.ts";
import { ledgerDiff, ledgerParity, ledgerRender, ledgerValidate } from "./ledger/operations.ts";

/** Every operation, exposed identically by the CLI and the MCP server. */
export const operations: readonly Operation[] = [
  asarList,
  asarExtract,
  ledgerValidate,
  ledgerRender,
  ledgerParity,
  ledgerDiff,
  nativeBackends,
  nativeQuery,
];
