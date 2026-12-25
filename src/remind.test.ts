import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { test } from "node:test";
import type { Run } from "./keychain.js";
import { checkEnvironment, DAY_NAMES, dayNames, dueNow, firedAfterSet, needNotifier, needScheduler, needTools, orderedOn, parseDays, parseTime, readReminders, systemNotifier, systemScheduler, type Reminders } from "./remind.js";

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
  for (const bad of ["", "monday", "mon-", "-fri", "mon-fri-sun", "1-5", "mon,,tue", "everyday", "constructor", "__proto__", "toString", "mon - fri"]) assert.throws(() => parseDays(bad), /--days must be daily, weekdays, weekends, or days such as mon-fri or mon,wed,fri/, bad);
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
  // Once an order was placed, or may have been, nothing logged later for the same checkout takes that back.
  for (const outcome of ["confirmed", "confirm_unknown"]) {
    assert.equal(orderedOn([{ event: outcome, checkout_id: "c1", at: at(21, "09:30").toISOString() }, { event: "confirm_failed", checkout_id: "c1", at: at(21, "10:00").toISOString() }], noon), true, outcome);
  }
  // An attempt with nothing after it was cut short: the order may have been placed.
  const attempt = (id: string, when: string) => ({ event: "confirm_attempt", checkout_id: id, at: at(21, when).toISOString() });
  assert.equal(orderedOn([attempt("c1", "09:30")], noon), true);
  assert.equal(orderedOn([attempt("c1", "09:30"), { event: "confirm_failed", checkout_id: "c1", at: at(21, "09:31").toISOString() }], noon), false);
  assert.equal(orderedOn([attempt("c1", "09:30"), { event: "confirm_failed", checkout_id: "c1", at: at(21, "09:31").toISOString() }, attempt("c2", "10:00")], noon), true, "each checkout is judged by its own last entry");
  assert.equal(orderedOn([{ ...attempt("c1", "09:30"), at: at(20, "09:30").toISOString() }], noon), false, "yesterday's cut-short attempt is not today's");
});

test("a reminder is due from its time until two hours after, once a day, on its days", () => {
  const lunch: Reminders = { reminders: [{ time: "13:00", days: [1, 2, 3, 4, 5] }], fired: {} };
  assert.equal(dueNow(lunch, at(21, "12:59")), null);
  assert.deepEqual(dueNow(lunch, at(21, "13:00")), lunch.reminders[0]);
  assert.deepEqual(dueNow(lunch, at(21, "14:59")), lunch.reminders[0], "a computer that was asleep at 13:00 still reminds on waking");
  assert.deepEqual(dueNow(lunch, at(21, "15:00")), lunch.reminders[0], "two hours late is the last moment");
  assert.equal(dueNow(lunch, at(21, "15:01")), null, "but not later");
  assert.equal(dueNow({ reminders: [{ time: "23:30", days: [0, 1, 2, 3, 4, 5, 6] }], fired: {} }, at(22, "00:10")), null, "a late-evening reminder missed over midnight is not shown the next day");
  assert.equal(dueNow(lunch, at(26, "13:30")), null, "not on a Saturday");
  assert.equal(dueNow({ ...lunch, fired: { "13:00": "2026-12-21" } }, at(21, "13:30")), null, "once a day");
  assert.deepEqual(dueNow({ ...lunch, fired: { "13:00": "2026-12-21" } }, at(22, "13:30")), lunch.reminders[0], "and again the next day");
  const two: Reminders = { reminders: [{ time: "08:00", days: [1] }, { time: "13:00", days: [1] }], fired: { "08:00": "2026-12-21" } };
  assert.equal(dueNow(two, at(21, "13:10"))?.time, "13:00");
  assert.equal(dueNow({ reminders: [], fired: {} }, at(21, "13:10")), null);
});

test("a reminder set after its time has passed today starts tomorrow", () => {
  assert.deepEqual(firedAfterSet({}, "13:00", at(21, "12:59")), {});
  assert.deepEqual(firedAfterSet({}, "13:00", at(21, "13:00")), { "13:00": "2026-12-21" });
  assert.deepEqual(firedAfterSet({ "13:00": "2026-12-21", "08:00": "2026-12-21" }, "13:00", at(21, "09:00")), { "08:00": "2026-12-21" }, "set again before its time, it may be shown today after all");
  assert.deepEqual(firedAfterSet({ "13:00": "2026-12-20" }, "13:00", at(21, "14:00")), { "13:00": "2026-12-21" });
});

test("a reminders file that is not what this CLI wrote is reported as damaged, with the way out", () => {
  const good = { reminders: [{ time: "13:00", days: [1, 5] }], fired: { "13:00": "2026-12-21" } };
  assert.deepEqual(readReminders(good), good);
  assert.deepEqual(readReminders({ reminders: [], fired: {} }), { reminders: [], fired: {} });
  for (const bad of [null, "text", {}, { reminders: null, fired: {} }, { reminders: [], fired: null }, { reminders: [{ time: "13:00" }], fired: {} }, { reminders: [{ time: "1pm", days: [1] }], fired: {} }, { reminders: [{ time: "13:00", days: [7] }], fired: {} }, { reminders: [{ time: "13:00", days: ["mon"] }], fired: {} }, { reminders: [null], fired: {} }]) {
    assert.throws(() => readReminders(bad), /the reminders file is damaged; run `chowdeck remind off`, then set your reminders again/, JSON.stringify(bad));
  }
});

test("the check is given the data folder as a full path, and the notifier if one was named", () => {
  assert.deepEqual(checkEnvironment(resolve("/data/chow"), {}), { CHOWDECK_HOME: resolve("/data/chow") }, "a full path is kept as it is");
  const relative = checkEnvironment("rel/chow", { CHOWDECK_NOTIFIER: "/opt/notify" });
  assert.equal(isAbsolute(relative.CHOWDECK_HOME!), true, "a folder given relative to here would mean another folder to the check");
  assert.match(relative.CHOWDECK_HOME!, /rel.chow$/);
  assert.equal(relative.CHOWDECK_NOTIFIER, resolve("/opt/notify"));
  // A notifier given as a path relative to here is made a full path too; a bare name is left for the system to find.
  assert.equal(checkEnvironment("/d", { CHOWDECK_NOTIFIER: "./notify.sh" }).CHOWDECK_NOTIFIER, resolve("./notify.sh"));
  assert.equal(checkEnvironment("/d", { CHOWDECK_NOTIFIER: "tools\\notify.cmd" }).CHOWDECK_NOTIFIER, resolve("tools\\notify.cmd"));
  assert.equal(checkEnvironment("/d", { CHOWDECK_NOTIFIER: "notify-send" }).CHOWDECK_NOTIFIER, "notify-send");
});

test("with no desktop to notify, or on a system with no notifier built yet, there is none", () => {
  assert.equal(systemNotifier("win32", undefined, tool().exec), null);
  assert.equal(systemNotifier("freebsd", undefined, tool().exec), null);
  assert.equal(systemScheduler("win32", dir(), {}, tool().exec), null);
  assert.equal(systemScheduler("freebsd", dir(), {}, tool().exec), null);
});

test("asking for a scheduler or notifier where none is built says so, and how to bring your own", async () => {
  const notBuilt = /reminders are not built for this system yet \(Linux and macOS are\)\. To use your own tools, name them in CHOWDECK_SCHEDULER and CHOWDECK_NOTIFIER/;
  assert.throws(() => needScheduler("win32", dir(), {}, tool().exec), notBuilt);
  assert.throws(() => needNotifier("win32", undefined, tool().exec), notBuilt);
  assert.equal(await needScheduler("linux", dir(), {}, tool().exec).installed(), false);
  await needNotifier("linux", undefined, tool().exec).notify("a", "b");
  // To set a reminder both are needed: a schedule with no way to notify would only fail at lunchtime.
  assert.throws(() => needTools("win32", dir(), { CHOWDECK_SCHEDULER: "/opt/s" }, tool().exec), notBuilt);
  assert.throws(() => needTools("win32", dir(), { CHOWDECK_NOTIFIER: "/opt/n" }, tool().exec), notBuilt);
  const own = tool();
  const both = needTools("win32", dir(), { CHOWDECK_SCHEDULER: "/opt/s", CHOWDECK_NOTIFIER: "/opt/n" }, own.exec);
  await both.notifier.notify("a", "b");
  await both.scheduler.remove();
  assert.deepEqual(own.calls.map((c) => c.cmd), ["/opt/n", "/opt/s"]);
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
  const missing: Run = async () => Promise.reject(new Error("spawn notify-send ENOENT"));
  await assert.rejects(systemNotifier("linux", undefined, missing)!.notify("a", "b"), /could not show the notification: notify-send could not be started \(spawn notify-send ENOENT\)\. Is it installed\?/);
});

const CHECK = ["/opt/node 24/bin/node", "/home/a b/cli.js", "remind", "tick"];

test("Linux: the reminder check is a systemd user timer, written with the command quoted", async () => {
  const home = dir();
  const t = tool();
  const s = systemScheduler("linux", home, {}, t.exec)!;
  assert.equal(await s.installed(), false);
  await s.install(CHECK, { CHOWDECK_HOME: "/data/my chow", CHOWDECK_NOTIFIER: "/opt/notify" });
  const unit = join(home, ".config", "systemd", "user");
  const service = readFileSync(join(unit, "chowdeck-remind.service"), "utf8");
  assert.match(service, /^ExecStart="\/opt\/node 24\/bin\/node" "\/home\/a b\/cli\.js" "remind" "tick"$/m);
  assert.match(service, /^Environment="CHOWDECK_HOME=\/data\/my chow"$/m, "the data folder in use is the one the check will read");
  assert.match(service, /^Environment="CHOWDECK_NOTIFIER=\/opt\/notify"$/m);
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

test("Linux: what systemd would read as its own is escaped where it means something, and what it refuses is refused", async () => {
  const home = dir();
  const config = dir();
  const s = systemScheduler("linux", home, { XDG_CONFIG_HOME: config }, tool().exec)!;
  await s.install(["/opt/50%/node", '/a "b"\\c/$HOME/cli.js', "remind", "tick"], { CHOWDECK_HOME: '/data/a$b/50%/"c"\\d' });
  const service = readFileSync(join(config, "systemd", "user", "chowdeck-remind.service"), "utf8");
  assert.match(service, /^ExecStart="\/opt\/50%%\/node" "\/a \\"b\\"\\\\c\/\$\$HOME\/cli\.js" "remind" "tick"$/m, "in a command, $ starts a variable and % a specifier");
  assert.match(service, /^Environment="CHOWDECK_HOME=\/data\/a\$b\/50%%\/\\"c\\"\\\\d"$/m, "in a variable's value, $ means nothing and is left alone");
  for (const program of ["/opt/a$b/node", '/opt/a"b/node', "/opt/a'b/node", "/opt/a\\b/node"]) {
    await assert.rejects(s.install([program, "/cli.js"], {}), /can't be the program of a schedule: systemd refuses a path with \$, a quote or a backslash in it/, program);
  }
  for (const text of ["/bin/node\nExecStartPre=/bin/evil", "/bin/node\rx", "/bin/no\tde", "/bin/no\u0000de", "/bin/no\u007fde", "/bin/no\u001bde"]) {
    await assert.rejects(s.install(["/bin/node", text], {}), /can't be written into a schedule: it holds a line break or another control character/, JSON.stringify(text));
    await assert.rejects(s.install(["/bin/node"], { CHOWDECK_HOME: text }), /can't be written into a schedule/);
  }
});

test("Linux: a schedule that can't be started is undone, and one that worked before is put back", async () => {
  const home = dir();
  const unit = join(home, ".config", "systemd", "user");
  const refusing = tool(({ args }) => (args.includes("enable") ? { code: 1, err: "Failed to connect to bus\n" } : {}));
  await assert.rejects(systemScheduler("linux", home, {}, refusing.exec)!.install(CHECK, {}), /could not start the reminder schedule \(Failed to connect to bus\)/);
  assert.equal(existsSync(join(unit, "chowdeck-remind.service")), false);
  assert.equal(existsSync(join(unit, "chowdeck-remind.timer")), false, "nothing is left half installed");

  // systemctl not there at all: reported by name, and still nothing is left behind.
  const missing: Run = async () => Promise.reject(new Error("spawn systemctl ENOENT"));
  const without = systemScheduler("linux", home, {}, missing)!;
  await assert.rejects(without.install(CHECK, {}), /could not start the reminder schedule: systemctl could not be started \(spawn systemctl ENOENT\)\. Is it installed\?/);
  assert.equal(await without.installed(), false);

  // A schedule that works, then a change to it that fails: the working one is still there.
  await systemScheduler("linux", home, {}, tool().exec)!.install(CHECK, { CHOWDECK_HOME: "/data/one" });
  const working = readFileSync(join(unit, "chowdeck-remind.service"), "utf8");
  await assert.rejects(systemScheduler("linux", home, {}, refusing.exec)!.install(CHECK, { CHOWDECK_HOME: "/data/two" }), /could not start the reminder schedule/);
  assert.equal(readFileSync(join(unit, "chowdeck-remind.service"), "utf8"), working);
  assert.equal(await without.installed(), true);

  // A schedule file that is there but can't be read is not written over, and so not lost.
  const odd = dir();
  mkdirSync(join(odd, ".config", "systemd", "user", "chowdeck-remind.service"), { recursive: true });
  // The error is the one from reading it: nothing was written, so nothing had to be undone.
  await assert.rejects(systemScheduler("linux", odd, {}, tool().exec)!.install(CHECK, {}), /illegal operation on a directory, read/);
  assert.equal(existsSync(join(odd, ".config", "systemd", "user", "chowdeck-remind.service")), true);
  assert.equal(existsSync(join(odd, ".config", "systemd", "user", "chowdeck-remind.timer")), false);

  // After a change that failed, systemd is told to read the files again, since they are the old ones once more.
  const reloads = tool(({ args }) => (args.includes("enable") ? { code: 1 } : {}));
  await assert.rejects(systemScheduler("linux", home, {}, reloads.exec)!.install(CHECK, {}), /could not start the reminder schedule \(exit 1\)/);
  assert.deepEqual(reloads.calls.map((c) => c.args[1]), ["daemon-reload", "enable", "daemon-reload"]);
  // If that last step can't run either, the error shown is still the first one.
  let n = 0;
  const thenGone: Run = async (_cmd, args) => (++n === 3 ? Promise.reject(new Error("spawn systemctl ENOENT")) : { code: args.includes("enable") ? 1 : 0, out: "", err: "no session bus" });
  await assert.rejects(systemScheduler("linux", home, {}, thenGone)!.install(CHECK, {}), /^Error: could not start the reminder schedule \(no session bus\)$/);

  // Removing works even when systemctl can't be started: the files are what matters.
  await without.remove();
  assert.equal(await without.installed(), false);
  assert.equal(existsSync(join(unit, "chowdeck-remind.service")), false);
});

test("macOS: the reminder check is a launch agent, loaded for this user", async () => {
  const home = dir();
  const t = tool();
  const s = systemScheduler("darwin", home, {}, t.exec, 501)!;
  assert.equal(await s.installed(), false);
  await s.install(["/opt/node", "/Users/a&b/cli.js", "remind", "tick"], { CHOWDECK_HOME: "/data/<chow>" });
  const plist = join(home, "Library", "LaunchAgents", "dev.godofshinobi.chowdeck.remind.plist");
  const text = readFileSync(plist, "utf8");
  assert.match(text, /<key>ProgramArguments<\/key>\s*<array>\s*<string>\/opt\/node<\/string>\s*<string>\/Users\/a&amp;b\/cli\.js<\/string>\s*<string>remind<\/string>\s*<string>tick<\/string>\s*<\/array>/);
  assert.match(text, /<key>StartInterval<\/key>\s*<integer>300<\/integer>/);
  assert.match(text, /<key>EnvironmentVariables<\/key>\s*<dict>\s*<key>CHOWDECK_HOME<\/key>\s*<string>\/data\/&lt;chow&gt;<\/string>\s*<\/dict>/);
  assert.deepEqual(t.calls, [
    { cmd: "launchctl", args: ["bootout", "gui/501/dev.godofshinobi.chowdeck.remind"] }, // an older copy, if there is one
    { cmd: "launchctl", args: ["bootstrap", "gui/501", plist] },
  ]);
  assert.equal(await s.installed(), true);
  await s.remove();
  assert.equal(existsSync(plist), false);
  assert.deepEqual(t.calls.at(-1), { cmd: "launchctl", args: ["bootout", "gui/501/dev.godofshinobi.chowdeck.remind"] });
  await assert.rejects(s.install(["/opt/node", "/cli\n.js"], {}), /can't be written into a schedule/);
});

test("macOS: a launch agent that can't be loaded is undone, and one that worked before is put back and loaded again", async () => {
  const home = dir();
  const plist = join(home, "Library", "LaunchAgents", "dev.godofshinobi.chowdeck.remind.plist");
  const refuse = (once: { left: number }) => tool(({ args }) => (args[0] === "bootstrap" && once.left-- > 0 ? { code: 5, err: "Bootstrap failed: 5: Input/output error\n" } : args[0] === "bootout" ? { code: 3 } : {}));
  const first = refuse({ left: 1 });
  await assert.rejects(systemScheduler("darwin", home, {}, first.exec, 501)!.install(["/opt/node", "/cli.js"], {}), /could not start the reminder schedule \(Bootstrap failed: 5: Input\/output error\)/);
  assert.equal(existsSync(plist), false, "nothing is left half installed");
  assert.equal(first.calls.filter((c) => c.args[0] === "bootstrap").length, 1, "there was no earlier agent to load again");

  await systemScheduler("darwin", home, {}, tool().exec, 501)!.install(["/opt/node", "/one.js"], {});
  const working = readFileSync(plist, "utf8");
  const second = refuse({ left: 1 });
  await assert.rejects(systemScheduler("darwin", home, {}, second.exec, 501)!.install(["/opt/node", "/two.js"], {}), /could not start the reminder schedule/);
  assert.equal(readFileSync(plist, "utf8"), working);
  assert.deepEqual(second.calls.map((c) => c.args[0]), ["bootout", "bootstrap", "bootstrap"], "the agent that worked is loaded again");

  const missing: Run = async () => Promise.reject(new Error("spawn launchctl ENOENT"));
  await assert.rejects(systemScheduler("darwin", home, {}, missing, 501)!.install(["/opt/node", "/three.js"], {}), /launchctl could not be started/);
  assert.equal(readFileSync(plist, "utf8"), working);
  await systemScheduler("darwin", home, {}, missing, 501)!.remove();
  assert.equal(existsSync(plist), false, "removing works even when launchctl can't be started");
});

test("a program named in CHOWDECK_SCHEDULER is asked to install and remove the check, on any system", async () => {
  const t = tool(({ args }) => (args[0] === "installed" ? { code: 1 } : {}));
  const s = systemScheduler("win32", dir(), { CHOWDECK_SCHEDULER: "/opt/my scheduler" }, t.exec)!;
  await s.install(["/opt/node", "/cli.js", "remind", "tick"], { CHOWDECK_HOME: "/data", CHOWDECK_NOTIFIER: "/opt/n" });
  assert.equal(await s.installed(), false);
  await s.remove();
  assert.deepEqual(t.calls, [
    // What the check needs in its environment, then the command, with "--" between.
    { cmd: "/opt/my scheduler", args: ["install", "CHOWDECK_HOME=/data", "CHOWDECK_NOTIFIER=/opt/n", "--", "/opt/node", "/cli.js", "remind", "tick"] },
    { cmd: "/opt/my scheduler", args: ["installed"] },
    { cmd: "/opt/my scheduler", args: ["remove"] },
  ]);
  assert.equal(await systemScheduler("linux", dir(), { CHOWDECK_SCHEDULER: "x" }, tool().exec)!.installed(), true);
  await assert.rejects(systemScheduler("linux", dir(), { CHOWDECK_SCHEDULER: "x" }, tool(() => ({ code: 1 })).exec)!.install(["a"], {}), /could not start the reminder schedule \(exit 1\)/);
  await assert.rejects(systemScheduler("linux", dir(), { CHOWDECK_SCHEDULER: "x" }, tool(() => ({ code: 1, err: "busy" })).exec)!.remove(), /could not remove the reminder schedule \(busy\)/);
  const missing: Run = async () => Promise.reject(new Error("spawn x ENOENT"));
  await assert.rejects(systemScheduler("linux", dir(), { CHOWDECK_SCHEDULER: "x" }, missing)!.installed(), /could not look at the reminder schedule: x could not be started/);
  await assert.rejects(systemScheduler("linux", dir(), { CHOWDECK_SCHEDULER: "x" }, missing)!.remove(), /could not remove the reminder schedule: x could not be started/);
});

test("Linux: a schedule file that this user can write but not read is kept when a change to it fails", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const home = dir();
  const unit = join(home, ".config", "systemd", "user");
  mkdirSync(unit, { recursive: true });
  const service = join(unit, "chowdeck-remind.service");
  writeFileSync(service, "[Service]\nExecStart=/the/one/that/worked\n");
  chmodSync(service, 0o200);
  const refusing = tool(({ args }) => (args.includes("enable") ? { code: 1 } : {}));
  await assert.rejects(systemScheduler("linux", home, {}, refusing.exec)!.install(CHECK, {}), /EACCES/);
  chmodSync(service, 0o600);
  assert.match(readFileSync(service, "utf8"), /the\/one\/that\/worked/, "it could not have been put back, so it was not touched");
});
