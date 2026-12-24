// Builds, then runs every dist/**/*.test.js with coverage. The run fails if a test fails or
// coverage drops below the floors here. Raise a floor when coverage rises; never lower one to
// get a change through.
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const FLOORS = { lines: 96, functions: 92, branches: 80 };

execFileSync(process.execPath, ["scripts/build.mjs"], { stdio: "inherit" });
const tests = readdirSync("dist", { recursive: true })
  .filter((f) => String(f).endsWith(".test.js"))
  .map((f) => join("dist", String(f)))
  .sort();
if (!tests.length) {
  console.error("no test files found in dist/");
  process.exit(1);
}
const args = [
  "--test",
  "--test-timeout=120000", // a test that hangs (a lock never released, say) fails; it does not stall the run
  "--experimental-test-coverage",
  "--test-coverage-exclude=dist/**/*.test.js",
  "--test-coverage-exclude=dist/testing/**",
  ...Object.entries(FLOORS).map(([what, floor]) => `--test-coverage-${what}=${floor}`),
  ...tests,
];
process.exit(spawnSync(process.execPath, args, { stdio: "inherit" }).status ?? 1);
