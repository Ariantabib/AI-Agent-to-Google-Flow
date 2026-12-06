// The batch loop. Rules (see SKILL.md): paste prompts, submit one batch, wait for the whole batch,
// verify/download it, then the next batch. Supports Image (Nano Banana) and Video (Omni 1.2 Flash / Veo),
// plus a 3-stage video workflow: `generate` (no download) -> `collect --size 720p --out-dir ...` -> `upscale --size 1080p --out-dir ...`.
import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { extname, join } from "node:path";
import { log } from "./log.mjs";
import { writeGallery } from "./gallery.mjs";
import {
  UpscaleError,
  downloadTile,
  ensureSettings,
  isUpscaleSize,
  normalize,
  pause,
  readAllTiles,
  readCredits,
  readTilePrompt,
  readTiles,
  reload,
  routeDownloads,
  scrollGridTop,
  settle,
  submitPrompt,
} from "./ui.mjs";

// Word-bigram Dice similarity, used only when Flow returns a prompt that is not byte-identical.
function dice(a, b) {
  const grams = (s) => {
    const w = s.toLowerCase().split(/\s+/);
    const m = new Map();
    for (let i = 0; i < w.length - 1; i++) m.set(`${w[i]} ${w[i + 1]}`, (m.get(`${w[i]} ${w[i + 1]}`) ?? 0) + 1);
    return m;
  };
  const A = grams(a), B = grams(b);
  let inter = 0, total = 0;
  for (const [g, n] of A) inter += Math.min(n, B.get(g) ?? 0), (total += n);
  for (const n of B.values()) total += n;
  return total ? (2 * inter) / total : 0;
}

function matchItem(text, items, manifest) {
  const open = items.filter((it) => !["done", "rendered"].includes(manifest.items[it.id].status));
  const rank = (it) => (manifest.items[it.id].status === "submitted" ? 0 : 1);
  const exact = open.filter((it) => normalize(it.prompt) === text).sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
  if (exact.length) return exact[0];
  const scored = open.map((it) => ({ it, s: dice(normalize(it.prompt), text) })).sort((a, b) => b.s - a.s);
  return scored[0] && scored[0].s >= 0.92 ? scored[0].it : null;
}

const UPSCALE_GIVE_UP = 2;
const UPSCALE_TRIES = 3;

const baseSizeFor = (mediaKind) => (mediaKind === "video" ? "720P" : "1K");

async function downloadUpscaled(page, mediaId, inbox, size, mediaKind, prompt = null) {
  for (let n = 1; ; n++) {
    try {
      log(`  ${size} upscale${n > 1 ? ` (try ${n}/${UPSCALE_TRIES})` : ""}…`);
      return await downloadTile(page, mediaId, inbox, { size, mediaKind, prompt, onWait: (s) => log(`  still upscaling (${s}s)`) });
    } catch (e) {
      if (!(e instanceof UpscaleError) || n >= UPSCALE_TRIES) throw e;
      log(`  ${e.message}; trying again shortly`);
      await pause(20_000, 30_000);
    }
  }
}

export function buildDestinationPath(file, destDir, it, size, mediaKind, separateDir = false) {
  const norm = String(size || baseSizeFor(mediaKind)).toUpperCase();
  const isBase = !isUpscaleSize(norm, mediaKind);
  const suffix = separateDir || isBase ? "" : `-${norm.toLowerCase()}`;
  const defaultExt = mediaKind === "video" ? ".mp4" : ".jpg";
  return join(destDir, `${it.id}-${it.name}${suffix}${extname(file).toLowerCase() || defaultExt}`);
}

function store(file, destDir, it, size, mediaKind, separateDir = false) {
  mkdirSync(destDir, { recursive: true });
  const dest = buildDestinationPath(file, destDir, it, size, mediaKind, separateDir);
  if (existsSync(dest)) renameSync(dest, `${dest}.old`);
  renameSync(file, dest);
  return dest;
}

async function save(page, mediaId, it, { destDir, separateDir, inbox, size, mediaKind, health }) {
  const norm = String(size || baseSizeFor(mediaKind)).toUpperCase();
  const wantUpscale = isUpscaleSize(norm, mediaKind);
  if (wantUpscale && health.bad < UPSCALE_GIVE_UP) {
    try {
      const file = await downloadUpscaled(page, mediaId, inbox, norm, mediaKind, it.prompt);
      health.bad = 0;
      return { file: store(file, destDir, it, norm, mediaKind, separateDir), size: norm, error: null };
    } catch (e) {
      if (!(e instanceof UpscaleError)) throw e;
      health.bad++;
      const fb = baseSizeFor(mediaKind);
      log(`  ${e.message}; saving the ${fb} original instead`);
      if (health.bad >= UPSCALE_GIVE_UP) log(`  upscaling keeps failing; the rest is saved at ${fb}. Run \`upscale\` later.`);
    }
  }
  const fb = baseSizeFor(mediaKind);
  const file = await downloadTile(page, mediaId, inbox, {
    size: fb,
    mediaKind,
    prompt: it.prompt,
    onWait: (s) => log(`  still downloading ${fb} (${s}s)`),
  });
  return { file: store(file, destDir, it, fb, mediaKind, separateDir), size: fb, error: wantUpscale ? `${norm} upscale failed` : null };
}

function cleanInbox(inbox) {
  try {
    for (const f of readdirSync(inbox)) if (statSync(join(inbox, f)).size === 0) unlinkSync(join(inbox, f));
    rmdirSync(inbox);
  } catch {
    // leftovers stay for inspection
  }
}

function hasSizeSaved(st, normSize, mediaKind) {
  if (st.filesBySize?.[normSize] && existsSync(st.filesBySize[normSize])) return true;
  if (st.status === "done" && String(st.size ?? baseSizeFor(mediaKind)).toUpperCase() === normSize) return true;
  return false;
}

const notUpscaled = (items, manifest, size, mediaKind = "img") => {
  const norm = String(size || baseSizeFor(mediaKind)).toUpperCase();
  return items.filter((it) => {
    const st = manifest.items[it.id];
    const id = st.mediaId || st.renderedId;
    return Boolean(id) && ["done", "rendered"].includes(st.status) && !hasSizeSaved(st, norm, mediaKind);
  });
};

// Stage C: Downloads already-rendered/done items again at 2K/4K (images) or 1080p/4K (videos), one by one.
// Supports --out-dir so 1080p files land in a separate folder from 720p originals.
export async function upscaleRun({ browser, page, items, manifest, runDir, outDir = null, size, mode = "image" }) {
  const mediaKind = mode === "video" ? "video" : "img";
  const normSize = String(size).toUpperCase();
  const destDir = outDir || runDir;
  const separateDir = Boolean(outDir && outDir !== runDir);
  mkdirSync(destDir, { recursive: true });
  const inbox = join(runDir, ".inbox");
  mkdirSync(inbox, { recursive: true });
  await routeDownloads(browser, inbox);
  const failed = [];
  let saved = 0, bad = 0, stopped = null;
  for (const it of notUpscaled(items, manifest, normSize, mediaKind)) {
    const st = manifest.items[it.id];
    const mediaId = st.mediaId || st.renderedId;
    log(`${it.id}-${it.name}`);
    try {
      const file = await downloadUpscaled(page, mediaId, inbox, normSize, mediaKind, it.prompt);
      const stored = store(file, destDir, it, normSize, mediaKind, separateDir);
      st.filesBySize = { ...(st.filesBySize ?? {}), [normSize]: stored };
      Object.assign(st, { status: "done", mediaId, renderedId: null, file: stored, size: normSize, error: null });
      manifest.save();
      saved++;
      bad = 0;
      log(`  saved ${it.id}-${it.name} (${normSize}) -> ${stored}`);
    } catch (e) {
      failed.push(it.id);
      log(`  failed: ${e.message}`);
      await reload(page).catch(() => {});
      await routeDownloads(browser, inbox).catch(() => {});
      if (++bad >= UPSCALE_GIVE_UP) {
        stopped = `Stopped: ${bad} items in a row failed. Try again later.`;
        break;
      }
    }
    await pause(1500, 3000);
  }
  cleanInbox(inbox);
  return { saved, failed, notUpscaled: notUpscaled(items, manifest, normSize, mediaKind).map((it) => it.id), stopped };
}

// Matches newly rendered tiles in Flow to items via "Reuse prompt" WITHOUT downloading yet (Stage A).
export async function verifyRendered(page, { items, manifest, mediaKind = "img", scanAll = false }) {
  const ignore = new Set(manifest.ignoreByProject?.[manifest.project] ?? []);
  const mapped = new Set();
  for (const s of Object.values(manifest.items)) {
    if (s.mediaId) mapped.add(s.mediaId);
    if (s.renderedId) mapped.add(s.renderedId);
  }
  if (!scanAll) await scrollGridTop(page);
  const allTiles = scanAll ? await readAllTiles(page) : await readTiles(page);
  const tiles = allTiles.filter((t) => t.mediaId && t.kind === mediaKind && !ignore.has(t.mediaId) && !mapped.has(t.mediaId));
  let matched = 0;
  for (const t of tiles) {
    let text = t.promptText;
    if (!text) {
      try {
        text = await readTilePrompt(page, t.mediaId);
      } catch (e) {
        log(`  could not read prompt of "${t.title ?? t.mediaId}": ${e.message}`);
        continue;
      }
    }
    const it = matchItem(text, items, manifest);
    if (!it) {
      ignore.add(t.mediaId);
      continue;
    }
    const st = manifest.items[it.id];
    Object.assign(st, { status: "rendered", mediaId: t.mediaId, renderedId: t.mediaId, title: t.title, error: null });
    mapped.add(t.mediaId);
    matched++;
    log(`  verified rendered ${it.id}-${it.name}`);
    manifest.save();
    await pause(500, 900);
  }
  manifest.ignoreByProject = { ...(manifest.ignoreByProject ?? {}), [manifest.project]: [...ignore] };
  manifest.save();
  return matched;
}

// Downloads every finished tile belonging to this run that has not yet been downloaded at `size`.
// If items were already verified in Stage A (`status === "rendered"` with `mediaId`), downloads them cleanly in item order!
export async function collect(page, { browser = null, items, manifest, runDir, outDir = null, inbox, size = "1K", mediaKind = "img", health = { bad: 0 } }) {
  const normSize = String(size || baseSizeFor(mediaKind)).toUpperCase();
  const destDir = outDir || runDir;
  const separateDir = Boolean(outDir && outDir !== runDir);
  mkdirSync(destDir, { recursive: true });
  let saved = 0;

  // 1. Download items already matched to a mediaId (e.g., from Stage A `generate` or prior download failure)
  const preMatched = items.filter((it) => {
    const st = manifest.items[it.id];
    const id = st.renderedId || st.mediaId;
    if (!id) return false;
    if (st.status === "rendered") return true;
    return Boolean(outDir) && st.status === "done" && !hasSizeSaved(st, normSize, mediaKind);
  });

  for (const it of preMatched) {
    const st = manifest.items[it.id];
    const mediaId = st.renderedId || st.mediaId;
    try {
      const got = await save(page, mediaId, it, { destDir, separateDir, inbox, size: normSize, mediaKind, health });
      st.filesBySize = { ...(st.filesBySize ?? {}), [got.size]: got.file };
      Object.assign(st, { status: "done", mediaId, renderedId: null, ...got });
      saved++;
      log(`  saved ${it.id}-${it.name} (${got.size})`);
    } catch (e) {
      Object.assign(st, { status: "rendered", mediaId, renderedId: mediaId, error: e.message });
      log(`  download failed for ${it.id}: ${e.message} (reloading Flow to cancel any in-flight fetch)`);
      await reload(page).catch(() => {});
      if (browser) await routeDownloads(browser, inbox).catch(() => {});
    }
    manifest.save();
    await pause(900, 1600);
  }

  // 2. Scan any remaining unmatched tiles in Flow via "Reuse prompt"
  const ignore = new Set(manifest.ignoreByProject?.[manifest.project] ?? []);
  const mapped = new Set();
  for (const s of Object.values(manifest.items)) {
    if (s.mediaId) mapped.add(s.mediaId);
    if (s.renderedId) mapped.add(s.renderedId);
  }
  const needMore = items.some((it) => !["done", "rendered"].includes(manifest.items[it.id].status));
  const tiles = needMore
    ? (await readAllTiles(page)).filter((t) => t.mediaId && t.kind === mediaKind && !ignore.has(t.mediaId) && !mapped.has(t.mediaId))
    : [];
  for (const t of tiles) {
    let text;
    try {
      text = await readTilePrompt(page, t.mediaId);
    } catch (e) {
      log(`  could not read the prompt of "${t.title ?? t.mediaId}": ${e.message}`);
      continue;
    }
    const it = matchItem(text, items, manifest);
    if (!it) {
      ignore.add(t.mediaId);
      continue;
    }
    const st = manifest.items[it.id];
    try {
      const got = await save(page, t.mediaId, it, { destDir, separateDir, inbox, size: normSize, mediaKind, health });
      st.filesBySize = { ...(st.filesBySize ?? {}), [got.size]: got.file };
      Object.assign(st, { status: "done", mediaId: t.mediaId, renderedId: null, title: t.title, ...got });
      saved++;
      log(`  saved ${it.id}-${it.name} (${got.size})`);
    } catch (e) {
      Object.assign(st, { status: "rendered", mediaId: t.mediaId, renderedId: t.mediaId, title: t.title, error: e.message });
      log(`  download failed for ${it.id}: ${e.message}`);
    }
    manifest.save();
    await pause(900, 1600);
  }
  manifest.ignoreByProject = { ...(manifest.ignoreByProject ?? {}), [manifest.project]: [...ignore] };
  manifest.save();
  return saved;
}

export async function run({
  browser,
  page,
  items,
  manifest,
  runDir,
  outDir = null,
  config,
  maxBatches = Infinity,
  submit = true,
  download = true,
  batchWaitMs = null,
}) {
  const mode = config.mode === "video" ? "video" : "image";
  const mediaKind = mode === "video" ? "video" : "img";
  const downloadSize = String(config.downloadSize || baseSizeFor(mediaKind)).toUpperCase();
  const inbox = join(runDir, ".inbox");
  if (download) {
    mkdirSync(inbox, { recursive: true });
    await routeDownloads(browser, inbox);
  }
  const into = { browser, items, manifest, runDir, outDir, inbox, size: downloadSize, mediaKind, health: { bad: 0 } };
  const rendered = (it) => manifest.items[it.id].status === "rendered";

  manifest.project = page.url().match(/^https:\/\/[^/]+\/project\/[0-9a-f-]{36}/)?.[0] ?? page.url();
  manifest.mode = mode;
  manifest.ignoreByProject ??= {};
  if (!manifest.ignoreByProject[manifest.project]) {
    const before = (await readTiles(page)).map((t) => t.mediaId).filter(Boolean);
    const ours = new Set();
    for (const s of Object.values(manifest.items)) {
      if (s.mediaId) ours.add(s.mediaId);
      if (s.renderedId) ours.add(s.renderedId);
    }
    manifest.ignoreByProject[manifest.project] = before.filter((id) => !ours.has(id));
    log(`project ${manifest.project} (${before.length} existing item(s) left untouched)`);
  }
  manifest.save();

  let creditsBefore = null;
  if (mode === "video" && submit) {
    creditsBefore = (await readCredits(page).catch(() => ({ credits: null }))).credits;
    if (creditsBefore !== null) log(`credits before run: ${creditsBefore}`);
  }

  // Resume check: recover anything already finished in Flow from an earlier session
  if (download) {
    const resumed = await collect(page, into);
    if (resumed) log(`recovered ${resumed} finished ${mediaKind === "video" ? "video(s)" : "image(s)"} from an earlier session`);
  } else {
    const verified = await verifyRendered(page, { items, manifest, mediaKind, scanAll: true });
    if (verified) log(`verified ${verified} already-rendered ${mediaKind === "video" ? "video(s)" : "image(s)"} in Flow`);
  }

  let batches = 0, badStreak = 0, submitErrors = 0, stopped = null;
  while (submit && batches < maxBatches) {
    const queue = items
      .filter((it) => manifest.items[it.id].status !== "done" && !rendered(it) && manifest.items[it.id].attempts < config.maxAttempts)
      .sort((a, b) => manifest.items[a.id].attempts - manifest.items[b.id].attempts || a.id.localeCompare(b.id));
    if (!queue.length) break;
    const batch = queue.slice(0, config.batchSize);
    batches++;
    log(`batch ${batches}: ${batch.map((it) => it.id).join(", ")} (${queue.length - batch.length} more after this)`);

    const settings = await ensureSettings(page, config);
    log(`composer: ${settings}`);

    for (const it of batch) {
      const st = manifest.items[it.id];
      st.attempts++;
      try {
        await submitPrompt(page, it.prompt);
        st.status = "submitted";
        st.error = null;
        submitErrors = 0;
        log(`  submitted ${it.id}-${it.name}`);
      } catch (e) {
        st.status = "failed";
        st.error = e.message;
        submitErrors++;
        log(`  submit failed for ${it.id}: ${e.message}`);
        if (submitErrors >= 3) {
          stopped = "Flow stopped accepting prompts (3 errors in a row). Run `inspect` to check for UI changes.";
          break;
        }
      }
      manifest.save();
      await pause(2000, 3500);
    }
    if (stopped) break;

    const minWaitMs = batchWaitMs ?? (!download && mode === "video" ? 45_000 : 8000);
    log(`  waiting for Flow to finish the batch (min ${Math.round(minWaitMs / 1000)}s)…`);
    const settleTimeoutMs = mode === "video" ? 12 * 60_000 : 8 * 60_000;
    const ok = await settle(page, { minMs: minWaitMs, timeoutMs: settleTimeoutMs, onTick: (busy) => busy && log(`  ${busy} still rendering`) });
    if (!ok) log(`  some tiles were still rendering after ${settleTimeoutMs / 60_000} min; checking what is ready`);

    let tiles = await readTiles(page);
    let failedTiles = tiles.filter((t) => t.failed).length;
    let unusual = tiles.some((t) => t.unusual);

    if (download) {
      await collect(page, into);
      if (batch.some(rendered)) {
        log("  some downloads failed; refreshing Flow and trying those downloads once more");
        await reload(page);
        await collect(page, into);
      }
    } else {
      await verifyRendered(page, { items, manifest, mediaKind });
      const missingInBatch = batch.filter((it) => !["done", "rendered"].includes(manifest.items[it.id].status));
      if (failedTiles || missingInBatch.length) {
        log(`  refreshing Flow tab (${failedTiles} failed tile(s), ${missingInBatch.length} unverified in batch)${unusual ? ' ["unusual activity"]' : ""}…`);
        await reload(page);
        await pause(unusual ? 60_000 : 12_000, unusual ? 90_000 : 18_000);
        // Re-check after reload across full grid so nothing that finished late gets duplicated!
        await verifyRendered(page, { items, manifest, mediaKind, scanAll: true });
        tiles = await readTiles(page);
        failedTiles = tiles.filter((t) => t.failed).length;
        unusual = unusual || tiles.some((t) => t.unusual);
      }
    }

    const undownloaded = download ? batch.filter(rendered) : [];
    const failed = batch.filter((it) => manifest.items[it.id].status !== "done" && !rendered(it));
    for (const it of failed) {
      const st = manifest.items[it.id];
      st.status = "failed";
      st.error ??= unusual ? "Flow reported unusual activity" : "generation failed";
    }
    manifest.save();
    const okCount = batch.length - failed.length - undownloaded.length;
    log(`  batch ${batches}: ${okCount}/${batch.length} ${download ? "saved" : "rendered"}${failed.length ? `, failed: ${failed.map((i) => i.id).join(", ")}` : ""}`);

    if (download && undownloaded.length) {
      stopped = `Could not download ${undownloaded.map((i) => i.id).join(", ")} (they exist in Flow). Run \`collect\` to retry without generating again.`;
      break;
    }
    if (download && (failedTiles || failed.length)) {
      log(`  refreshing Flow${unusual ? ' (it reported "unusual activity")' : ""}; failed prompts go into a later batch`);
      await reload(page);
      await pause(unusual ? 60_000 : 20_000, unusual ? 90_000 : 30_000);
    }
    badStreak = failed.length * 2 >= batch.length ? badStreak + 1 : 0;
    if (badStreak >= 2) {
      stopped = "Two batches in a row mostly failed. Pausing so a human can check the Flow window and the account.";
      break;
    }
    const remaining = items.some((it) => manifest.items[it.id].status !== "done" && !rendered(it) && manifest.items[it.id].attempts < config.maxAttempts);
    if (remaining && batches < maxBatches) await pause(download ? 8000 : 4000, download ? 15000 : 7000);
  }
  if (download) cleanInbox(inbox);

  let creditsAfter = null;
  if (mode === "video" && submit) {
    creditsAfter = (await readCredits(page).catch(() => ({ credits: null }))).credits;
    if (creditsAfter !== null) log(`credits after run: ${creditsAfter}`);
  }

  const gallery = writeGallery(runDir, items, manifest, { title: config.topic || (mode === "video" ? "Flow videos" : "Flow images"), aspectRatio: config.aspectRatio });
  const done = items.filter((it) => manifest.items[it.id].status === "done");
  const renderedList = items.filter(rendered);
  const notDone = items.filter((it) => manifest.items[it.id].status !== "done" && !rendered(it));
  return {
    runDir,
    outDir: outDir || runDir,
    mode,
    download,
    project: manifest.project,
    total: items.length,
    done: done.length,
    rendered: renderedList.length,
    files: done.map((it) => manifest.items[it.id].file),
    mediaIds: [...done, ...renderedList].map((it) => manifest.items[it.id].mediaId || manifest.items[it.id].renderedId),
    failed: notDone.filter((it) => manifest.items[it.id].attempts >= config.maxAttempts).map((it) => it.id),
    pending: notDone.filter((it) => manifest.items[it.id].attempts < config.maxAttempts).map((it) => it.id),
    undownloaded: renderedList.map((it) => it.id),
    notUpscaled: isUpscaleSize(downloadSize, mediaKind) ? notUpscaled(items, manifest, downloadSize, mediaKind).map((it) => it.id) : [],
    creditsBefore,
    creditsAfter,
    creditsSpent: creditsBefore !== null && creditsAfter !== null ? creditsBefore - creditsAfter : null,
    batches,
    gallery,
    stopped,
  };
}
