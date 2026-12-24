import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withLock } from "./lock.js";

const lockFile = () => join(mkdtempSync(join(tmpdir(), "chowdeck-lock-")), "x.lock");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DEAD_PID = 999999999;
/** Makes a file look as if it was last written this many seconds ago. */
const age = (file: string, seconds: number) => utimesSync(file, new Date(Date.now() - seconds * 1000), new Date(Date.now() - seconds * 1000));

test("the lock holds this process's number while the work runs, and is gone afterwards", async () => {
  const file = lockFile();
  const result = await withLock(file, "busy", async () => {
    assert.equal(Number(readFileSync(file, "utf8").split(" ")[0]), process.pid);
    return 42;
  });
  assert.equal(result, 42);
  assert.equal(existsSync(file), false);
});

test("only one piece of work holds the lock at a time, and each one runs", async () => {
  const file = lockFile();
  let inside = 0;
  let most = 0;
  const done: number[] = [];
  await Promise.all(
    [1, 2, 3, 4, 5].map((n) =>
      withLock(file, "busy", async () => {
        most = Math.max(most, ++inside);
        await sleep(30);
        inside--;
        done.push(n);
      }),
    ),
  );
  assert.equal(most, 1);
  assert.deepEqual(done.sort(), [1, 2, 3, 4, 5]);
});

test("the lock is released when the work fails, and the failure is passed on", async () => {
  const file = lockFile();
  await assert.rejects(withLock(file, "busy", async () => Promise.reject(new Error("boom"))), /boom/);
  assert.equal(existsSync(file), false);
  assert.equal(await withLock(file, "busy", async () => "next"), "next");
});

test("a lock left by a process that has gone is taken over", async () => {
  const file = lockFile();
  writeFileSync(file, `${DEAD_PID} left-behind`);
  assert.equal(await withLock(file, "busy", async () => "took over"), "took over");
  assert.equal(existsSync(file), false);
});

test("a lock file with no owner written is abandoned only once it is old", async () => {
  const file = lockFile();
  writeFileSync(file, ""); // its owner may be about to write its number
  let ran = false;
  const waiting = withLock(file, "busy", async () => {
    ran = true;
  });
  await sleep(400);
  assert.equal(ran, false, "a fresh empty lock is someone starting up");
  age(file, 10);
  await waiting;
  assert.equal(ran, true);
});

test("a recovery guard left behind long ago does not block taking over an abandoned lock", async () => {
  const file = lockFile();
  writeFileSync(file, `${DEAD_PID} left-behind`);
  writeFileSync(`${file}.recover`, "");
  age(`${file}.recover`, 60); // its owner died holding it
  assert.equal(await withLock(file, "busy", async () => "recovered"), "recovered");
  assert.equal(existsSync(`${file}.recover`), false);
});

test("while another process is recovering a lock, this one waits for it", async () => {
  const file = lockFile();
  writeFileSync(file, `${DEAD_PID} left-behind`);
  writeFileSync(`${file}.recover`, ""); // fresh: a recovery is under way
  let ran = false;
  const waiting = withLock(file, "busy", async () => {
    ran = true;
  });
  await sleep(400);
  assert.equal(ran, false, "the abandoned lock is not removed from under the recovery");
  assert.equal(existsSync(file), true);
  age(`${file}.recover`, 60);
  await waiting;
  assert.equal(ran, true);
});

test("work that outlives its lock does not remove the lock of whoever holds it now", async () => {
  const file = lockFile();
  await withLock(file, "busy", async () => {
    writeFileSync(file, `${process.pid} someone-else`); // taken over while this work was running
  });
  assert.equal(readFileSync(file, "utf8"), `${process.pid} someone-else`);
});

test("a lock whose folder is missing fails at once and does not wait", async () => {
  const started = Date.now();
  await assert.rejects(withLock(join(lockFile(), "missing", "x.lock"), "busy", async () => 1), /ENOENT|ENOTDIR/);
  assert.ok(Date.now() - started < 2000);
});

test("a lock whose owner exists but belongs to someone else is not taken over", { skip: process.platform === "win32" }, async () => {
  const file = lockFile();
  writeFileSync(file, "1 another-user"); // process 1 is always running; unless the tests run as root it is not ours to signal
  let ran = false;
  const waiting = withLock(file, "busy", async () => {
    ran = true;
  });
  await sleep(400);
  assert.equal(ran, false);
  assert.equal(readFileSync(file, "utf8"), "1 another-user");
  writeFileSync(file, `${DEAD_PID} gone`); // let the waiter finish
  await waiting;
  assert.equal(ran, true);
});

test("work that removes its own lock file ends without an error", async () => {
  const file = lockFile();
  assert.equal(await withLock(file, "busy", async () => (rmSync(file), "done")), "done");
  assert.equal(existsSync(file), false);
});
