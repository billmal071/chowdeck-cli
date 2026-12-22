// The agent skill ships with the package; this prints it or copies it where agents look.
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writePrivate } from "./files.js";

const SOURCE = fileURLToPath(new URL("../skills/chowdeck/SKILL.md", import.meta.url));

export const skillText = () => readFile(SOURCE, "utf8");

/** Installs into a skills folder (default: Claude Code's, for all projects). Returns the file written. */
export async function installSkill(opts: { project?: boolean; dir?: string }): Promise<string> {
  const skills = opts.dir ? resolve(opts.dir) : join(opts.project ? process.cwd() : homedir(), ".claude", "skills");
  const target = join(skills, "chowdeck");
  await mkdir(target, { recursive: true });
  const file = join(target, "SKILL.md");
  await writePrivate(file, await skillText());
  return file;
}
