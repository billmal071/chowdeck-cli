// Builds, then runs every dist/**/*.test.js. The files are listed here because `node --test`
// only understands glob patterns from Node 21 on, and this project supports Node 20.
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

execFileSync(process.execPath, ["scripts/build.mjs"], { stdio: "inherit" });
const tests = readdirSync("dist", { recursive: true })
  .filter((f) => String(f).endsWith(".test.js"))
  .map((f) => join("dist", String(f)))
  .sort();
if (!tests.length) {
  console.error("no test files found in dist/");
  process.exit(1);
}
process.exit(spawnSync(process.execPath, ["--test", ...tests], { stdio: "inherit" }).status ?? 1);
