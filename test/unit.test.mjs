import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { usesProfile } from "../plugins/google-flow/skills/images/scripts/lib/browser.mjs";
import { installSkill } from "../plugins/google-flow/skills/images/scripts/lib/install.mjs";

test("only a Chrome on the dedicated profile is accepted", () => {
  const profile = "/home/some user/.flow-agent/chrome-profile";
  assert.ok(usesProfile(`chrome --user-data-dir=${profile} --remote-debugging-port=9333`, profile));
  assert.ok(usesProfile(`"chrome" --user-data-dir="${profile}" https://flow.google.com/`, profile));
  assert.ok(usesProfile(`chrome --remote-debugging-port=9333 --user-data-dir=${profile}`, profile));
  assert.ok(!usesProfile("chrome --remote-debugging-port=9333", profile));
  assert.ok(!usesProfile(`chrome --user-data-dir=${profile}-2 --x`, profile));
});

test("install copies a complete, renamed skill, updates it, and never replaces someone else's folder", () => {
  const skills = mkdtempSync(join(tmpdir(), "flow skills "));
  const dest = installSkill(skills);
  assert.match(readFileSync(join(dest, "SKILL.md"), "utf8"), /^name: google-flow-images$/m);
  for (const f of ["scripts/flow.mjs", "scripts/lib/ui.mjs", "reference/prompt-guide.md"]) assert.ok(existsSync(join(dest, f)), f);
  writeFileSync(join(dest, "stale.txt"), "old");
  installSkill(skills);
  assert.ok(!existsSync(join(dest, "stale.txt")));

  const other = mkdtempSync(join(tmpdir(), "flow-skills-"));
  mkdirSync(join(other, "google-flow-images"));
  writeFileSync(join(other, "google-flow-images", "SKILL.md"), "---\nname: something-else\n---\n");
  assert.throws(() => installSkill(other), /not this skill/);
});
