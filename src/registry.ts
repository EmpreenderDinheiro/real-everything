import { snapshotOperations } from "./app/snapshot.ts";
import { asarExtract, asarList } from "./asar/operations.ts";
import type { Operation } from "./core/operation.ts";
import { designTokens } from "./design/tokens.ts";
import { electronIpc } from "./electron/ipc.ts";
import { electronRuntime } from "./electron/operations.ts";
import { electronSurface } from "./electron/surface.ts";
import { jsInventory } from "./js/inventory.ts";
import { ledgerDiff, ledgerParity, ledgerRender, ledgerValidate } from "./ledger/operations.ts";
import { nativeBackends, nativeQuery } from "./native/operations.ts";
import { peInspect, peScan } from "./pe/operations.ts";
import { sqliteSchema } from "./sqlite/schema.ts";
import { sqliteSources } from "./sqlite/sources.ts";

/** The analyses that describe a whole application, recorded together in a snapshot. */
const applicationAnalyses: readonly Operation[] = [electronRuntime, electronSurface, electronIpc, jsInventory, designTokens, sqliteSources];

/** Every operation, exposed identically by the CLI and the MCP server. */
export const operations: readonly Operation[] = [
  asarList,
  asarExtract,
  jsInventory,
  electronIpc,
  electronSurface,
  electronRuntime,
  peInspect,
  peScan,
  designTokens,
  sqliteSchema,
  sqliteSources,
  ...snapshotOperations(applicationAnalyses),
  ledgerValidate,
  ledgerRender,
  ledgerParity,
  ledgerDiff,
  nativeBackends,
  nativeQuery,
];
