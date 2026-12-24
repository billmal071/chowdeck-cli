import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { systemKeychain, type Keychain, type Run } from "./keychain.js";
import { withLock } from "./lock.js";
import { Session } from "./session.js";

const TOKENS = { access_token: "secret-access", refresh_token: "secret-refresh" };
const dir = () => mkdtempSync(join(tmpdir(), "chowdeck-session-"));

function memoryKeychain(): Keychain & { value: string | null; locked: boolean } {
  return {
    label: "test keychain",
    value: null,
    locked: false,
    async get() {
      if (this.locked) throw new Error("locked");
      return this.value;
    },
    async set(v) {
      if (this.locked) throw new Error("locked");
      this.value = v;
    },
    async remove() {
      this.value = null;
    },
  };
}

test("with a keychain the file is encrypted and another process can read it back", async () => {
  const d = dir();
  const k = memoryKeychain();
  assert.equal(await new Session(d, k).save(TOKENS), null);
  const file = readFileSync(join(d, "tokens.json"), "utf8");
  assert.doesNotMatch(file, /secret-/);
  assert.equal(file.includes(k.value!), false, "the key is not in the file");
  assert.deepEqual(await new Session(d, k).load(), TOKENS);
  assert.match(await new Session(d, k).describe(), /encrypted, key in test keychain/);
});

test("a tampered file, a lost key or a locked keychain gives a clear error", async () => {
  const d = dir();
  const k = memoryKeychain();
  await new Session(d, k).save(TOKENS);
  k.locked = true;
  await assert.rejects(new Session(d, k).load(), /can't unlock the saved sign-in: locked/);
  k.locked = false;
  const file = join(d, "tokens.json");
  const good = readFileSync(file, "utf8");
  const x = JSON.parse(good) as { data: string };
  writeFileSync(file, JSON.stringify({ ...x, data: Buffer.from("tampered").toString("base64") }));
  await assert.rejects(new Session(d, k).load(), /can't unlock/);
  writeFileSync(file, good);
  k.value = null;
  await assert.rejects(new Session(d, k).load(), /not in the system keychain/);
});

test("a renewal keeps encrypting even if the keychain locks part-way", async () => {
  const d = dir();
  const k = memoryKeychain();
  await new Session(d, k).save(TOKENS);
  const s = new Session(d, k);
  await s.load();
  k.locked = true;
  assert.equal(await s.save({ ...TOKENS, access_token: "secret-new" }), null);
  assert.doesNotMatch(readFileSync(join(d, "tokens.json"), "utf8"), /secret-/);
});

test("without a keychain it falls back to a private file and says why; a later save upgrades it", async () => {
  const d = dir();
  assert.match((await new Session(d, null).save(TOKENS))!, /no system keychain|CHOWDECK_KEYCHAIN is off/);
  if (process.platform !== "win32") assert.equal(statSync(join(d, "tokens.json")).mode & 0o777, 0o600);
  const s = new Session(d, memoryKeychain());
  assert.deepEqual(await s.load(), TOKENS);
  await s.save(TOKENS);
  assert.doesNotMatch(readFileSync(join(d, "tokens.json"), "utf8"), /secret-/);
});

test("logout removes the file and its key", async () => {
  const d = dir();
  const k = memoryKeychain();
  const s = new Session(d, k);
  await s.save(TOKENS);
  await s.clear();
  assert.equal(k.value, null);
  assert.equal(await s.load(), null);
});

test("the lock runs one at a time and recovers from a crashed owner", async () => {
  const d = dir();
  let inside = 0;
  let most = 0;
  await Promise.all(
    Array.from({ length: 6 }, () =>
      new Session(d, null).locked(async () => {
        most = Math.max(most, ++inside);
        await new Promise((r) => setTimeout(r, 10));
        inside--;
      }),
    ),
  );
  assert.equal(most, 1);
  writeFileSync(join(d, "tokens.lock"), "999999999 crashed");
  assert.equal(await new Session(d, null).locked(async () => "ok"), "ok");
});

test("each system's tool gets the secret on stdin, never as an argument", async () => {
  const off = process.env.CHOWDECK_KEYCHAIN;
  delete process.env.CHOWDECK_KEYCHAIN;
  try {
    for (const [platform, tool] of [["darwin", /^security$/], ["linux", /^secret-tool$/], ["win32", /^[A-Za-z]:\\.*\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/]] as const) {
      const calls: { cmd: string; args: string[]; input?: string }[] = [];
      const exec: Run = async (cmd, args, input) => {
        calls.push({ cmd, args, input });
        return { code: 0, out: "sealed", err: "" };
      };
      await systemKeychain("acct", dir(), platform, exec)!.set("TOPSECRET");
      assert.match(calls[0]!.cmd, tool); // Windows: a full path, never a bare name
      assert.equal(calls[0]!.args.join(" ").includes("TOPSECRET"), false);
      assert.match(calls[0]!.input!, /TOPSECRET/);
    }
    const missing = (code: number): Run => async () => ({ code, out: "", err: "" });
    assert.equal(await systemKeychain("a", dir(), "darwin", missing(44))!.get(), null);
    assert.equal(await systemKeychain("a", dir(), "linux", missing(1))!.get(), null);
    assert.equal(await systemKeychain("a", dir(), "win32", missing(1))!.get(), null);
    await assert.rejects(systemKeychain("a", dir(), "darwin", missing(51))!.get(), /macOS Keychain failed/);
  } finally {
    if (off !== undefined) process.env.CHOWDECK_KEYCHAIN = off;
  }
});

test("a damaged sign-in file is reported without quoting what is in it", async () => {
  const d = dir();
  writeFileSync(join(d, "tokens.json"), '{"access_token":SECRETTOKEN-abcdef');
  await assert.rejects(new Session(d, null).load(), (e: Error) => /damaged/.test(e.message) && !/SECRET/.test(e.message));
});

test("a waiter that saw a crashed owner's lock cannot remove the lock of whoever took over", async () => {
  const file = join(dir(), "x.lock");
  writeFileSync(file, "999999999 crashed");
  let release!: () => void;
  const paused = new Promise<void>((r) => (release = r));
  let sawStale!: () => void;
  const judged = new Promise<void>((r) => (sawStale = r));
  let inside = 0;
  let most = 0;
  const work = async () => {
    most = Math.max(most, ++inside);
    await new Promise((r) => setTimeout(r, 300));
    inside--;
  };
  // A judges the lock abandoned, then stalls before acting on it.
  const a = withLock(file, "busy", work, {
    judgedAbandoned: async () => {
      sawStale();
      await paused;
    },
  });
  await judged;
  // B takes over the abandoned lock and is working when A wakes up.
  const b = withLock(file, "busy", async () => {
    release();
    await work();
  });
  await Promise.all([a, b]);
  assert.equal(most, 1);
});

test("a keychain that does not keep the key is not trusted: the sign-in is saved plainly and the reason is given", async () => {
  const d = dir();
  const forgetful: Keychain = { label: "forgetful keychain", get: async () => null, set: async () => {}, remove: async () => {} };
  const s = new Session(d, forgetful);
  assert.equal(await s.save(TOKENS), "forgetful keychain did not keep the key");
  assert.deepEqual(JSON.parse(readFileSync(join(d, "tokens.json"), "utf8")), TOKENS, "saved, so the sign-in is not lost");
  assert.equal(await s.describe(), "plain file readable only by your user account");
  assert.deepEqual(await new Session(d, forgetful).load(), TOKENS);
});

test("one key seals every save, and a file sealed with another key is refused, not guessed at", async () => {
  const d = dir();
  const k = memoryKeychain();
  const s = new Session(d, k);
  await s.save(TOKENS);
  const key = k.value;
  const first = readFileSync(join(d, "tokens.json"), "utf8");
  await s.save(TOKENS);
  assert.equal(k.value, key, "the key is made once");
  assert.notEqual(readFileSync(join(d, "tokens.json"), "utf8"), first, "the same tokens never seal to the same bytes");
  const other = memoryKeychain();
  await new Session(dir(), other).save(TOKENS);
  k.value = other.value;
  await assert.rejects(new Session(d, k).load(), (e: Error) => /can't unlock the saved sign-in/.test(e.message) && !/secret-/.test(e.message));
});

test("with nothing saved there is nothing to load, describe or clear", async () => {
  const d = dir();
  const k = memoryKeychain();
  k.value = "left-from-before";
  const s = new Session(d, k);
  assert.equal(await s.load(), null);
  assert.equal(await s.describe(), "plain file readable only by your user account");
  await s.clear();
  assert.equal(k.value, "left-from-before", "a key is removed only along with the file it sealed");
});

test("the key is read from the keychain once for each Session, and a keychain that fails on logout does not stop it", async () => {
  const d = dir();
  const k = memoryKeychain();
  await new Session(d, k).save(TOKENS);
  let reads = 0;
  const counting: Keychain = { ...k, get: async () => (reads++, k.value), remove: async () => Promise.reject(new Error("keychain is locked")) };
  const s = new Session(d, counting);
  assert.deepEqual(await s.load(), TOKENS);
  assert.deepEqual(await s.load(), TOKENS);
  assert.equal(reads, 1);
  await s.clear();
  assert.equal(await s.load(), null, "the file is gone even though its key could not be removed");
});

test("logout removes a sign-in file even when it can't be read", async () => {
  const d = dir();
  writeFileSync(join(d, "tokens.json"), "{not json");
  const s = new Session(d, memoryKeychain());
  await s.clear();
  assert.equal(await s.load(), null);
});

test("a sign-in file that can't be read at all is an error, not a missing sign-in", async () => {
  const d = dir();
  mkdirSync(join(d, "tokens.json")); // a folder where the file should be
  await assert.rejects(new Session(d, null).load(), /EISDIR/);
  await assert.rejects(new Session(d, null).describe(), /EISDIR/);
});

test("the reason a sign-in is saved plainly says whether the keychain was switched off or not found", async () => {
  const before = process.env.CHOWDECK_KEYCHAIN;
  try {
    process.env.CHOWDECK_KEYCHAIN = "off";
    assert.equal(await new Session(dir(), null).save(TOKENS), "CHOWDECK_KEYCHAIN is off");
    delete process.env.CHOWDECK_KEYCHAIN;
    assert.equal(await new Session(dir(), null).save(TOKENS), "no system keychain was found");
  } finally {
    if (before === undefined) delete process.env.CHOWDECK_KEYCHAIN;
    else process.env.CHOWDECK_KEYCHAIN = before;
  }
});
