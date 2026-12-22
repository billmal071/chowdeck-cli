import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const script = (name: string) => fileURLToPath(new URL(`../scripts/${name}`, import.meta.url));

test("the package check allows only the CLI, the skill and the standard files", async () => {
  const { problems } = (await import(new URL("../scripts/package-files.mjs", import.meta.url).href)) as {
    problems: (files: string[]) => { missing: string[]; extra: string[] };
  };
  const good = ["LICENSE", "README.md", "package.json", "skills/chowdeck/SKILL.md", "dist/cli.js", "dist/oauth.js"];
  assert.deepEqual(problems(good), { missing: [], extra: [] });
  const bad = ["skills/.env", "skills/chowdeck/reply.txt", "dist/cli.test.js", "dist/testing/fakeChowdeck.js", "quote.json", "dist/notes.txt", ".npmrc"];
  assert.deepEqual(problems([...good, ...bad]).extra, bad);
  assert.deepEqual(problems(["LICENSE"]).missing, ["dist/cli.js", "skills/chowdeck/SKILL.md", "README.md", "package.json"]);
});

test("shape.mjs prints structure, not the address's state, and reads PowerShell's UTF-16 files", () => {
  const dir = mkdtempSync(join(tmpdir(), "chowdeck-shape-"));
  const reply = JSON.stringify({ status: "success", data: [{ id: 11, city: "Lekki", state: "Lagos", currency: "NGN", delivery_fee: 55000 }] });
  writeFileSync(join(dir, "utf8.json"), reply);
  writeFileSync(join(dir, "utf16.json"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(reply, "utf16le")]));
  for (const file of ["utf8.json", "utf16.json"]) {
    const out = execFileSync(process.execPath, [script("shape.mjs"), join(dir, file)], { encoding: "utf8" });
    assert.match(out, /state: string\n/);
    assert.doesNotMatch(out, /Lagos|Lekki/);
    assert.match(out, /currency: string {2}e\.g\. NGN/);
    assert.match(out, /delivery_fee: number {2}e\.g\. 55000/);
  }
});
