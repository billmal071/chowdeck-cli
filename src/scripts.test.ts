import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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

test("shape.mjs skips a file it can't read without quoting it, and still prints the others", () => {
  const dir = mkdtempSync(join(tmpdir(), "chowdeck-shape-"));
  writeFileSync(join(dir, "broken.json"), '{"street": "12 Secret Close", ');
  writeFileSync(join(dir, "empty.json"), "  \n");
  writeFileSync(join(dir, "good.json"), JSON.stringify({ status: "success", data: { ids: [1, 2], "2026-12-22": "x", note: null } }));
  const r = spawnSync(process.execPath, [script("shape.mjs"), join(dir, "broken.json"), join(dir, "empty.json"), join(dir, "missing.json"), join(dir, "good.json")], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /broken\.json: skipped, it is not valid JSON/);
  assert.match(r.stderr, /empty\.json: skipped, it is empty/);
  assert.match(r.stderr, /missing\.json: skipped, .*ENOENT/);
  assert.doesNotMatch(r.stderr + r.stdout, /Secret Close/);
  assert.match(r.stdout, /good\.json: object/);
  assert.match(r.stdout, /status: string {2}e\.g\. success/);
  assert.match(r.stdout, /ids: list\n\s+each: number/);
  assert.match(r.stdout, /note: null/);
  assert.match(r.stdout, /\(key not shown\): string/);
  assert.doesNotMatch(r.stdout, /2026-12-22/, "a key that is itself data is not printed");
});

test("shape.mjs marks a field that only some entries of a list have", () => {
  const dir = mkdtempSync(join(tmpdir(), "chowdeck-shape-"));
  writeFileSync(join(dir, "list.json"), JSON.stringify({ data: [{ id: 1, promo: "x" }, { id: 2 }] }));
  const out = execFileSync(process.execPath, [script("shape.mjs"), join(dir, "list.json")], { encoding: "utf8" });
  assert.match(out, /promo: string {2}\(not always there\)/);
  assert.doesNotMatch(out, /id: number {2}\(not always there\)/);
});
