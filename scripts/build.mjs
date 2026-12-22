// Builds from a clean dist/. tsc writes cli.js without the execute bit, which breaks the
// global `chowdeck` command that `npm install -g .` links to it, so set it here.
import { execFileSync } from "node:child_process";
import { chmodSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

rmSync("dist", { recursive: true, force: true });
// Found through TypeScript's package.json, because TypeScript 7 no longer lets `bin/tsc` be resolved directly.
const require = createRequire(import.meta.url);
const manifest = require.resolve("typescript/package.json");
const tsc = join(dirname(manifest), require(manifest).bin.tsc);
execFileSync(process.execPath, [tsc], { stdio: "inherit" });
chmodSync("dist/cli.js", 0o755);
