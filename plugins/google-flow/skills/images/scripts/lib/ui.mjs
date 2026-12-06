// Every Google Flow selector and UI action lives in this file. Flow's interface changes often; when something
// breaks, run `node flow.mjs inspect`, compare with SEL below and fix it here. Last verified: 2026-12-06.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { FLOW_URL } from "./paths.mjs";
import { jitter, sleep } from "./log.mjs";

export const SEL = {
  composer: 'div[role="textbox"][aria-label="What do you want to create?"]',
  tile: "flow-grid-tile-container",
  tileMedia: "img[data-media-id], video[data-media-id]",
  account: '[aria-label^="Google Account"]',
  accountDetails: "Account details",
  closeAccountPanel: "Close account panel",
  creditsBalance: /([0-9,]+)\s+Google Flow credits/i,
  creditsReset: /Resets\s+([^\n]+)/i,
  generationCost: /Generating will use\s+([0-9,]+)\s*credits?/i,
  settingsTrigger: "Settings trigger", // button: opens the composer settings popover
  startButton: "Start generation", // button
  modelButton: "Select model family", // button inside the settings popover
  lengthSlider: 'input[type="range"][aria-label="Length"], [role="slider"][aria-label="Length"]',
  reusePrompt: "Reuse prompt", // button on each tile: puts the tile's prompt back into the composer
  newProject: /New project/i, // button on the Flow home page
  // Menu items carry their Material icon ligature in the accessible name, e.g. "download Download".
  downloadItem: /^(download\s*)?Download$/i,
  sizeItem: {
    "1K": /^\s*1K|original/i,
    "2K": /^\s*2K/i,
    "4K": /^\s*4K/i,
    ORIGINAL: /original|720p/i,
    "720P": /^\s*720p|original/i,
    "1080P": /^\s*1080p/i,
  },
  snackbar: "mat-snack-bar-container", // shows "Upscaling your image…", then maybe "Upscaling failed!"
  upscaleFailed: /upscal\w* failed/i,
  // Radio names also carry ligatures: "image Image", "videocam Video", "crop_16_9 16:9", "x1".
  imageRadio: /(^|\s)Image$/,
  videoRadio: /(^|\s)Video$/,
  videoSubMode: {
    frames: /(^|\s)Frames$/i,
    ingredients: /(^|\s)Ingredients$/i,
    "text-to-video": /(^|\s)Ingredients$/i,
  },
  progress: /\b\d{1,3}%/,
  failed: /\bFailed\b/,
  unusual: /unusual activity/i,
  // Buttons on a tile that are not its title.
  tileChrome: /^(Favorite|Reuse prompt|More options|Download|Retry|Delete|Expand prompt|Trash batch|Play|Pause|Mute|Unmute)$/,
};

export const pause = (min, max = min) => sleep(jitter(min, max));
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const normalize = (s) => (s ?? "").replace(/\s+/g, " ").trim();

export function parseDurationSeconds(val) {
  if (val === null || val === undefined || val === "") return null;
  const m = String(val).trim().match(/^(\d{1,2})\s*s?$/i);
  if (!m) throw new Error(`Invalid duration "${val}". Use seconds between 3 and 15 (e.g. 10 or 10s).`);
  const sec = Number(m[1]);
  if (sec < 3 || sec > 15) throw new Error(`Duration must be between 3 and 15 seconds (got ${sec}).`);
  return sec;
}

// Matches a requested model name against Flow's menu items.
// Supports exact match, substring match, and token-order-insensitive match (e.g. "Omni Flash 1.2" -> "Omni 1.2 Flash").
export function findModelIndex(names, requested) {
  const clean = (s) => normalize(s).replace(/leaving\s+[a-z]+\s+\d+/i, "").trim().toLowerCase();
  const req = clean(requested);
  const stripIcon = (s) => clean(s).replace(/^\S+\s+(?=[a-z0-9])/i, "");
  let i = names.findIndex((n) => clean(n) === req || stripIcon(n) === req);
  if (i >= 0) return i;
  i = names.findIndex((n) => clean(n).includes(req));
  if (i >= 0) return i;
  const tokens = req.split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {
    i = names.findIndex((n) => {
      const c = clean(n);
      return tokens.every((t) => c.includes(t));
    });
  }
  return i;
}

export async function dismiss(page) {
  await page.keyboard.press("Escape").catch(() => {});
}

export async function isSignedIn(page) {
  await page.locator(SEL.account).first().waitFor({ state: "attached", timeout: 8000 }).catch(() => {});
  return (await page.locator(SEL.account).count()) > 0;
}

export const inProject = (page) => /\/project\/[0-9a-f-]{36}/.test(page.url());

async function waitForComposer(page) {
  await page.locator(SEL.composer).waitFor({ state: "visible", timeout: 60_000 });
}

// Reads the user's current Flow credit balance from the Account details overlay (never returns/logs PII).
export async function readCredits(page) {
  const btn = page.getByRole("button", { name: SEL.accountDetails }).first();
  if (!(await btn.isVisible().catch(() => false))) return { credits: null, resetsAt: null };
  await btn.click();
  const closeBtn = page.getByRole("button", { name: SEL.closeAccountPanel }).first();
  await closeBtn.waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
  await pause(300, 500);
  const info = await page.evaluate(
    (re) => {
      const text = [...document.querySelectorAll(".cdk-overlay-pane,[role=dialog]")]
        .map((e) => e.innerText || "")
        .join("\n");
      const balMatch = text.match(new RegExp(re.bal, "i"));
      const resetMatch = text.match(new RegExp(re.reset, "i"));
      return {
        credits: balMatch ? Number(balMatch[1].replace(/,/g, "")) : null,
        resetsAt: resetMatch ? resetMatch[1].trim() : null,
      };
    },
    { bal: SEL.creditsBalance.source, reset: SEL.creditsReset.source },
  );
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click().catch(() => {});
    await closeBtn.waitFor({ state: "hidden", timeout: 3000 }).catch(() => {});
  } else {
    await dismiss(page);
  }
  await pause(200, 350);
  return info;
}

// target: "current" | "latest" | "new" | a https://flow.google.com/project/... URL
export async function gotoProject(page, target = "latest") {
  if (/^https:\/\//.test(target)) {
    await page.goto(target, { waitUntil: "domcontentloaded" });
    await waitForComposer(page);
    return page.url();
  }
  if (target === "current" && inProject(page)) {
    await waitForComposer(page);
    return page.url();
  }
  await page.goto(FLOW_URL, { waitUntil: "domcontentloaded" });
  await pause(3000, 4000);
  if (!(await isSignedIn(page))) throw new Error("Not signed in to Google Flow. Sign in inside the Flow Chrome window, then retry.");
  if (target !== "new") {
    const href = await page.locator('a[href^="/project/"]').first().getAttribute("href", { timeout: 8000 }).catch(() => null);
    if (href) {
      await page.goto(new URL(href, FLOW_URL).href, { waitUntil: "domcontentloaded" });
      await waitForComposer(page);
      return page.url();
    }
  }
  await page.getByRole("button", { name: SEL.newProject }).first().click();
  await page.waitForURL(/\/project\/[0-9a-f-]{36}/, { waitUntil: "commit", timeout: 60_000 });
  await waitForComposer(page);
  return page.url();
}

// ---------- composer settings ----------

async function closeAccountIfOpen(page) {
  const closeBtn = page.getByRole("button", { name: SEL.closeAccountPanel }).first();
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click().catch(() => {});
    await closeBtn.waitFor({ state: "hidden", timeout: 3000 }).catch(() => {});
  }
}

async function openSettings(page) {
  await closeAccountIfOpen(page);
  const probe = page.getByRole("radio", { name: SEL.imageRadio }).first();
  for (let i = 0; i < 3; i++) {
    if (await probe.isVisible().catch(() => false)) return;
    await page.getByRole("button", { name: SEL.settingsTrigger }).click();
    await probe.waitFor({ state: "visible", timeout: 3000 }).catch(() => {});
  }
  if (!(await probe.isVisible().catch(() => false))) throw new Error("Could not open Flow's generation settings.");
}

async function pickRadio(page, name, label) {
  const radio = page.getByRole("radio", { name }).first();
  if (!(await radio.isVisible().catch(() => false))) {
    const all = await page.getByRole("radio").evaluateAll((rs) => rs.map((r) => (r.getAttribute("aria-label") || r.innerText).replace(/\s+/g, " ").trim()));
    throw new Error(`Flow has no "${label}" option. Available: ${all.join(", ")}`);
  }
  if ((await radio.getAttribute("aria-checked")) !== "true") {
    await radio.click();
    await pause(400, 700);
  }
}

async function pickModel(page, model) {
  const button = page.getByRole("button", { name: SEL.modelButton });
  if (!(await button.isVisible().catch(() => false))) throw new Error("Flow's model picker was not found in the settings.");
  const current = normalize(await button.innerText());
  if (findModelIndex([current], model) === 0) return;
  await button.click();
  const items = page.getByRole("menuitem");
  await items.first().waitFor({ state: "visible", timeout: 5000 });
  const names = (await items.allInnerTexts()).map(normalize);
  const i = findModelIndex(names, model);
  if (i < 0) {
    await dismiss(page);
    throw new Error(`Model "${model}" not found. Available: ${names.join(", ")}`);
  }
  await items.nth(i).click();
  await pause(600, 900);
}

async function setVideoLength(page, seconds) {
  const targetSec = parseDurationSeconds(seconds);
  const slider = page.locator(SEL.lengthSlider).first();
  if (!(await slider.isVisible().catch(() => false))) {
    throw new Error(`This video model does not expose a Length slider for ${targetSec}s.`);
  }
  const readVal = async () =>
    slider.evaluate((el) => ({
      val: Number(el.value ?? el.getAttribute("aria-valuenow")),
      min: Number(el.min ?? el.getAttribute("aria-valuemin") ?? 0),
      max: Number(el.max ?? el.getAttribute("aria-valuemax") ?? 12),
    }));
  const readDisplayedSec = async () =>
    page.evaluate(() => {
      const text = [...document.querySelectorAll(".cdk-overlay-pane")].map((e) => e.innerText || "").join(" ");
      const m = text.match(/Length\s+(\d+)\s*Sec/i);
      return m ? Number(m[1]) : null;
    });

  await slider.focus();
  let curSec = await readDisplayedSec();
  if (curSec === targetSec) return;

  for (let i = 0; i < 20; i++) {
    curSec = await readDisplayedSec();
    if (curSec === targetSec) return;
    if (curSec === null) {
      const { val } = await readVal();
      const targetVal = targetSec - 3;
      if (val === targetVal) return;
      await page.keyboard.press(val < targetVal ? "ArrowRight" : "ArrowLeft");
    } else {
      await page.keyboard.press(curSec < targetSec ? "ArrowRight" : "ArrowLeft");
    }
    await sleep(120);
  }
  const finalSec = await readDisplayedSec();
  if (finalSec !== targetSec) {
    throw new Error(`Could not set video length to ${targetSec}s (ended at ${finalSec ?? "unknown"}s).`);
  }
}

async function readOverlayCost(page) {
  return page.evaluate((src) => {
    const text = [...document.querySelectorAll(".cdk-overlay-pane")].map((e) => e.innerText || "").join(" ");
    const m = text.match(new RegExp(src, "i"));
    return m ? Number(m[1].replace(/,/g, "")) : null;
  }, SEL.generationCost.source);
}

// Puts the composer on Image or Video, the wanted aspect ratio/model/quality/resolution/duration, and x1.
export async function ensureSettings(
  page,
  { mode = "image", subMode = null, aspectRatio = null, model = null, quality = null, resolution = null, duration = null } = {},
) {
  await openSettings(page);
  if (mode === "video") {
    await pickRadio(page, SEL.videoRadio, "Video");
    const wantedSub = (subMode || "ingredients").toLowerCase();
    const subRe = SEL.videoSubMode[wantedSub];
    if (subRe) {
      const subRadio = page.getByRole("radio", { name: subRe }).first();
      if (await subRadio.isVisible().catch(() => false)) {
        await pickRadio(page, subRe, wantedSub);
      }
    }
    if (model) await pickModel(page, model);
    if (aspectRatio) await pickRadio(page, new RegExp(`(^|\\s)${esc(aspectRatio)}$`), aspectRatio);
    if (resolution) await pickRadio(page, new RegExp(`^${esc(resolution)}(\\s|$)`, "i"), resolution);
    if (duration !== null && duration !== undefined) await setVideoLength(page, duration);
  } else {
    await pickRadio(page, SEL.imageRadio, "Image");
    if (model) await pickModel(page, model);
    if (aspectRatio) await pickRadio(page, new RegExp(`(^|\\s)${esc(aspectRatio)}$`), aspectRatio);
    if (quality) await pickRadio(page, new RegExp(`^${esc(quality)}$`, "i"), quality);
  }
  await pickRadio(page, /^x1$/, "x1");
  const estimatedCredits = await readOverlayCost(page);
  await dismiss(page);
  await pause(300, 500);
  const summary = normalize(await page.getByRole("button", { name: SEL.settingsTrigger }).innerText());
  return estimatedCredits !== null ? `${summary} (${estimatedCredits} credits)` : summary;
}

export async function readComposerSettings(page) {
  const t = page.getByRole("button", { name: SEL.settingsTrigger });
  return (await t.isVisible().catch(() => false)) ? normalize(await t.innerText()) : null;
}

// ---------- composer ----------

export async function clearComposer(page) {
  const box = page.locator(SEL.composer);
  await box.click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Delete");
}

// Pastes the whole prompt in one insert (no per-key typing) and starts the generation.
export async function submitPrompt(page, prompt) {
  const box = page.locator(SEL.composer);
  await clearComposer(page);
  await page.keyboard.insertText(prompt);
  await pause(250, 450);
  await page.getByRole("button", { name: SEL.startButton }).click();
  for (let i = 0; i < 40; i++) {
    if (normalize(await box.innerText()).length === 0) return;
    await sleep(250);
  }
  throw new Error("Flow did not accept the prompt (the composer did not clear).");
}

// ---------- tiles ----------

export async function readTiles(page) {
  return page.locator(SEL.tile).evaluateAll(
    (tiles, re) => {
      const progress = new RegExp(re.progress);
      const failed = new RegExp(re.failed);
      const unusual = new RegExp(re.unusual, "i");
      const chrome = new RegExp(re.tileChrome);
      return tiles.map((t, index) => {
        const directMedia = t.querySelector("img[data-media-id], video[data-media-id]");
        const videoEl = t.querySelector("video");
        const asbMedia = t.querySelector('video[src*="/asb/"], img[src*="/asb/"]');
        const text = t.innerText || "";
        const isVideoTile = Boolean(videoEl) || /\bplay_circle\b/.test(text) || Boolean(t.querySelector("img.thumbnail"));
        let mediaId = directMedia?.getAttribute("data-media-id") ?? null;
        if (!mediaId && asbMedia) {
          const m = (asbMedia.getAttribute("src") || "").match(/\/asb\/([^/?#]{12,64})/);
          if (m) mediaId = `asb:${m[1]}`;
        }
        const kind = directMedia ? directMedia.tagName.toLowerCase() : mediaId ? (isVideoTile ? "video" : "img") : null;
        const title =
          [...t.querySelectorAll("button[aria-label]")].map((b) => b.getAttribute("aria-label")).find((l) => l && !chrome.test(l)) ??
          t.getAttribute("aria-label") ??
          null;
        const bc = t.closest(".batch-container, .virtual-item-container");
        const promptText = bc?.querySelector(".prompt-text")?.textContent?.replace(/\s+/g, " ").trim() || null;
        return {
          index,
          mediaId,
          kind,
          progress: progress.test(text),
          failed: failed.test(text),
          unusual: unusual.test(text),
          title,
          promptText,
        };
      });
    },
    { progress: SEL.progress.source, failed: SEL.failed.source, unusual: SEL.unusual.source, tileChrome: SEL.tileChrome.source },
  );
}

const tileById = (page, mediaId) =>
  mediaId.startsWith("asb:")
    ? page.locator(`${SEL.tile}:has([src*="/asb/${mediaId.slice(4)}"])`).first()
    : page.locator(`${SEL.tile}:has([data-media-id="${mediaId}"])`).first();

export async function scrollGridTo(page, y) {
  return page.evaluate((targetY) => {
    const findScroller = () => {
      const explicit = document.querySelector(".cdk-virtual-scrollable.page-container") || document.querySelector(".cdk-virtual-scrollable");
      if (explicit && explicit.scrollHeight > explicit.clientHeight + 10) return explicit;
      const tile = document.querySelector("flow-grid-tile-container");
      for (let el = tile?.parentElement; el; el = el.parentElement) {
        if (el.scrollHeight > el.clientHeight + 20) {
          const oy = getComputedStyle(el).overflowY;
          if (oy === "auto" || oy === "scroll" || el === document.scrollingElement) return el;
        }
      }
      return explicit || document.scrollingElement || document.documentElement;
    };
    const el = findScroller();
    if (!el) return { scrollTop: 0, scrollHeight: 0, clientHeight: 0 };
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    el.scrollTop = Math.max(0, Math.min(targetY, maxTop));
    el.dispatchEvent(new Event("scroll", { bubbles: true }));
    return { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
  }, y);
}

export async function scrollGridTop(page) {
  await scrollGridTo(page, 0).catch(() => {});
  await sleep(300);
}

// Collects tiles across the entire virtualized CDK scroll grid (used when resuming or scanning 50+ clip projects).
export async function readAllTiles(page) {
  const byId = new Map();
  const extras = [];
  let info = await scrollGridTo(page, 0);
  await sleep(350);
  for (let step = 0; step < 120; step++) {
    const slice = await readTiles(page);
    for (const t of slice) {
      if (t.mediaId) {
        if (!byId.has(t.mediaId)) byId.set(t.mediaId, t);
      } else {
        extras.push(t);
      }
    }
    if (info.scrollTop + info.clientHeight >= info.scrollHeight - 4) break;
    const nextY = info.scrollTop + Math.max(300, Math.round(info.clientHeight * 0.65));
    const prevTop = info.scrollTop;
    info = await scrollGridTo(page, nextY);
    if (info.scrollTop <= prevTop) break;
    await sleep(350);
  }
  await scrollGridTop(page);
  return [...byId.values(), ...extras];
}

// Finds a mounted tile in the current DOM slice by stable data-media-id, fresh /asb/ token,
// or permanent .prompt-text inside its parent .batch-container (immune to /asb/ signed-URL rotation).
async function matchMountedTile(page, { mediaId = null, prompt = null }) {
  const normPrompt = prompt ? normalize(prompt) : null;
  const tag = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const matched = await page.evaluate(
    ({ tileSel, mediaId, normPrompt, tag }) => {
      const tiles = [...document.querySelectorAll(tileSel)];
      for (const t of tiles) t.removeAttribute("data-flow-agent-target");
      const pick = (el) => {
        el.setAttribute("data-flow-agent-target", tag);
        return true;
      };
      if (mediaId && !mediaId.startsWith("asb:")) {
        const hit = tiles.find((t) => t.querySelector(`[data-media-id="${CSS.escape(mediaId)}"]`));
        if (hit) return pick(hit);
      }
      if (mediaId && mediaId.startsWith("asb:")) {
        const tok = mediaId.slice(4);
        const hit = tiles.find((t) => [...t.querySelectorAll("[src]")].some((el) => (el.getAttribute("src") || "").includes(`/asb/${tok}`)));
        if (hit) return pick(hit);
      }
      if (normPrompt) {
        const head = normPrompt.slice(0, 140);
        const tail = normPrompt.slice(-80);
        const hit = tiles.find((t) => {
          const bc = t.closest(".batch-container, .virtual-item-container");
          const pt = bc?.querySelector(".prompt-text")?.textContent?.replace(/\s+/g, " ").trim() || "";
          if (!pt) return false;
          if (pt === normPrompt) return true;
          return pt.length >= 140 && pt.startsWith(head) && pt.endsWith(tail);
        });
        if (hit) return pick(hit);
      }
      return false;
    },
    { tileSel: SEL.tile, mediaId, normPrompt, tag },
  );
  return matched ? page.locator(`${SEL.tile}[data-flow-agent-target="${tag}"]`).first() : null;
}

// For large projects (50+ clips in CDK virtual scroll), scrolls the grid container until the target tile is mounted in DOM.
async function locateTile(page, mediaId, { prompt = null } = {}) {
  const firstHit = await matchMountedTile(page, { mediaId, prompt });
  if (firstHit) return firstHit;

  const getCur = () =>
    page
      .evaluate(() => {
        const el =
          document.querySelector(".cdk-virtual-scrollable.page-container") ||
          document.querySelector(".cdk-virtual-scrollable") ||
          document.scrollingElement ||
          document.documentElement;
        return el ? { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight } : { scrollTop: 0, scrollHeight: 0, clientHeight: 0 };
      })
      .catch(() => ({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 }));

  const stepSize = (ch) => Math.max(280, Math.round((ch || 800) * 0.55));

  const check = async () => {
    await sleep(300);
    return matchMountedTile(page, { mediaId, prompt });
  };

  const scanDir = async (startY, dir, maxSteps) => {
    let info = await scrollGridTo(page, startY);
    let hit = await check();
    if (hit) return hit;
    const delta = stepSize(info.clientHeight) * dir;
    for (let step = 0; step < maxSteps; step++) {
      if (dir > 0 && info.scrollTop + info.clientHeight >= info.scrollHeight - 4) break;
      if (dir < 0 && info.scrollTop <= 0) break;
      const prevTop = info.scrollTop;
      info = await scrollGridTo(page, info.scrollTop + delta);
      hit = await check();
      if (hit) return hit;
      if (info.scrollTop === prevTop) break;
    }
    return null;
  };

  const cur = await getCur();
  // When downloading 01->73 in a newest-first Flow grid, the next shot sits directly ABOVE current scrollTop!
  if (cur.scrollTop > 0) {
    const up = await scanDir(Math.max(0, cur.scrollTop - stepSize(cur.clientHeight)), -1, 5);
    if (up) return up;
  }
  const down = await scanDir(cur.scrollTop, 1, 140);
  if (down) return down;
  if (cur.scrollTop > 0) {
    const fromTop = await scanDir(0, 1, 140);
    if (fromTop) return fromTop;
  }
  throw new Error(`Tile ${String(mediaId || prompt || "unknown").slice(0, 32)}… was not found after scrolling the project grid.`);
}

async function centerTile(page, tile) {
  await tile.evaluate((el) => el.scrollIntoView({ block: "center", inline: "nearest" })).catch(() => tile.scrollIntoViewIfNeeded());
  await sleep(250);
}

async function hover(page, tile) {
  await centerTile(page, tile);
  const box = await tile.boundingBox();
  if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 5 });
  await pause(500, 800);
}

// Waits until no tile shows a progress percentage (twice in a row), or the timeout.
export async function settle(page, { timeoutMs = 8 * 60_000, minMs = 8000, onTick } = {}) {
  await sleep(minMs);
  const end = Date.now() + timeoutMs;
  let quiet = 0;
  while (Date.now() < end) {
    const tiles = await readTiles(page);
    const busy = tiles.filter((t) => t.progress).length;
    onTick?.(busy, tiles);
    quiet = busy === 0 ? quiet + 1 : 0;
    if (quiet >= 2) return true;
    await sleep(4000);
  }
  return false;
}

// Reads a finished tile's full prompt through "Reuse prompt", then clears the composer again.
export async function readTilePrompt(page, mediaId) {
  const tile = await locateTile(page, mediaId);
  await hover(page, tile);
  await tile.getByRole("button", { name: SEL.reusePrompt }).first().click();
  await pause(700, 1000);
  const text = normalize(await page.locator(SEL.composer).innerText());
  await clearComposer(page);
  await pause(200, 400);
  return text;
}

// Sends Chrome's downloads to `dir` for this session (Flow Chrome profile only).
export async function routeDownloads(browser, dir) {
  const cdp = browser._flowDownloadCdp ?? (await browser.newBrowserCDPSession());
  browser._flowDownloadCdp = cdp;
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dir, eventsEnabled: true });
}

const finished = (dir) => readdirSync(dir).filter((f) => !/\.(crdownload|tmp)$/i.test(f));

// Flow names downloads <title>_<first 8 chars of the media id>[_2K|_4K|_1080p|_upscaled].<ext>.
// Checking both parts means a late upscale can never be saved as another item or wrong size.
export function isDownloadOf(file, mediaId, size) {
  const want = String(size || "1K").toUpperCase();
  const shortId = mediaId.slice(0, 8).toLowerCase();
  const lower = file.toLowerCase();
  if (!lower.includes(shortId)) return false;

  const m = file.match(/_([0-9a-f]{8})(?:_([0-9]+k|[0-9]+p|upscaled))?(?: ?\(\d+\))?\.[a-z0-9]+$/i);
  if (!m) {
    // Video fallback: if Flow omits underscore before mediaId or uses another separator, match shortId + tag.
    if (want === "1080P") return /1080p|upscal/i.test(file) && /\.(mp4|webm|mov)$/i.test(file);
    if (want === "4K") return /4k/i.test(file);
    if (want === "720P" || want === "ORIGINAL") return !/1080p|4k|upscal/i.test(file) && /\.(mp4|webm|mov)$/i.test(file);
    return false;
  }
  if (m[1].toLowerCase() !== shortId) return false;
  const tag = (m[2] ?? "").toUpperCase();
  if (want === "1K" || want === "ORIGINAL") return tag === "" || tag === "1K" || tag === "720P";
  if (want === "720P") return tag === "" || tag === "720P";
  if (want === "1080P") return tag === "1080P" || tag === "UPSCALED";
  return tag === want;
}

export class UpscaleError extends Error {}

async function closeMenus(page) {
  for (let i = 0; i < 3 && (await page.getByRole("menuitem").first().isVisible().catch(() => false)); i++) {
    await dismiss(page);
    await pause(300, 500);
  }
}

export const isUpscaleSize = (size, mediaKind = "img") => {
  const s = String(size || "").toUpperCase();
  if (mediaKind === "video") return s === "1080P" || s === "4K";
  return s === "2K" || s === "4K";
};

// Right-click -> Download -> size (images: 1K/2K/4K; videos: 720p/Original/1080p/4K).
// Waits until this exact media has arrived in `inbox`, or Flow reports upscale failure.
export async function downloadTile(page, mediaId, inbox, { size = "1K", mediaKind = "img", prompt = null, onWait } = {}) {
  const normSize = String(size || (mediaKind === "video" ? "720P" : "1K")).toUpperCase();
  const upscale = isUpscaleSize(normSize, mediaKind);
  const isAsb = String(mediaId || "").startsWith("asb:");
  const before = new Set(finished(inbox));
  let capturedUuid8 = null;
  const onReq = (req) => {
    const m = req.url().match(/flow-content\.google\/(?:video|image)\/([0-9a-f]{8})-[0-9a-f-]{27}/i);
    if (m) capturedUuid8 = m[1].toLowerCase();
  };
  page.on("request", onReq);

  const arrived = () =>
    finished(inbox).find((f) => {
      if (statSync(join(inbox, f)).size <= 0) return false;
      if (capturedUuid8) {
        return f.toLowerCase().includes(capturedUuid8) && (mediaKind === "video" ? /\.(mp4|webm|mov|gif)$/i.test(f) : true);
      }
      if (isAsb) return !before.has(f) && (mediaKind === "video" ? /\.(mp4|webm|mov|gif)$/i.test(f) : true);
      return isDownloadOf(f, mediaId, normSize);
    });
  const early = isAsb ? null : arrived(); // a slow upscale from an earlier try may have landed meanwhile
  if (early) {
    page.off("request", onReq);
    return join(inbox, early);
  }

  // An old "Upscaling failed!" message must not be mistaken for this download's result.
  const failure = page.locator(SEL.snackbar).filter({ hasText: SEL.upscaleFailed });
  await failure.first().waitFor({ state: "hidden", timeout: 10_000 }).catch(() => {});

  const tile = await locateTile(page, mediaId, { prompt });
  // For videos, avoid long hover before right-click so Flow does not auto-stream a preview video competing for bandwidth.
  if (mediaKind === "video") await centerTile(page, tile);
  else await hover(page, tile);
  await tile.click({ button: "right" });
  const item = page.getByRole("menuitem", { name: SEL.downloadItem });
  const sizeRe = SEL.sizeItem[normSize] ?? new RegExp(`^\\s*${esc(normSize)}`, "i");
  const sizeItem = page.getByRole("menuitem", { name: sizeRe }).first();
  const offered = async () => (await page.getByRole("menuitem").allInnerTexts().catch(() => [])).map(normalize).join(" | ") || "nothing";
  try {
    await item.waitFor({ state: "visible", timeout: 5000 }).catch(async () => {
      throw new Error(`Tile menu has no Download item (offered: ${await offered()})`);
    });
    await item.hover();
    const hasSubmenu = await sizeItem
      .waitFor({ state: "visible", timeout: 2500 })
      .then(() => true)
      .catch(async () => {
        await item.click();
        return sizeItem
          .waitFor({ state: "visible", timeout: 2500 })
          .then(() => true)
          .catch(() => false);
      });
    if (hasSubmenu) {
      await sizeItem.click();
    } else if (upscale) {
      throw new Error(`Download menu has no ${normSize} option (offered: ${await offered()})`);
    }
    // If !hasSubmenu && !upscale, clicking Download directly triggers the original/720p download.
  } catch (e) {
    page.off("request", onReq);
    await closeMenus(page);
    throw e;
  }

  const start = Date.now();
  const limit = upscale
    ? mediaKind === "video"
      ? 25 * 60_000
      : 5 * 60_000
    : mediaKind === "video"
      ? 15 * 60_000
      : 90_000;
  let nextTick = mediaKind === "video" ? 30_000 : 15_000;
  let lastSize = 0, stable = 0;
  try {
    while (Date.now() - start < limit) {
      await sleep(500);
      const f = arrived();
      if (f) {
        // Chrome may still be finishing the file: take it only once its size has stopped changing.
        const bytes = statSync(join(inbox, f)).size;
        stable = bytes === lastSize ? stable + 1 : 0;
        lastSize = bytes;
        if (stable >= 2) return join(inbox, f);
        continue;
      }
      if (upscale && (await failure.first().isVisible().catch(() => false))) throw new UpscaleError(`Flow could not upscale to ${normSize}`);
      if (Date.now() - start >= nextTick) {
        onWait?.(Math.round((Date.now() - start) / 1000));
        nextTick += mediaKind === "video" ? 30_000 : 15_000;
      }
    }
    if (upscale) throw new UpscaleError(`The ${normSize} upscale did not arrive within ${limit / 60_000} min`);
    throw new Error(`Download did not arrive within ${Math.round(limit / 1000)} s.`);
  } finally {
    page.off("request", onReq);
  }
}

export async function reload(page) {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForComposer(page).catch(() => {});
  await pause(3000, 4500);
}

// Snapshot used by `inspect` when the UI changes.
export async function describePage(page) {
  return page.evaluate(() => {
    const label = (e) => (e.getAttribute("aria-label") || e.innerText || "").replace(/\s+/g, " ").trim().slice(0, 80);
    return {
      url: location.href,
      buttons: [...document.querySelectorAll("button,[role=button]")].map(label).filter(Boolean).slice(0, 120),
      radios: [...document.querySelectorAll("[role=radio]")].map((r) => `${label(r)}=${r.getAttribute("aria-checked")}`),
      menuitems: [...document.querySelectorAll("[role=menuitem]")].map(label),
      textboxes: [...document.querySelectorAll("[role=textbox],textarea")].map((e) => e.getAttribute("aria-label") || e.tagName),
      tiles: document.querySelectorAll("flow-grid-tile-container").length,
      media: document.querySelectorAll("img[data-media-id],video[data-media-id]").length,
    };
  });
}
