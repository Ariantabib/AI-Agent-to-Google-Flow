// Copies this skill into the folder where another agent looks for skills. Claude Code uses the plugin instead.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Inside the plugin the skill is "google-flow:images". On its own it needs a name that says what it is.
export const SKILL_NAME = "google-flow-images";
const SOURCE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export const TARGETS = {
  codex: () => join(homedir(), ".agents", "skills"), // also read by other agents that use ~/.agents/skills
  antigravity: () => join(homedir(), ".gemini", "config", "skills"),
  project: () => resolve(".agents", "skills"), // this project only (Codex and Antigravity both read it)
};

const isOurs = (dir) => {
  const file = join(dir, "SKILL.md");
  return existsSync(file) && new RegExp(`^name: ${SKILL_NAME}\\s*$`, "m").test(readFileSync(file, "utf8"));
};

// Installs or updates the skill in `skillsDir`/google-flow-images and returns that path.
export function installSkill(skillsDir) {
  const dest = join(resolve(skillsDir), SKILL_NAME);
  if (dest === SOURCE || dest.startsWith(SOURCE + sep)) throw new Error("This copy is the installed one. Run `install` from the repository or with npx.");
  if (existsSync(dest)) {
    if (!isOurs(dest)) throw new Error(`${dest} exists but is not this skill. Nothing was changed.`);
    rmSync(dest, { recursive: true });
  }
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(SOURCE, dest, { recursive: true });
  const file = join(dest, "SKILL.md");
  writeFileSync(file, readFileSync(file, "utf8").replace(/^name: .*$/m, `name: ${SKILL_NAME}`));
  return dest;
}
