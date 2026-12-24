// Meal reminders. A reminder only ever shows a notification: it never searches, quotes or orders.
//
// The system's scheduler runs `chowdeck remind tick` every five minutes; which reminders exist,
// whether one is due and whether it has already been shown today are all decided here, so the
// part that differs between systems is only "run this command every five minutes".

import { access, mkdir, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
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
  const whole = SETS[s.trim().toLowerCase()];
  if (whole) return whole;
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
 * True when the order log shows an order placed on `now`'s day. An order whose outcome is
 * unknown counts: a reminder there could lead to a second order.
 */
export function orderedOn(history: Record<string, unknown>[], now: Date): boolean {
  return history.some((e) => (e.event === "confirmed" || e.event === "confirm_unknown") && typeof e.at === "string" && localDay(new Date(e.at)) === localDay(now));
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
      const r = await exec(cmd, [...args, ...(cmd === "osascript" ? [body, title] : [title, body])]);
      if (r.code !== 0) throw failed("could not show the notification", r);
    },
  });
  if (chosen) return show(chosen, []);
  if (platform === "linux") return show("notify-send", ["--app-name=chowdeck"]);
  if (platform === "darwin") return show("osascript", ["-e", "on run argv", "-e", "display notification (item 1 of argv) with title (item 2 of argv)", "-e", "end run"]);
  return null;
}

export interface Scheduler {
  /** Has the system run `command` every five minutes from now on. */
  install(command: string[]): Promise<void>;
  remove(): Promise<void>;
  installed(): Promise<boolean>;
}

const NAME = "chowdeck-remind";
const AGENT = "dev.godofshinobi.chowdeck.remind";
const exists = (file: string) => access(file).then(() => true, () => false);

/** A value inside double quotes in a systemd unit file. */
function unitQuoted(s: string): string {
  if (/[\n\r]/.test(s)) throw new Error(`${JSON.stringify(s)} can't be written into a schedule: it holds a line break`);
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
}

function systemd(home: string, env: NodeJS.ProcessEnv, exec: Run): Scheduler {
  const dir = join(env.XDG_CONFIG_HOME || join(home, ".config"), "systemd", "user");
  const service = join(dir, `${NAME}.service`);
  const timer = join(dir, `${NAME}.timer`);
  const clear = () => Promise.all([rm(service, { force: true }), rm(timer, { force: true })]);
  return {
    async install(command) {
      const start = command.map(unitQuoted).join(" ");
      const data = env.CHOWDECK_HOME ? `Environment=${unitQuoted(`CHOWDECK_HOME=${env.CHOWDECK_HOME}`)}\n` : "";
      await mkdir(dir, { recursive: true });
      await writeFile(service, `[Unit]\nDescription=chowdeck meal reminder check\n\n[Service]\nType=oneshot\n${data}ExecStart=${start}\n`);
      await writeFile(timer, `[Unit]\nDescription=chowdeck meal reminder check, every five minutes\n\n[Timer]\nOnCalendar=*:0/5\n\n[Install]\nWantedBy=timers.target\n`);
      for (const args of [["--user", "daemon-reload"], ["--user", "enable", "--now", `${NAME}.timer`]]) {
        const r = await exec("systemctl", args);
        if (r.code !== 0) {
          await clear();
          throw failed("could not start the reminder schedule", r);
        }
      }
    },
    async remove() {
      await exec("systemctl", ["--user", "disable", "--now", `${NAME}.timer`]); // fails when it was never installed
      await clear();
      await exec("systemctl", ["--user", "daemon-reload"]);
    },
    installed: () => exists(timer),
  };
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function launchd(home: string, env: NodeJS.ProcessEnv, exec: Run, uid: number): Scheduler {
  const dir = join(home, "Library", "LaunchAgents");
  const plist = join(dir, `${AGENT}.plist`);
  const bootout = () => exec("launchctl", ["bootout", `gui/${uid}/${AGENT}`]); // fails when it is not loaded
  return {
    async install(command) {
      const data = env.CHOWDECK_HOME ? `  <key>EnvironmentVariables</key>\n  <dict>\n    <key>CHOWDECK_HOME</key>\n    <string>${xml(env.CHOWDECK_HOME)}</string>\n  </dict>\n` : "";
      await mkdir(dir, { recursive: true });
      await writeFile(
        plist,
        `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key>\n  <string>${AGENT}</string>\n  <key>ProgramArguments</key>\n  <array>\n${command.map((c) => `    <string>${xml(c)}</string>\n`).join("")}  </array>\n  <key>StartInterval</key>\n  <integer>300</integer>\n${data}</dict>\n</plist>\n`,
      );
      await bootout();
      const r = await exec("launchctl", ["bootstrap", `gui/${uid}`, plist]);
      if (r.code !== 0) {
        await rm(plist, { force: true });
        throw failed("could not start the reminder schedule", r);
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
 * CHOWDECK_SCHEDULER (called with `install COMMAND...`, `remove` or `installed`) if there is
 * one, else a systemd user timer on Linux or a launch agent on macOS. null where none is built.
 */
export function systemScheduler(platform: string, home: string, env: NodeJS.ProcessEnv, exec: Run = run, uid: number = userInfo().uid): Scheduler | null {
  const own = env.CHOWDECK_SCHEDULER;
  if (own) {
    return {
      async install(command) {
        const r = await exec(own, ["install", ...command]);
        if (r.code !== 0) throw failed("could not start the reminder schedule", r);
      },
      async remove() {
        const r = await exec(own, ["remove"]);
        if (r.code !== 0) throw failed("could not remove the reminder schedule", r);
      },
      installed: async () => (await exec(own, ["installed"])).code === 0,
    };
  }
  if (platform === "linux") return systemd(home, env, exec);
  if (platform === "darwin") return launchd(home, env, exec, uid);
  return null;
}

const NOT_BUILT = "reminders are not built for this system yet (Linux and macOS are). To use your own tools, name them in CHOWDECK_SCHEDULER and CHOWDECK_NOTIFIER; docs/ARCHITECTURE.md says how they are called";

/** The scheduler for this system, or an error saying that there is none. */
export function needScheduler(...given: Parameters<typeof systemScheduler>): Scheduler {
  const s = systemScheduler(...given);
  if (!s) throw new Error(NOT_BUILT);
  return s;
}

/** The notifier for this system, or an error saying that there is none. */
export function needNotifier(...given: Parameters<typeof systemNotifier>): Notifier {
  const n = systemNotifier(...given);
  if (!n) throw new Error(NOT_BUILT);
  return n;
}
