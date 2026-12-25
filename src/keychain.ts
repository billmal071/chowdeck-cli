// Keeps one small secret (the key that encrypts tokens.json) in the operating system's own
// protected storage, through the tools each system ships. Secrets go over stdin, never in
// command-line arguments, which other processes can see.
import { spawn } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join, win32 } from "node:path";

export interface Keychain {
  label: string;
  /** The secret, or null when none is stored. Throws when the keychain can't be reached. */
  get(): Promise<string | null>;
  set(secret: string): Promise<void>;
  remove(): Promise<void>;
}

export interface RunResult {
  /** null when the tool was stopped by a signal. */
  code: number | null;
  out: string;
  err: string;
}
export type Run = (cmd: string, args: string[], input?: string) => Promise<RunResult>;

const SERVICE = "chowdeck-cli";

/** A Windows program by its full path. Windows looks up a bare name in the current folder first,
 * so a folder holding its own powershell.exe would otherwise have it run. */
export const windowsTool = (...parts: string[]): string => win32.join(process.env.SystemRoot || "C:\\Windows", ...parts);

/** Runs a system tool, giving it `input` on stdin so a secret is never an argument. */
export const run = (cmd: string, args: string[], input = "", limitMs = 60_000): Promise<RunResult> =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true });
    // Long enough for the user to answer an unlock prompt. A timer of our own, cleared when the
    // tool ends or can't be started: spawn's `timeout` keeps the command alive for the whole
    // minute even when the tool was never found.
    const limit = setTimeout(() => child.kill(), limitMs);
    const settle = <T>(finish: (value: T) => void) => (value: T) => {
      clearTimeout(limit);
      finish(value);
    };
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", settle(reject));
    child.on("close", settle((code: number | null) => resolve({ code, out, err })));
    child.stdin.on("error", () => {}); // the tool may exit without reading
    child.stdin.end(input);
  });

function check(r: RunResult, what: string): RunResult {
  if (r.code !== 0) throw new Error(`${what} failed (${r.err.trim() || `exit ${r.code}`})`);
  return r;
}

function macos(account: string, exec: Run): Keychain {
  const id = ["-s", SERVICE, "-a", account];
  return {
    label: "macOS Keychain",
    async get() {
      const r = await exec("security", ["find-generic-password", ...id, "-w"]);
      if (r.code === 44) return null; // errSecItemNotFound
      return check(r, "macOS Keychain").out.trim();
    },
    async set(secret) {
      // `security -i` reads the command, and so the secret, from stdin.
      check(await exec("security", ["-i"], `add-generic-password -U -s "${SERVICE}" -a "${account}" -w "${secret}"\n`), "macOS Keychain");
    },
    async remove() {
      const r = await exec("security", ["delete-generic-password", ...id]);
      if (r.code !== 44) check(r, "macOS Keychain");
    },
  };
}

function linux(account: string, exec: Run): Keychain {
  const id = ["service", SERVICE, "account", account];
  return {
    label: "Secret Service keyring",
    async get() {
      const r = await exec("secret-tool", ["lookup", ...id]);
      if (r.code === 1 && !r.err.trim()) return null;
      return check(r, "secret-tool").out.trim() || null;
    },
    async set(secret) {
      check(await exec("secret-tool", ["store", "--label=chowdeck-cli sign-in", ...id], secret), "secret-tool");
    },
    async remove() {
      const r = await exec("secret-tool", ["clear", ...id]);
      if (r.err.trim()) check(r, "secret-tool");
    },
  };
}

/** Windows has no command to read Credential Manager, so the key is sealed to the user with DPAPI. */
function windows(dir: string, exec: Run): Keychain {
  const file = join(dir, "key.dpapi");
  const dpapi = async (body: string, input: string) => {
    const script = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $s=[Console]::In.ReadToEnd().Trim(); ${body}`;
    return check(await exec(windowsTool("System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", script], input), "Windows data protection").out.trim();
  };
  return {
    label: "Windows data protection (DPAPI)",
    async get() {
      let sealed: string;
      try {
        sealed = await readFile(file, "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      }
      return dpapi("[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($s),$null,'CurrentUser'))", sealed);
    },
    async set(secret) {
      const sealed = await dpapi("[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($s),$null,'CurrentUser'))", secret);
      await writeFile(file, sealed, { mode: 0o600 });
    },
    remove: () => rm(file, { force: true }),
  };
}

/** The keychain for this system, or null when there is none or CHOWDECK_KEYCHAIN=off. */
export function systemKeychain(account: string, dir: string, platform: string = process.platform, exec: Run = run): Keychain | null {
  if (process.env.CHOWDECK_KEYCHAIN === "off") return null;
  if (platform === "darwin") return macos(account, exec);
  if (platform === "win32") return windows(dir, exec);
  if (platform === "linux") return linux(account, exec);
  return null;
}
