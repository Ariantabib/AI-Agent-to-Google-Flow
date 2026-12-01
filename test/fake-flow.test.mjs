// Runs the real download code against a small imitation of Flow's page in headless Chrome. No Google account or
// network is needed. It takes about 2 minutes because it uses the real pauses between upscale tries.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findChrome } from "../plugins/google-flow/skills/images/scripts/lib/browser.mjs";
import { loadPlaywright, playwrightAvailable } from "../plugins/google-flow/skills/images/scripts/lib/playwright.mjs";
import { loadManifest } from "../plugins/google-flow/skills/images/scripts/lib/project.mjs";
import { run } from "../plugins/google-flow/skills/images/scripts/lib/runner.mjs";

const ids = ["aaaaaaaa", "bbbbbbbb", "cccccccc"].map((p) => `${p}-0000-4000-8000-000000000000`);
const items = ["first", "second", "third"].map((name, i) => ({ id: `0${i + 1}`, name, prompt: `prompt for the ${name} image` }));

const PAGE = `<style>img{width:120px;height:120px;background:#456}</style>
<div role="textbox" contenteditable aria-label="What do you want to create?" style="height:30px"></div>
<div id="grid"></div><div id="menu"></div><div id="bar"></div>
<script>
const ids = ${JSON.stringify(ids)}, prompts = ${JSON.stringify(items.map((i) => i.prompt))};
window.failures = { [ids[0]]: 1, [ids[1]]: 99 }; // upscales that fail before one works
window.noDownload = new Set([ids[2]]);
window.reused = []; window.log = [];
const menu = document.getElementById("menu"), bar = document.getElementById("bar");
const item = (label) => { const b = document.createElement("button"); b.setAttribute("role", "menuitem"); b.textContent = label; menu.append(b); return b; };
const snack = (text, ms) => { bar.innerHTML = "<mat-snack-bar-container style='display:block'>" + text + "</mat-snack-bar-container>"; if (ms) setTimeout(() => (bar.innerHTML = ""), ms); };
function download(id, size) {
  menu.innerHTML = ""; window.log.push(id.slice(0, 1) + size);
  if (size === "1K") return send(id, "");
  snack("Upscaling your image, download will start automatically.");
  setTimeout(() => {
    if (window.failures[id]-- > 0) return snack("Upscaling failed!", 2000);
    bar.innerHTML = ""; send(id, "_" + size);
  }, 1500);
}
function send(id, suffix) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([id + suffix])); a.download = "Same_title_" + id.slice(0, 8) + suffix + ".jpg"; a.click();
}
ids.forEach((id, n) => {
  const t = document.createElement("flow-grid-tile-container");
  t.style.display = "inline-block";
  t.innerHTML = '<img data-media-id="' + id + '"><button aria-label="Reuse prompt">r</button>';
  t.querySelector("button").onclick = () => { window.reused.push(id); document.querySelector("[role=textbox]").textContent = prompts[n]; };
  t.oncontextmenu = (e) => {
    e.preventDefault(); menu.innerHTML = "";
    setTimeout(() => { // like Flow, the menu opens a moment after the click
      item("favorite Favorite");
      if (window.noDownload.has(id)) return;
      item("download Download").onmouseenter = () => { if (menu.children.length < 4) for (const [s, l] of [["1K", "Original size"], ["2K", "Upscaled"], ["4K", "Upscaled"]]) item(s + " " + l).onclick = () => download(id, s); };
    }, 600);
  };
  document.getElementById("grid").append(t);
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape") menu.innerHTML = ""; });
</script>`;

test("upscale retry, 1K fallback, and no regeneration after a failed download", { timeout: 240_000 }, async (t) => {
  if (!findChrome() || !(await playwrightAvailable())) return t.skip("needs Chrome and playwright-core");
  const { chromium } = await loadPlaywright();
  const chrome = await chromium.launch({ executablePath: findChrome(), headless: true });
  t.after(() => chrome.close());
  const page = await (await chrome.newContext()).newPage();
  // The real tool works in Chrome's default context. This page has its own, so send the download settings there.
  const { targetInfo } = await (await page.context().newCDPSession(page)).send("Target.getTargetInfo");
  const browser = {
    async newBrowserCDPSession() {
      const cdp = await chrome.newBrowserCDPSession();
      return { send: (method, params) => cdp.send(method, { ...params, browserContextId: targetInfo.browserContextId }) };
    },
  };
  await page.setContent(PAGE);

  const runDir = mkdtempSync(join(tmpdir(), "flow-run-"));
  const manifest = loadManifest(runDir, items);
  for (const it of items) Object.assign(manifest.items[it.id], { status: "submitted", attempts: 1 });
  manifest.ignoreByProject = { [page.url()]: [] }; // a resumed run: these tiles are ours
  const config = { downloadSize: "2K", maxAttempts: 3, batchSize: 10 };

  const first = await run({ browser, page, items, manifest, runDir, config });
  const s = manifest.items;
  assert.equal(s["01"].size, "2K", "a failed upscale is tried again");
  assert.equal(readFileSync(s["01"].file, "utf8"), `${ids[0]}_2K`, "the right file belongs to the right image");
  assert.equal(s["02"].size, "1K", "after 3 failed tries the original is saved");
  assert.equal(readFileSync(s["02"].file, "utf8"), ids[1]);
  assert.equal(s["03"].status, "rendered");
  assert.deepEqual([first.notUpscaled, first.undownloaded, first.batches], [["02"], ["03"], 0], "03 is reported, not generated again");
  assert.deepEqual(await page.evaluate(() => window.log), ["a2K", "a2K", "b2K", "b2K", "b2K", "b1K"], "one image at a time");

  await page.evaluate(() => window.noDownload.clear());
  const second = await run({ browser, page, items, manifest, runDir, config });
  assert.equal(second.done, 3);
  assert.equal(s["03"].size, "2K");
  assert.equal((await page.evaluate(() => window.reused)).length, 3, "a matched image is not matched again");
  assert.ok(!readdirSync(runDir).includes(".inbox"), "nothing is left behind");
});
