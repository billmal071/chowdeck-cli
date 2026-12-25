import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { run, systemKeychain, windowsTool, type Run } from "./keychain.js";

const dir = () => mkdtempSync(join(tmpdir(), "chowdeck-keychain-"));
type Call = { cmd: string; args: string[]; input?: string };

/** A stand-in for the system's tool: records each call and answers as told. These tests never run a real one. */
function tool(answer: { code?: number; out?: string; err?: string } = {}) {
  const calls: Call[] = [];
  const exec: Run = async (cmd, args, input) => {
    calls.push({ cmd, args, input });
    return { code: 0, out: "", err: "", ...answer };
  };
  return { calls, exec };
}

/** Runs `fn` with CHOWDECK_KEYCHAIN unset (the tests set it to "off" so nothing real is touched). */
async function keychainOn<T>(fn: () => Promise<T> | T): Promise<T> {
  const before = process.env.CHOWDECK_KEYCHAIN;
  delete process.env.CHOWDECK_KEYCHAIN;
  try {
    return await fn();
  } finally {
    if (before !== undefined) process.env.CHOWDECK_KEYCHAIN = before;
  }
}

test("CHOWDECK_KEYCHAIN=off and systems without a keychain give none", async () => {
  const before = process.env.CHOWDECK_KEYCHAIN;
  process.env.CHOWDECK_KEYCHAIN = "off";
  try {
    for (const platform of ["darwin", "linux", "win32"]) assert.equal(systemKeychain("a", dir(), platform, tool().exec), null);
  } finally {
    if (before === undefined) delete process.env.CHOWDECK_KEYCHAIN;
    else process.env.CHOWDECK_KEYCHAIN = before;
  }
  await keychainOn(() => {
    assert.equal(systemKeychain("a", dir(), "freebsd", tool().exec), null);
    assert.equal(systemKeychain("a", dir(), "darwin", tool().exec)!.label, "macOS Keychain");
    assert.equal(systemKeychain("a", dir(), "linux", tool().exec)!.label, "Secret Service keyring");
    assert.equal(systemKeychain("a", dir(), "win32", tool().exec)!.label, "Windows data protection (DPAPI)");
  });
});

test("macOS: the key is read, and removing one that is not there is not an error", () =>
  keychainOn(async () => {
    const found = tool({ out: "the-key\n" });
    assert.equal(await systemKeychain("acct", dir(), "darwin", found.exec)!.get(), "the-key");
    assert.deepEqual(found.calls[0], { cmd: "security", args: ["find-generic-password", "-s", "chowdeck-cli", "-a", "acct", "-w"], input: undefined });

    const removed = tool();
    await systemKeychain("acct", dir(), "darwin", removed.exec)!.remove();
    assert.deepEqual(removed.calls[0]!.args, ["delete-generic-password", "-s", "chowdeck-cli", "-a", "acct"]);
    await systemKeychain("acct", dir(), "darwin", tool({ code: 44 }).exec)!.remove(); // not found
    await assert.rejects(systemKeychain("acct", dir(), "darwin", tool({ code: 51, err: "User interaction is not allowed.\n" }).exec)!.remove(), /macOS Keychain failed \(User interaction is not allowed\.\)/);
    await assert.rejects(systemKeychain("acct", dir(), "darwin", tool({ code: 1 }).exec)!.set("k"), /macOS Keychain failed \(exit 1\)/);
  }));

test("Linux: an empty answer means no key, and only a real error from the keyring is one", () =>
  keychainOn(async () => {
    const found = tool({ out: "the-key\n" });
    assert.equal(await systemKeychain("acct", dir(), "linux", found.exec)!.get(), "the-key");
    assert.deepEqual(found.calls[0]!.args, ["lookup", "service", "chowdeck-cli", "account", "acct"]);
    assert.equal(await systemKeychain("acct", dir(), "linux", tool({ out: "\n" }).exec)!.get(), null);
    assert.equal(await systemKeychain("acct", dir(), "linux", tool({ code: 1 }).exec)!.get(), null);
    await assert.rejects(systemKeychain("acct", dir(), "linux", tool({ code: 1, err: "Cannot autolaunch D-Bus\n" }).exec)!.get(), /secret-tool failed \(Cannot autolaunch D-Bus\)/);

    const stored = tool();
    await systemKeychain("acct", dir(), "linux", stored.exec)!.set("the-key");
    assert.deepEqual(stored.calls[0], { cmd: "secret-tool", args: ["store", "--label=chowdeck-cli sign-in", "service", "chowdeck-cli", "account", "acct"], input: "the-key" });
    await assert.rejects(systemKeychain("acct", dir(), "linux", tool({ code: 1 }).exec)!.set("k"), /secret-tool failed \(exit 1\)/);

    const cleared = tool({ code: 1 }); // nothing to clear
    await systemKeychain("acct", dir(), "linux", cleared.exec)!.remove();
    assert.deepEqual(cleared.calls[0]!.args, ["clear", "service", "chowdeck-cli", "account", "acct"]);
    await assert.rejects(systemKeychain("acct", dir(), "linux", tool({ code: 1, err: "keyring is locked" }).exec)!.remove(), /secret-tool failed \(keyring is locked\)/);
  }));

test("Windows: the key is sealed into a file by PowerShell and never passed as an argument", () =>
  keychainOn(async () => {
    const d = dir();
    const seal = tool({ out: "SEALED==\r\n" });
    const chain = systemKeychain("acct", d, "win32", seal.exec)!;
    assert.equal(await chain.get(), null, "no file yet, and PowerShell is not started to find that out");
    assert.equal(seal.calls.length, 0);

    await chain.set("the-key");
    assert.equal(existsSync(join(d, "key.dpapi")), true);
    assert.equal(seal.calls[0]!.input, "the-key");
    assert.equal(seal.calls[0]!.args.join(" ").includes("the-key"), false);
    assert.deepEqual(seal.calls[0]!.args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
    assert.match(seal.calls[0]!.args[3]!, /ProtectedData\]::Protect\(.*'CurrentUser'\)/);

    const unseal = tool({ out: "the-key\r\n" });
    assert.equal(await systemKeychain("acct", d, "win32", unseal.exec)!.get(), "the-key");
    assert.equal(unseal.calls[0]!.input, "SEALED==", "the sealed text goes in on stdin");
    assert.match(unseal.calls[0]!.args[3]!, /ProtectedData\]::Unprotect\(/);

    await assert.rejects(systemKeychain("acct", d, "win32", tool({ code: 1, err: "The data is invalid." }).exec)!.get(), /Windows data protection failed \(The data is invalid\.\)/);
    await chain.remove();
    assert.equal(existsSync(join(d, "key.dpapi")), false);
    await chain.remove(); // already gone
  }));

test("Windows: a key file that can't be read is an error, not a missing key", () =>
  keychainOn(async () => {
    const d = dir();
    mkdirSync(join(d, "key.dpapi")); // a folder where the key file should be
    await assert.rejects(systemKeychain("acct", d, "win32", tool().exec)!.get(), /EISDIR/);
  }));

test("a Windows tool is named by its full path under the system folder", () => {
  const before = process.env.SystemRoot;
  try {
    process.env.SystemRoot = "D:\\WinNT";
    assert.equal(windowsTool("System32", "x.exe"), "D:\\WinNT\\System32\\x.exe");
    delete process.env.SystemRoot;
    assert.equal(windowsTool("explorer.exe"), "C:\\Windows\\explorer.exe");
    process.env.SystemRoot = "";
    assert.equal(windowsTool("explorer.exe"), "C:\\Windows\\explorer.exe", "an empty value is not a folder");
  } finally {
    if (before === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = before;
  }
});

test("a tool is given its input on stdin and its output, errors and exit code are returned", async () => {
  const echo = "process.stdin.on('data', (d) => { process.stdout.write(String(d).toUpperCase()); process.stderr.write('warned'); process.exitCode = 3; });";
  assert.deepEqual(await run(process.execPath, ["-e", echo], "the-key"), { code: 3, out: "THE-KEY", err: "warned" });
  assert.deepEqual(await run(process.execPath, ["-e", "process.exit(0)"], "ignored"), { code: 0, out: "", err: "" }, "a tool that exits without reading is not an error");
  assert.deepEqual(await run(process.execPath, ["-e", ""]), { code: 0, out: "", err: "" });
  await assert.rejects(run(join(dir(), "no-such-tool"), []), /ENOENT/);
});

test("a tool that exits without reading a long input, or is stopped by a signal, is reported and does not hang", async () => {
  const unread = await run(process.execPath, ["-e", "process.exit(4)"], "x".repeat(8_000_000));
  assert.equal(unread.code, 4);
  const stopped = await run(process.execPath, ["-e", "process.kill(process.pid, 'SIGKILL'); setTimeout(() => {}, 10000)"]);
  assert.notEqual(stopped.code, 0, "not taken for success");
  await keychainOn(async () => {
    const killed: Run = async () => ({ code: null, out: "", err: "" });
    await assert.rejects(systemKeychain("a", dir(), "darwin", killed)!.get(), /macOS Keychain failed \(exit null\)/);
    await assert.rejects(systemKeychain("a", dir(), "linux", killed)!.set("k"), /secret-tool failed/);
  });
});

test("a tool that does not finish in time is stopped, and one that can't be started does not keep the command waiting", async () => {
  const started = Date.now();
  const slow = await run(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], "", 300);
  assert.notEqual(slow.code, 0, "stopped, so not a success");
  assert.ok(Date.now() - started < 10_000);
  await assert.rejects(run(join(dir(), "no-such-tool"), [], "", 30_000), /ENOENT/);
});
