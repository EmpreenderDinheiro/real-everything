#!/usr/bin/env node
import { errorMessage } from "../core/types.ts";
import { startMcp } from "./start.ts";

startMcp(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`rev-mcp: ${errorMessage(error)}\n`);
  process.exitCode = 2;
});
