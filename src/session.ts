// Stores the OAuth tokens. With a system keychain, tokens.json is AES-256-GCM encrypted and
// only the key lives in the keychain. Without one, it is a plain file only the user can read.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { systemKeychain, type Keychain } from "./keychain.js";
import { writePrivate } from "./files.js";

interface Sealed {
  sealed: 1;
  iv: string;
  tag: string;
  data: string;
}
const isSealed = (x: unknown): x is Sealed => typeof x === "object" && x !== null && (x as Sealed).sealed === 1;

export class Session {
  private readonly file: string;
  private readonly lockFile: string;
  private readonly keychain: Keychain | null;
  private key?: Buffer;

  constructor(
    private readonly dir: string,
    keychain?: Keychain | null,
  ) {
    this.file = join(dir, "tokens.json");
    this.lockFile = join(dir, "tokens.lock");
    // Separate data folders get separate keys.
    const account = createHash("sha256").update(dir).digest("hex").slice(0, 16);
    this.keychain = keychain === undefined ? systemKeychain(account, dir) : keychain;
  }

  private async raw(): Promise<unknown> {
    try {
      return JSON.parse(await readFile(this.file, "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw e;
    }
  }

  async load<T>(): Promise<T | null> {
    const x = await this.raw();
    if (!isSealed(x)) return x as T | null;
    try {
      const key = await this.existingKey();
      const d = createDecipheriv("aes-256-gcm", key, Buffer.from(x.iv, "base64"));
      d.setAuthTag(Buffer.from(x.tag, "base64"));
      return JSON.parse(Buffer.concat([d.update(Buffer.from(x.data, "base64")), d.final()]).toString("utf8")) as T;
    } catch (e) {
      throw new Error(`can't unlock the saved sign-in: ${(e as Error).message}. Unlock your system keychain, or run \`chowdeck login\` again`);
    }
  }

  private async existingKey(): Promise<Buffer> {
    if (this.key) return this.key;
    const secret = this.keychain && (await this.keychain.get());
    if (!secret) throw new Error("its key is not in the system keychain");
    return (this.key = Buffer.from(secret, "base64url"));
  }

  /** The stored key, or a new one that has been read back to prove the keychain kept it. */
  private async ensureKey(keychain: Keychain): Promise<Buffer> {
    if (this.key) return this.key;
    let secret = await keychain.get();
    if (!secret) {
      secret = randomBytes(32).toString("base64url");
      await keychain.set(secret);
      if ((await keychain.get()) !== secret) throw new Error(`${keychain.label} did not keep the key`);
    }
    return (this.key = Buffer.from(secret, "base64url"));
  }

  /** Saves the tokens. Returns why they could not be encrypted, or null when they were. */
  async save(tokens: unknown): Promise<string | null> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    let key: Buffer;
    try {
      if (!this.keychain) throw new Error(process.env.CHOWDECK_KEYCHAIN === "off" ? "CHOWDECK_KEYCHAIN is off" : "no system keychain was found");
      key = await this.ensureKey(this.keychain);
    } catch (e) {
      await writePrivate(this.file, JSON.stringify(tokens, null, 2));
      return (e as Error).message;
    }
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", key, iv);
    const data = Buffer.concat([c.update(JSON.stringify(tokens), "utf8"), c.final()]);
    const sealed: Sealed = { sealed: 1, iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") };
    await writePrivate(this.file, JSON.stringify(sealed));
    return null;
  }

  async clear(): Promise<void> {
    const sealed = isSealed(await this.raw().catch(() => null));
    await rm(this.file, { force: true });
    this.key = undefined;
    if (sealed) await this.keychain?.remove().catch(() => {}); // useless without the file
  }

  async describe(): Promise<string> {
    return isSealed(await this.raw()) ? `encrypted, key in ${this.keychain?.label ?? "the system keychain"}` : "plain file readable only by your user account";
  }

  /**
   * Runs `fn` while holding a lock shared by all chowdeck processes. Refresh tokens work once,
   * so two processes must never renew with the same one.
   */
  async locked<T>(fn: () => Promise<T>): Promise<T> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const mine = `${process.pid} ${randomUUID()}`;
    const deadline = Date.now() + 90_000;
    for (;;) {
      try {
        const h = await open(this.lockFile, "wx", 0o600);
        await h.writeFile(mine);
        await h.close();
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        if (await this.abandoned()) await rm(this.lockFile, { force: true });
        else if (Date.now() > deadline) throw new Error(`another chowdeck command is still renewing the sign-in; if none is running, delete ${this.lockFile}`);
        else await new Promise((r) => setTimeout(r, 50 + Math.random() * 100));
      }
    }
    try {
      return await fn();
    } finally {
      if ((await readFile(this.lockFile, "utf8").catch(() => "")) === mine) await rm(this.lockFile, { force: true });
    }
  }

  /** True when the lock's owner is gone. */
  private async abandoned(): Promise<boolean> {
    try {
      const pid = Number((await readFile(this.lockFile, "utf8")).split(" ")[0]);
      if (!pid) return Date.now() - (await stat(this.lockFile)).mtimeMs > 5_000; // crashed before writing its pid
      process.kill(pid, 0);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ESRCH";
    }
  }
}
