// Fails unless the npm package holds exactly the CLI and the skill: no tests, sources, docs,
// saved replies or anything else. CI runs it on every change and the release workflow runs it
// before publishing.
import { execFileSync } from "node:child_process";
import { problems } from "./package-files.mjs";

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const out = execFileSync(npm, ["pack", "--dry-run", "--json", "--ignore-scripts"], { encoding: "utf8", shell: process.platform === "win32" });
const files = JSON.parse(out)[0].files.map((f) => f.path);
const { missing, extra } = problems(files);
if (missing.length || extra.length) {
  console.error("package contents are wrong:", { missing, extra });
  process.exit(1);
}
console.log(files.join("\n"));
