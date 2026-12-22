// A lock file shared by every chowdeck process on this computer.
import { randomUUID } from "node:crypto";
import { open, readFile, rm, stat } from "node:fs/promises";

export interface LockHooks {
  /** Test seam: runs after a lock was judged abandoned and before it is taken over. */
  judgedAbandoned?: () => Promise<void>;
}

/** Runs `fn` while holding the lock at `file`, waiting for another holder to finish. */
export async function withLock<T>(file: string, busy: string, fn: () => Promise<T>, hooks: LockHooks = {}): Promise<T> {
  const mine = `${process.pid} ${randomUUID()}`;
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      const h = await open(file, "wx", 0o600);
      await h.writeFile(mine);
      await h.close();
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (await abandoned(file)) {
        await hooks.judgedAbandoned?.();
        await removeAbandoned(file);
      } else if (Date.now() > deadline) throw new Error(`${busy}; if none is running, delete ${file}`);
      await new Promise((r) => setTimeout(r, 20 + Math.random() * 80));
    }
  }
  try {
    return await fn();
  } finally {
    if ((await readFile(file, "utf8").catch(() => "")) === mine) await rm(file, { force: true });
  }
}

/**
 * Removes the lock if its owner is still gone. Two waiters can both see a crashed owner's lock;
 * if each simply deleted it, the slower one would delete the lock the faster one had just taken.
 * So only one process at a time may remove a lock, and it looks again before it does.
 */
async function removeAbandoned(file: string): Promise<void> {
  const guard = `${file}.recover`;
  try {
    await (await open(guard, "wx", 0o600)).close();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    // Held for an instant, so an old one was left by a process that died holding it.
    const age = Date.now() - (await stat(guard).then((s) => s.mtimeMs, () => Date.now()));
    if (age > 10_000) await rm(guard, { force: true });
    return;
  }
  try {
    if (await abandoned(file)) await rm(file, { force: true });
  } finally {
    await rm(guard, { force: true });
  }
}

/** True when the lock's owner is gone. */
async function abandoned(file: string): Promise<boolean> {
  try {
    const pid = Number((await readFile(file, "utf8")).split(" ")[0]);
    if (!pid) return Date.now() - (await stat(file)).mtimeMs > 5_000; // crashed before writing its pid
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}
