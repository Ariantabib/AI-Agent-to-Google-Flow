import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { usesProfile } from "../plugins/google-flow/skills/images/scripts/lib/browser.mjs";
import { installSkill } from "../plugins/google-flow/skills/images/scripts/lib/install.mjs";
import { buildDestinationPath } from "../plugins/google-flow/skills/images/scripts/lib/runner.mjs";
import { findModelIndex, isDownloadOf, isUpscaleSize, parseDurationSeconds } from "../plugins/google-flow/skills/images/scripts/lib/ui.mjs";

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

test("video helpers match models, durations, and download filenames", () => {
  const models = ["Omni 1.2 Flash", "Omni 1.1 Flash Leaving Dec 7", "Veo 3.1 - Lite"];
  assert.equal(findModelIndex(models, "Omni 1.2 Flash"), 0);
  assert.equal(findModelIndex(models, "Omni Flash 1.2"), 0);
  assert.equal(findModelIndex(models, "Veo 3.1 - Lite"), 2);
  assert.equal(findModelIndex(models, "Nonexistent"), -1);

  assert.equal(parseDurationSeconds("10s"), 10);
  assert.equal(parseDurationSeconds(15), 15);
  assert.throws(() => parseDurationSeconds("20s"), /between 3 and 15/);

  const id = "1234abcd-0000-4000-8000-000000000000";
  assert.ok(isDownloadOf("Cinematic_clip_1234abcd.mp4", id, "720P"));
  assert.ok(!isDownloadOf("Cinematic_clip_1234abcd.mp4", id, "1080P"));
  assert.ok(isDownloadOf("Cinematic_clip_1234abcd_1080p.mp4", id, "1080P"));
  assert.ok(isDownloadOf("Cinematic_clip_1234abcd_upscaled.mp4", id, "1080P"));
  assert.ok(isDownloadOf("Photo_1234abcd_2K.jpg", id, "2K"));
  assert.equal(isUpscaleSize("1080P", "video"), true);
  assert.equal(isUpscaleSize("720P", "video"), false);
  assert.equal(isUpscaleSize("2K", "img"), true);
  assert.equal(isUpscaleSize("1K", "img"), false);

  // Separate output directory keeps clean matching filenames for 720p vs 1080p
  const it = { id: "01", name: "opening-reveal" };
  assert.equal(buildDestinationPath("raw.mp4", "/out/720p", it, "720P", "video", true).replace(/\\/g, "/"), "/out/720p/01-opening-reveal.mp4");
  assert.equal(buildDestinationPath("raw.mp4", "/out/1080p", it, "1080P", "video", true).replace(/\\/g, "/"), "/out/1080p/01-opening-reveal.mp4");
  assert.equal(buildDestinationPath("raw.mp4", "/out", it, "1080P", "video", false).replace(/\\/g, "/"), "/out/01-opening-reveal-1080p.mp4");
});
