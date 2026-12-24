import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Run } from "./keychain.js";
import { DAY_NAMES, dayNames, dueNow, needNotifier, needScheduler, orderedOn, parseDays, parseTime, systemNotifier, systemScheduler, type Reminders } from "./remind.js";

const dir = () => mkdtempSync(join(tmpdir(), "chowdeck-remind-"));
type Call = { cmd: string; args: string[] };
/** A stand-in for the system's tools: records each call and answers as told. No real tool is run. */
function tool(answer: (call: Call) => { code?: number | null; out?: string; err?: string } = () => ({})) {
  const calls: Call[] = [];
  const exec: Run = async (cmd, args) => {
    calls.push({ cmd, args });
    return { code: 0, out: "", err: "", ...answer({ cmd, args }) };
  };
  return { calls, exec };
}
/** A local date and time; month is 1 to 12. 2026-12-21 is a Monday. */
const at = (day: number, time: string) => new Date(2026, 11, day, Number(time.slice(0, 2)), Number(time.slice(3)));

test("a time is 24-hour HH:MM, and a single digit hour is padded", () => {
  assert.equal(parseTime("13:00"), "13:00");
  assert.equal(parseTime("7:05"), "07:05");
  assert.equal(parseTime("00:00"), "00:00");
  assert.equal(parseTime("23:59"), "23:59");
  for (const bad of ["24:00", "12:60", "1pm", "13", "13:0", "13:000", "", "ab:cd", "-1:30", "13:00:00"]) assert.throws(() => parseTime(bad), /TIME must be HH:MM on the 24-hour clock, as in 13:00/, bad);
});

test("days are names, ranges, or daily, weekdays and weekends", () => {
  assert.deepEqual(parseDays(undefined), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(parseDays("daily"), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(parseDays("weekdays"), [1, 2, 3, 4, 5]);
  assert.deepEqual(parseDays("weekends"), [0, 6]);
  assert.deepEqual(parseDays("mon-fri"), [1, 2, 3, 4, 5]);
  assert.deepEqual(parseDays("Mon,WED , fri"), [1, 3, 5]);
  assert.deepEqual(parseDays("fri-mon"), [0, 1, 5, 6], "a range may run over the weekend");
  assert.deepEqual(parseDays("sat,sat,sun-sun"), [0, 6], "each day once, in order");
  assert.deepEqual(parseDays("mon-wed,sat"), [1, 2, 3, 6]);
  for (const bad of ["", "monday", "mon-", "-fri", "mon-fri-sun", "1-5", "mon,,tue", "everyday"]) assert.throws(() => parseDays(bad), /--days must be daily, weekdays, weekends, or days such as mon-fri or mon,wed,fri/, bad);
  assert.deepEqual(DAY_NAMES, ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]);
});

test("days are shown the way they would be typed", () => {
  assert.equal(dayNames([0, 1, 2, 3, 4, 5, 6]), "daily");
  assert.equal(dayNames([1, 2, 3, 4, 5]), "weekdays");
  assert.equal(dayNames([0, 6]), "weekends");
  assert.equal(dayNames([1, 3, 5]), "mon,wed,fri");
  assert.equal(dayNames([2]), "tue");
});

test("an order counts for the day it was placed on, by this computer's clock", () => {
  const noon = at(21, "12:00");
  const entry = (event: string, when: Date) => ({ event, at: when.toISOString() });
  assert.equal(orderedOn([entry("confirmed", at(21, "09:30"))], noon), true);
  assert.equal(orderedOn([entry("confirmed", at(20, "23:59"))], noon), false, "yesterday's order is not today's");
  assert.equal(orderedOn([entry("confirm_attempt", at(21, "09:30")), entry("confirm_failed", at(21, "09:31"))], noon), false, "an attempt that failed is not a meal");
  assert.equal(orderedOn([entry("confirm_unknown", at(21, "09:30"))], noon), true, "an order that may have been placed counts: better no reminder than a second order");
  assert.equal(orderedOn([{ event: "confirmed" }, { event: "confirmed", at: "not a date" }, { event: "damaged" }], noon), false);
  assert.equal(orderedOn([], noon), false);
});

test("a reminder is due from its time until two hours after, once a day, on its days", () => {
  const lunch: Reminders = { reminders: [{ time: "13:00", days: [1, 2, 3, 4, 5] }], fired: {} };
  assert.equal(dueNow(lunch, at(21, "12:59")), null);
  assert.deepEqual(dueNow(lunch, at(21, "13:00")), lunch.reminders[0]);
  assert.deepEqual(dueNow(lunch, at(21, "14:59")), lunch.reminders[0], "a computer that was asleep at 13:00 still reminds on waking");
  assert.equal(dueNow(lunch, at(21, "15:01")), null, "but not hours late");
  assert.equal(dueNow(lunch, at(26, "13:30")), null, "not on a Saturday");
  assert.equal(dueNow({ ...lunch, fired: { "13:00": "2026-12-21" } }, at(21, "13:30")), null, "once a day");
  assert.deepEqual(dueNow({ ...lunch, fired: { "13:00": "2026-12-21" } }, at(22, "13:30")), lunch.reminders[0], "and again the next day");
  const two: Reminders = { reminders: [{ time: "08:00", days: [1] }, { time: "13:00", days: [1] }], fired: { "08:00": "2026-12-21" } };
  assert.equal(dueNow(two, at(21, "13:10"))?.time, "13:00");
  assert.equal(dueNow({ reminders: [], fired: {} }, at(21, "13:10")), null);
});

test("with no desktop to notify, or on a system with no notifier built yet, there is none", () => {
  assert.equal(systemNotifier("win32", undefined, tool().exec), null);
  assert.equal(systemNotifier("freebsd", undefined, tool().exec), null);
  assert.equal(systemScheduler("win32", dir(), {}, tool().exec), null);
  assert.equal(systemScheduler("freebsd", dir(), {}, tool().exec), null);
});

test("asking for a scheduler or notifier where none is built says so, and how to bring your own", async () => {
  assert.throws(() => needScheduler("win32", dir(), {}, tool().exec), /reminders are not built for this system yet \(Linux and macOS are\)\. To use your own tools, name them in CHOWDECK_SCHEDULER and CHOWDECK_NOTIFIER/);
  assert.throws(() => needNotifier("win32", undefined, tool().exec), /reminders are not built for this system yet/);
  assert.equal(await needScheduler("linux", dir(), {}, tool().exec).installed(), false);
  await needNotifier("linux", undefined, tool().exec).notify("a", "b");
});

test("a notification is given to the system's tool as arguments, never through a shell", async () => {
  const text = `"; rm -rf ~ $(x) \`y\` & echo '`;
  const linux = tool();
  await systemNotifier("linux", undefined, linux.exec)!.notify("Time to eat", text);
  assert.deepEqual(linux.calls, [{ cmd: "notify-send", args: ["--app-name=chowdeck", "Time to eat", text] }]);
  const mac = tool();
  await systemNotifier("darwin", undefined, mac.exec)!.notify("Time to eat", text);
  assert.equal(mac.calls[0]!.cmd, "osascript");
  assert.deepEqual(mac.calls[0]!.args.slice(-2), [text, "Time to eat"], "the words are arguments to a fixed script, not part of it");
  assert.equal(mac.calls[0]!.args.join(" ").split(text).length, 2, "and appear nowhere else");
  const own = tool();
  await systemNotifier("win32", "/opt/my notifier", own.exec)!.notify("Time to eat", "Now");
  assert.deepEqual(own.calls, [{ cmd: "/opt/my notifier", args: ["Time to eat", "Now"] }], "a program named in CHOWDECK_NOTIFIER is used on any system");
  await assert.rejects(systemNotifier("linux", undefined, tool(() => ({ code: 1, err: "No such bus\n" })).exec)!.notify("a", "b"), /could not show the notification \(No such bus\)/);
  await assert.rejects(systemNotifier("linux", undefined, tool(() => ({ code: 2 })).exec)!.notify("a", "b"), /could not show the notification \(exit 2\)/);
});

test("Linux: the reminder check is a systemd user timer, written with the command quoted", async () => {
  const home = dir();
  const t = tool();
  const s = systemScheduler("linux", home, { CHOWDECK_HOME: "/data/my chow" }, t.exec)!;
  assert.equal(await s.installed(), false);
  await s.install(["/opt/node 24/bin/node", "/home/a b/cli.js", "remind", "tick"]);
  const unit = join(home, ".config", "systemd", "user");
  const service = readFileSync(join(unit, "chowdeck-remind.service"), "utf8");
  assert.match(service, /^ExecStart="\/opt\/node 24\/bin\/node" "\/home\/a b\/cli\.js" "remind" "tick"$/m);
  assert.match(service, /^Environment="CHOWDECK_HOME=\/data\/my chow"$/m, "the data folder in use is the one the check will read");
  assert.match(service, /^Type=oneshot$/m);
  const timer = readFileSync(join(unit, "chowdeck-remind.timer"), "utf8");
  assert.match(timer, /^OnCalendar=\*:0\/5$/m);
  assert.match(timer, /^WantedBy=timers\.target$/m);
  assert.deepEqual(t.calls, [
    { cmd: "systemctl", args: ["--user", "daemon-reload"] },
    { cmd: "systemctl", args: ["--user", "enable", "--now", "chowdeck-remind.timer"] },
  ]);
  assert.equal(await s.installed(), true);
  await s.remove();
  assert.equal(existsSync(join(unit, "chowdeck-remind.service")), false);
  assert.equal(existsSync(join(unit, "chowdeck-remind.timer")), false);
  assert.deepEqual(t.calls.slice(2), [
    { cmd: "systemctl", args: ["--user", "disable", "--now", "chowdeck-remind.timer"] },
    { cmd: "systemctl", args: ["--user", "daemon-reload"] },
  ]);
  await s.remove(); // already gone
});

test("Linux: characters that systemd would read as its own are escaped, and XDG_CONFIG_HOME is honoured", async () => {
  const home = dir();
  const config = dir();
  const s = systemScheduler("linux", home, { XDG_CONFIG_HOME: config }, tool().exec)!;
  await s.install(['/n"o\\de', "/50%/$HOME/cli.js", "remind", "tick"]);
  const service = readFileSync(join(config, "systemd", "user", "chowdeck-remind.service"), "utf8");
  assert.match(service, /^ExecStart="\/n\\"o\\\\de" "\/50%%\/\$\$HOME\/cli\.js" "remind" "tick"$/m);
  assert.doesNotMatch(service, /Environment=/, "no data folder was named, so the usual one is used");
  await assert.rejects(s.install(["/bin/node\nExecStartPre=/bin/evil"]), /can't be written into a schedule/, "a line break would start a line of its own");
});

test("Linux: a systemd that can't be reached is reported, and nothing is left half installed", async () => {
  const home = dir();
  const s = systemScheduler("linux", home, {}, tool(({ args }) => (args.includes("enable") ? { code: 1, err: "Failed to connect to bus\n" } : {})).exec)!;
  await assert.rejects(s.install(["/bin/node", "/cli.js", "remind", "tick"]), /could not start the reminder schedule \(Failed to connect to bus\)/);
  assert.equal(await s.installed(), false);
});

test("macOS: the reminder check is a launch agent, loaded for this user", async () => {
  const home = dir();
  const t = tool();
  const s = systemScheduler("darwin", home, { CHOWDECK_HOME: "/data/<chow>" }, t.exec, 501)!;
  assert.equal(await s.installed(), false);
  await s.install(["/opt/node", "/Users/a&b/cli.js", "remind", "tick"]);
  const plist = join(home, "Library", "LaunchAgents", "dev.godofshinobi.chowdeck.remind.plist");
  const text = readFileSync(plist, "utf8");
  assert.match(text, /<key>ProgramArguments<\/key>\s*<array>\s*<string>\/opt\/node<\/string>\s*<string>\/Users\/a&amp;b\/cli\.js<\/string>\s*<string>remind<\/string>\s*<string>tick<\/string>\s*<\/array>/);
  assert.match(text, /<key>StartInterval<\/key>\s*<integer>300<\/integer>/);
  assert.match(text, /<key>CHOWDECK_HOME<\/key>\s*<string>\/data\/&lt;chow&gt;<\/string>/);
  assert.deepEqual(t.calls, [
    { cmd: "launchctl", args: ["bootout", "gui/501/dev.godofshinobi.chowdeck.remind"] }, // an older copy, if there is one
    { cmd: "launchctl", args: ["bootstrap", "gui/501", plist] },
  ]);
  assert.equal(await s.installed(), true);
  await s.remove();
  assert.equal(existsSync(plist), false);
  assert.deepEqual(t.calls.at(-1), { cmd: "launchctl", args: ["bootout", "gui/501/dev.godofshinobi.chowdeck.remind"] });
});

test("macOS: without a data folder named none is written, and a launchd that refuses is reported", async () => {
  const home = dir();
  const refusing = tool(({ args }) => (args[0] === "bootstrap" ? { code: 5, err: "Bootstrap failed: 5: Input/output error\n" } : { code: 3 }));
  const s = systemScheduler("darwin", home, {}, refusing.exec, 501)!;
  await assert.rejects(s.install(["/opt/node", "/cli.js", "remind", "tick"]), /could not start the reminder schedule \(Bootstrap failed: 5: Input\/output error\)/);
  assert.equal(await s.installed(), false, "nothing is left half installed");
  const ok = systemScheduler("darwin", home, {}, tool().exec, 501)!;
  await ok.install(["/opt/node", "/cli.js", "remind", "tick"]);
  assert.doesNotMatch(readFileSync(join(home, "Library", "LaunchAgents", "dev.godofshinobi.chowdeck.remind.plist"), "utf8"), /EnvironmentVariables/);
});

test("a program named in CHOWDECK_SCHEDULER is asked to install and remove the check, on any system", async () => {
  const t = tool(({ args }) => (args[0] === "installed" ? { code: 1 } : {}));
  const s = systemScheduler("win32", dir(), { CHOWDECK_SCHEDULER: "/opt/my scheduler" }, t.exec)!;
  await s.install(["/opt/node", "/cli.js", "remind", "tick"]);
  assert.equal(await s.installed(), false);
  await s.remove();
  assert.deepEqual(t.calls, [
    { cmd: "/opt/my scheduler", args: ["install", "/opt/node", "/cli.js", "remind", "tick"] },
    { cmd: "/opt/my scheduler", args: ["installed"] },
    { cmd: "/opt/my scheduler", args: ["remove"] },
  ]);
  assert.equal(await systemScheduler("linux", dir(), { CHOWDECK_SCHEDULER: "x" }, tool().exec)!.installed(), true);
  await assert.rejects(systemScheduler("linux", dir(), { CHOWDECK_SCHEDULER: "x" }, tool(() => ({ code: 1 })).exec)!.install(["a"]), /could not start the reminder schedule \(exit 1\)/);
  await assert.rejects(systemScheduler("linux", dir(), { CHOWDECK_SCHEDULER: "x" }, tool(() => ({ code: 1, err: "busy" })).exec)!.remove(), /could not remove the reminder schedule \(busy\)/);
});
