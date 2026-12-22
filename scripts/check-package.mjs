// Fails unless the npm package holds the CLI and the skill, and no tests, sources, docs or
// saved replies. CI runs it on every change and the release workflow runs it before publishing.
import { execFileSync } from "node:child_process";

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const out = execFileSync(npm, ["pack", "--dry-run", "--json", "--ignore-scripts"], { encoding: "utf8", shell: process.platform === "win32" });
const files = JSON.parse(out)[0].files.map((f) => f.path);
const need = ["dist/cli.js", "skills/chowdeck/SKILL.md", "LICENSE", "README.md", "package.json"];
const missing = need.filter((f) => !files.includes(f));
const extra = files.filter((f) => /\.test\.js$|^dist\/testing\/|^src\/|^docs\/|^scripts\//.test(f) || (/\.json$/.test(f) && f !== "package.json"));
if (missing.length || extra.length) {
  console.error("package contents are wrong:", { missing, extra });
  process.exit(1);
}
console.log(files.join("\n"));
