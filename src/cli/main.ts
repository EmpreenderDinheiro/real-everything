#!/usr/bin/env node
import { errorMessage } from "../core/types.ts";
import { runCli } from "./cli.ts";

runCli(process.argv.slice(2), { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) }).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`rev: ${errorMessage(error)}\n`);
    process.exitCode = 2;
  },
);
