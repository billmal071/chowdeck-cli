// Meal reminders. A reminder only ever shows a notification: it never searches, quotes or orders.
//
// The system's scheduler runs `chowdeck remind tick` every five minutes; which reminders exist,
// whether one is due and whether it has already been shown today are all decided here, so the
// part that differs between systems is only "run this command every five minutes".

import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { run, type Run, type RunResult } from "./keychain.js";

export interface Reminder {
  /** HH:MM on the 24-hour clock, in this computer's time zone. */
  time: string;
  /** 0 (Sunday) to 6 (Saturday). */
  days: number[];
}

export interface Reminders {
  reminders: Reminder[];
  /** The day (YYYY-MM-DD) each reminder, by its time, was last dealt with. */
  fired: Record<string, string>;
}

export const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const SETS: Record<string, number[]> = { daily: EVERY_DAY, weekdays: [1, 2, 3, 4, 5], weekends: [0, 6] };
/** How long after its time a reminder is still worth showing, for a computer that was asleep. */
const LATE_MINUTES = 120;

export function parseTime(s: string): string {
  const m = /^(\d{1,2}):(\d\d)$/.exec(s);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error("TIME must be HH:MM on the 24-hour clock, as in 13:00");
  return `${m[1]!.padStart(2, "0")}:${m[2]}`;
}

export function parseDays(s: string | undefined): number[] {
  if (s === undefined) return EVERY_DAY;
  const wrong = new Error("--days must be daily, weekdays, weekends, or days such as mon-fri or mon,wed,fri");
  const name = s.trim().toLowerCase();
  if (Object.hasOwn(SETS, name)) return SETS[name]!;
  const days = new Set<number>();
  for (const part of s.split(",")) {
    const ends = part.trim().toLowerCase().split("-").map((d) => DAY_NAMES.indexOf(d));
    if (ends.length > 2 || ends.includes(-1)) throw wrong;
    // A range may run over the end of the week: fri-mon is Friday to Monday.
    for (let d = ends[0]!; ; d = (d + 1) % 7) {
      days.add(d);
      if (d === ends.at(-1)) break;
    }
  }
  return [...days].sort();
}

export function dayNames(days: number[]): string {
  const set = Object.keys(SETS).find((name) => SETS[name]!.join() === days.join());
  return set ?? days.map((d) => DAY_NAMES[d]).join(",");
}

/** A date as YYYY-MM-DD by this computer's clock. */
export const localDay = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/**
 * True when the order log shows an order placed on `now`'s day, or one that may have been: an
 * outcome that is unknown, or an attempt with no result after it (the command was cut short).
 * A reminder there could lead to a second order.
 */
export function orderedOn(history: Record<string, unknown>[], now: Date): boolean {
  const today = history.filter((e) => typeof e.at === "string" && localDay(new Date(e.at)) === localDay(now));
  // Placed, or possibly placed: nothing logged later takes that back.
  if (today.some((e) => e.event === "confirmed" || e.event === "confirm_unknown")) return true;
  const last = new Map<unknown, unknown>(); // the latest event of each checkout today
  for (const e of today) last.set(e.checkout_id ?? "", e.event);
  return [...last.values()].includes("confirm_attempt");
}

/** What is kept of `fired` when a reminder is set: one whose time has already passed today starts tomorrow. */
export function firedAfterSet(fired: Record<string, string>, time: string, now: Date): Record<string, string> {
  const { [time]: _, ...rest } = fired;
  const passed = now.getHours() * 60 + now.getMinutes() >= Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  return passed ? { ...rest, [time]: localDay(now) } : rest;
}

/** Checks what was read from reminders.json, so that a damaged file is reported as one. */
export function readReminders(raw: unknown): Reminders {
  const r = raw as Partial<Reminders> | null;
  const sound =
    Array.isArray(r?.reminders) &&
    r.reminders.every((x) => /^\d\d:\d\d$/.test(String(x?.time)) && Array.isArray(x.days) && x.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) &&
    typeof r.fired === "object" &&
    r.fired !== null;
  if (!sound) throw new Error("the reminders file is damaged; run `chowdeck remind off`, then set your reminders again");
  return { reminders: r.reminders!, fired: r.fired! };
}

/** The reminder to show now, if any: its time has come today, not long ago, and it has not been dealt with today. */
export function dueNow(r: Reminders, now: Date): Reminder | null {
  const minutes = now.getHours() * 60 + now.getMinutes();
  for (const reminder of r.reminders) {
    const late = minutes - (Number(reminder.time.slice(0, 2)) * 60 + Number(reminder.time.slice(3)));
    if (reminder.days.includes(now.getDay()) && r.fired[reminder.time] !== localDay(now) && late >= 0 && late <= LATE_MINUTES) return reminder;
  }
  return null;
}

const failed = (what: string, r: RunResult): Error => new Error(`${what} (${r.err.trim() || `exit ${r.code}`})`);

/** Runs a system tool; one that is not there is reported by name, not as a bare ENOENT. */
const start = (exec: Run, what: string, cmd: string, args: string[]): Promise<RunResult> =>
  exec(cmd, args).catch((e: Error) => {
    throw new Error(`${what}: ${cmd} could not be started (${e.message}). Is it installed?`);
  });

export interface Notifier {
  notify(title: string, body: string): Promise<void>;
}

/**
 * Shows a desktop notification: the program named in CHOWDECK_NOTIFIER (given the title and
 * the text as its two arguments) if there is one, else the system's own. null where none is built.
 */
export function systemNotifier(platform: string = process.platform, chosen: string | undefined = process.env.CHOWDECK_NOTIFIER, exec: Run = run): Notifier | null {
  const show = (cmd: string, args: string[]): Notifier => ({
    async notify(title, body) {
      // The words are always arguments, never part of a command line or a script.
      const r = await start(exec, "could not show the notification", cmd, [...args, ...(cmd === "osascript" ? [body, title] : [title, body])]);
      if (r.code !== 0) throw failed("could not show the notification", r);
    },
  });
  if (chosen) return show(chosen, []);
  if (platform === "linux") return show("notify-send", ["--app-name=chowdeck"]);
  if (platform === "darwin") return show("osascript", ["-e", "on run argv", "-e", "display notification (item 1 of argv) with title (item 2 of argv)", "-e", "end run"]);
  return null;
}

export interface Scheduler {
  /** Has the system run `command` every five minutes from now on, with `vars` in its environment. */
  install(command: string[], vars: Record<string, string>): Promise<void>;
  remove(): Promise<void>;
  installed(): Promise<boolean>;
}

/**
 * What the scheduled check needs in its environment to find the same data and notifier as the
 * command that set the reminder: the data folder as a full path, and CHOWDECK_NOTIFIER if set.
 */
export function checkEnvironment(dataRoot: string, env: NodeJS.ProcessEnv): Record<string, string> {
  const notifier = env.CHOWDECK_NOTIFIER;
  // The check starts in another folder, so a path relative to this one would point nowhere. A bare
  // name is left alone: the system finds it, wherever the check starts.
  return { CHOWDECK_HOME: resolve(dataRoot), ...(notifier ? { CHOWDECK_NOTIFIER: /[\\/]/.test(notifier) ? resolve(notifier) : notifier } : {}) };
}

const NAME = "chowdeck-remind";
const AGENT = "dev.godofshinobi.chowdeck.remind";
const exists = (file: string) => access(file).then(() => true, () => false);

/** Refuses text that neither a unit file nor a property list can hold: a line break or other control character. */
function plain(s: string): string {
  if (/[\u0000-\u001f\u007f]/.test(s)) throw new Error(`${JSON.stringify(s)} can't be written into a schedule: it holds a line break or another control character`);
  return s;
}

/**
 * Writes `files`, then runs `activate`. If either fails, every file is put back as it was
 * (or removed, if it was not there), so a failed change never destroys a schedule that worked.
 */
async function replacing(files: [string, string][], activate: () => Promise<void>): Promise<void> {
  // A file that is there but can't be read stops the change: it could not be put back.
  const before = await Promise.all(
    files.map(([file]) =>
      readFile(file, "utf8").catch((e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return null;
        throw e;
      }),
    ),
  );
  try {
    for (const [file, text] of files) await writeFile(file, text);
    await activate();
  } catch (e) {
    await Promise.all(files.map(([file], n) => (before[n] === null ? rm(file, { force: true }) : writeFile(file, before[n]!))));
    throw e;
  }
}

/** A value inside double quotes in a systemd unit file. `$` starts a variable only in a command's arguments. */
const unitQuoted = (s: string, inCommand: boolean): string => `"${plain(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, inCommand ? "$$$$" : "$$")}"`;

function systemd(home: string, env: NodeJS.ProcessEnv, exec: Run): Scheduler {
  const dir = join(env.XDG_CONFIG_HOME || join(home, ".config"), "systemd", "user");
  const service = join(dir, `${NAME}.service`);
  const timer = join(dir, `${NAME}.timer`);
  const systemctl = (...args: string[]) => start(exec, "could not start the reminder schedule", "systemctl", ["--user", ...args]);
  return {
    async install(command, vars) {
      // systemd refuses a program whose path holds any of these, however it is quoted.
      if (/[$"'\\]/.test(command[0]!)) throw new Error(`${JSON.stringify(command[0])} can't be the program of a schedule: systemd refuses a path with $, a quote or a backslash in it`);
      const startLine = command.map((c) => unitQuoted(c, true)).join(" ");
      const data = Object.entries(vars).map(([k, value]) => `Environment=${unitQuoted(`${k}=${value}`, false)}\n`).join("");
      await mkdir(dir, { recursive: true });
      const change = replacing(
        [
          [service, `[Unit]\nDescription=chowdeck meal reminder check\n\n[Service]\nType=oneshot\n${data}ExecStart=${startLine}\n`],
          [timer, `[Unit]\nDescription=chowdeck meal reminder check, every five minutes\n\n[Timer]\nOnCalendar=*:0/5\n\n[Install]\nWantedBy=timers.target\n`],
        ],
        async () => {
          for (const args of [["daemon-reload"], ["enable", "--now", `${NAME}.timer`]]) {
            const r = await systemctl(...args);
            if (r.code !== 0) throw failed("could not start the reminder schedule", r);
          }
        },
      );
      await change.catch(async (e: Error) => {
        await systemctl("daemon-reload").catch(() => undefined); // the files are the old ones again: have systemd read them
        throw e;
      });
    },
    async remove() {
      // The files go whatever systemctl says: it fails when nothing was installed, and may not be there at all.
      await systemctl("disable", "--now", `${NAME}.timer`).catch(() => undefined);
      await Promise.all([rm(service, { force: true }), rm(timer, { force: true })]);
      await systemctl("daemon-reload").catch(() => undefined);
    },
    installed: () => exists(timer),
  };
}

const xml = (s: string) => plain(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function launchd(home: string, exec: Run, uid: number): Scheduler {
  const dir = join(home, "Library", "LaunchAgents");
  const plist = join(dir, `${AGENT}.plist`);
  const launchctl = (...args: string[]) => start(exec, "could not start the reminder schedule", "launchctl", args);
  const bootout = () => launchctl("bootout", `gui/${uid}/${AGENT}`).catch(() => undefined); // fails when it is not loaded
  const bootstrap = () => launchctl("bootstrap", `gui/${uid}`, plist);
  return {
    async install(command, vars) {
      const data = Object.entries(vars).map(([k, value]) => `    <key>${xml(k)}</key>\n    <string>${xml(value)}</string>\n`).join("");
      const text = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key>\n  <string>${AGENT}</string>\n  <key>ProgramArguments</key>\n  <array>\n${command.map((c) => `    <string>${xml(c)}</string>\n`).join("")}  </array>\n  <key>StartInterval</key>\n  <integer>300</integer>\n  <key>EnvironmentVariables</key>\n  <dict>\n${data}  </dict>\n</dict>\n</plist>\n`;
      await mkdir(dir, { recursive: true });
      const had = await exists(plist);
      try {
        await replacing([[plist, text]], async () => {
          await bootout(); // an older copy, if one is loaded
          const r = await bootstrap();
          if (r.code !== 0) throw failed("could not start the reminder schedule", r);
        });
      } catch (e) {
        if (had) await bootstrap().catch(() => undefined); // the one that worked before, back as it was
        throw e;
      }
    },
    async remove() {
      await rm(plist, { force: true });
      await bootout();
    },
    installed: () => exists(plist),
  };
}

/**
 * Has the system run the reminder check every five minutes: the program named in
 * CHOWDECK_SCHEDULER (called with `install NAME=VALUE... -- COMMAND...`, `remove` or `installed`;
 * the NAME=VALUE pairs are what the check needs in its environment) if there is one, else a systemd user timer on Linux
 * or a launch agent on macOS. null where none is built.
 */
export function systemScheduler(platform: string, home: string, env: NodeJS.ProcessEnv, exec: Run = run, uid: number = userInfo().uid): Scheduler | null {
  const own = env.CHOWDECK_SCHEDULER;
  if (own) {
    return {
      async install(command, vars) {
        const set = Object.entries(vars).map(([k, value]) => `${k}=${value}`);
        const r = await start(exec, "could not start the reminder schedule", own, ["install", ...set, "--", ...command]);
        if (r.code !== 0) throw failed("could not start the reminder schedule", r);
      },
      async remove() {
        const r = await start(exec, "could not remove the reminder schedule", own, ["remove"]);
        if (r.code !== 0) throw failed("could not remove the reminder schedule", r);
      },
      installed: async () => (await start(exec, "could not look at the reminder schedule", own, ["installed"])).code === 0,
    };
  }
  if (platform === "linux") return systemd(home, env, exec);
  if (platform === "darwin") return launchd(home, exec, uid);
  return null;
}

const NOT_BUILT = "reminders are not built for this system yet (Linux and macOS are). To use your own tools, name them in CHOWDECK_SCHEDULER and CHOWDECK_NOTIFIER; docs/ARCHITECTURE.md says how they are called";

/** The notifier for this system, or an error saying that there is none. */
export function needNotifier(...given: Parameters<typeof systemNotifier>): Notifier {
  const n = systemNotifier(...given);
  if (!n) throw new Error(NOT_BUILT);
  return n;
}

/** The scheduler for this system, or an error saying that there is none. */
export function needScheduler(...given: Parameters<typeof systemScheduler>): Scheduler {
  const s = systemScheduler(...given);
  if (!s) throw new Error(NOT_BUILT);
  return s;
}

/** Both, for setting a reminder: a schedule with no way to notify would only fail at lunchtime. */
export function needTools(platform: string, home: string, env: NodeJS.ProcessEnv, exec: Run = run): { scheduler: Scheduler; notifier: Notifier } {
  return { scheduler: needScheduler(platform, home, env, exec), notifier: needNotifier(platform, env.CHOWDECK_NOTIFIER, exec) };
}
