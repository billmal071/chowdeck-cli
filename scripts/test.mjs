// Builds, then runs every dist/**/*.test.js with coverage. The run fails if a test fails or
// coverage drops below the floors here. Raise a floor when coverage rises; never lower one to
// get a change through.
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const FLOORS = { lines: 100, functions: 100, branches: 100 };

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
  // A test that hangs (a lock never released, say) fails; it does not stall the run. Node 22
  // applies the limit to a whole test file, and the CLI tests take about four minutes there.
  "--test-timeout=600000",
  "--experimental-test-coverage",
  "--test-coverage-exclude=dist/**/*.test.js",
  "--test-coverage-exclude=dist/testing/**",
  // Stand-ins for a browser, a scheduler and a notifier, which tests write to temp folders.
  "--test-coverage-exclude=**/chowdeck-browser-*/**",
  "--test-coverage-exclude=**/chowdeck-standin-*/**",
  ...Object.entries(FLOORS).map(([what, floor]) => `--test-coverage-${what}=${floor}`),
  ...tests,
];
process.exit(spawnSync(process.execPath, args, { stdio: "inherit" }).status ?? 1);
