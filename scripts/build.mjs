// Builds from a clean dist/. tsc writes cli.js without the execute bit, which breaks the
// global `chowdeck` command that `npm install -g .` links to it, so set it here.
import { execFileSync } from "node:child_process";
import { chmodSync, rmSync } from "node:fs";
import { createRequire } from "node:module";

rmSync("dist", { recursive: true, force: true });
execFileSync(process.execPath, [createRequire(import.meta.url).resolve("typescript/bin/tsc")], { stdio: "inherit" });
chmodSync("dist/cli.js", 0o755);
