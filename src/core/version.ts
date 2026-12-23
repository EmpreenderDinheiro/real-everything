import { readFileSync } from "node:fs";

/** Two levels up from both src/core and dist/core. */
export const VERSION = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;
