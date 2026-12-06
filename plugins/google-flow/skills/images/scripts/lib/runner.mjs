// The batch loop. Rules (see SKILL.md): paste prompts, submit one batch, wait for the whole batch,
// download all of it, then the next batch. Supports both Image (Nano Banana) and Video (Omni 1.2 Flash / Veo).
// Failed generations are refreshed away and resubmitted in a later batch. If two batches in a row mostly fail, stop.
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
  readCredits,
  readTilePrompt,
  readTiles,
  reload,
  routeDownloads,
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

async function downloadUpscaled(page, mediaId, inbox, size, mediaKind) {
  for (let n = 1; ; n++) {
    try {
      log(`  ${size} upscale${n > 1 ? ` (try ${n}/${UPSCALE_TRIES})` : ""}…`);
      return await downloadTile(page, mediaId, inbox, { size, mediaKind, onWait: (s) => log(`  still upscaling (${s}s)`) });
    } catch (e) {
      if (!(e instanceof UpscaleError) || n >= UPSCALE_TRIES) throw e;
      log(`  ${e.message}; trying again shortly`);
      await pause(20_000, 30_000);
    }
  }
}

function store(file, runDir, it, size, mediaKind) {
  const norm = String(size || baseSizeFor(mediaKind)).toUpperCase();
  const isBase = !isUpscaleSize(norm, mediaKind);
  const suffix = isBase ? "" : `-${norm.toLowerCase()}`;
  const defaultExt = mediaKind === "video" ? ".mp4" : ".jpg";
  const dest = join(runDir, `${it.id}-${it.name}${suffix}${extname(file).toLowerCase() || defaultExt}`);
  if (existsSync(dest)) renameSync(dest, `${dest}.old`);
  renameSync(file, dest);
  return dest;
}

// Saves at the wanted size. If Flow cannot upscale, the original/base size is saved instead (and reported),
// so a finished image or video is never thrown away and regenerated.
async function save(page, mediaId, it, { runDir, inbox, size, mediaKind, health }) {
  const norm = String(size || baseSizeFor(mediaKind)).toUpperCase();
  const wantUpscale = isUpscaleSize(norm, mediaKind);
  if (wantUpscale && health.bad < UPSCALE_GIVE_UP) {
    try {
      const file = await downloadUpscaled(page, mediaId, inbox, norm, mediaKind);
      health.bad = 0;
      return { file: store(file, runDir, it, norm, mediaKind), size: norm, error: null };
    } catch (e) {
      if (!(e instanceof UpscaleError)) throw e;
      health.bad++;
      const fb = baseSizeFor(mediaKind);
      log(`  ${e.message}; saving the ${fb} original instead`);
      if (health.bad >= UPSCALE_GIVE_UP) log(`  upscaling keeps failing; the rest is saved at ${fb}. Run \`upscale\` later.`);
    }
  }
  const fb = baseSizeFor(mediaKind);
  const file = await downloadTile(page, mediaId, inbox, { size: fb, mediaKind });
  return { file: store(file, runDir, it, fb, mediaKind), size: fb, error: wantUpscale ? `${norm} upscale failed` : null };
}

function cleanInbox(inbox) {
  try {
    for (const f of readdirSync(inbox)) if (statSync(join(inbox, f)).size === 0) unlinkSync(join(inbox, f));
    rmdirSync(inbox);
  } catch {
    // leftovers stay for inspection
  }
}

const notUpscaled = (items, manifest, size, mediaKind = "img") => {
  const norm = String(size || baseSizeFor(mediaKind)).toUpperCase();
  return items.filter((it) => manifest.items[it.id].status === "done" && String(manifest.items[it.id].size ?? baseSizeFor(mediaKind)).toUpperCase() !== norm);
};

// Downloads already finished images/videos of a run again at 2K/4K (images) or 1080p/4K (videos). Generates nothing.
export async function upscaleRun({ browser, page, items, manifest, runDir, size, mode = "image" }) {
  const mediaKind = mode === "video" ? "video" : "img";
  const normSize = String(size).toUpperCase();
  const inbox = join(runDir, ".inbox");
  mkdirSync(inbox, { recursive: true });
  await routeDownloads(browser, inbox);
  const failed = [];
  let saved = 0, bad = 0, stopped = null;
  for (const it of notUpscaled(items, manifest, normSize, mediaKind)) {
    const st = manifest.items[it.id];
    log(`${it.id}-${it.name}`);
    try {
      const file = await downloadUpscaled(page, st.mediaId, inbox, normSize, mediaKind);
      Object.assign(st, { file: store(file, runDir, it, normSize, mediaKind), size: normSize, error: null });
      manifest.save();
      saved++;
      bad = 0;
    } catch (e) {
      failed.push(it.id);
      log(`  failed: ${e.message}`);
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

// Downloads every finished tile that belongs to this run and has not been saved yet.
export async function collect(page, { items, manifest, runDir, inbox, size = "1K", mediaKind = "img", health = { bad: 0 } }) {
  const ignore = new Set(manifest.ignoreByProject?.[manifest.project] ?? []);
  const mapped = new Set(Object.values(manifest.items).map((s) => s.mediaId).filter(Boolean));
  const tiles = (await readTiles(page)).filter((t) => t.mediaId && t.kind === mediaKind && !ignore.has(t.mediaId) && !mapped.has(t.mediaId));
  let saved = 0;
  for (const t of tiles) {
    let it = items.find((i) => manifest.items[i.id].status === "rendered" && manifest.items[i.id].renderedId === t.mediaId);
    if (!it) {
      let text;
      try {
        text = await readTilePrompt(page, t.mediaId);
      } catch (e) {
        log(`  could not read the prompt of "${t.title ?? t.mediaId}": ${e.message}`);
        continue;
      }
      it = matchItem(text, items, manifest);
    }
    if (!it) {
      ignore.add(t.mediaId);
      continue;
    }
    const st = manifest.items[it.id];
    try {
      const got = await save(page, t.mediaId, it, { runDir, inbox, size, mediaKind, health });
      Object.assign(st, { status: "done", mediaId: t.mediaId, renderedId: null, title: t.title, ...got });
      saved++;
      log(`  saved ${it.id}-${it.name} (${got.size})`);
    } catch (e) {
      Object.assign(st, { status: "rendered", renderedId: t.mediaId, error: e.message });
      log(`  download failed for ${it.id}: ${e.message}`);
    }
    manifest.save();
    await pause(900, 1600);
  }
  manifest.ignoreByProject = { ...(manifest.ignoreByProject ?? {}), [manifest.project]: [...ignore] };
  manifest.save();
  return saved;
}

export async function run({ browser, page, items, manifest, runDir, config, maxBatches = Infinity, submit = true }) {
  const mode = config.mode === "video" ? "video" : "image";
  const mediaKind = mode === "video" ? "video" : "img";
  const downloadSize = String(config.downloadSize || baseSizeFor(mediaKind)).toUpperCase();
  const inbox = join(runDir, ".inbox");
  mkdirSync(inbox, { recursive: true });
  await routeDownloads(browser, inbox);
  const into = { items, manifest, runDir, inbox, size: downloadSize, mediaKind, health: { bad: 0 } };
  const rendered = (it) => manifest.items[it.id].status === "rendered";

  manifest.project = page.url().match(/^https:\/\/[^/]+\/project\/[0-9a-f-]{36}/)?.[0] ?? page.url();
  manifest.mode = mode;
  manifest.ignoreByProject ??= {};
  if (!manifest.ignoreByProject[manifest.project]) {
    const before = (await readTiles(page)).map((t) => t.mediaId).filter(Boolean);
    const ours = new Set(Object.values(manifest.items).map((s) => s.mediaId).filter(Boolean));
    manifest.ignoreByProject[manifest.project] = before.filter((id) => !ours.has(id));
    log(`project ${manifest.project} (${before.length} existing item(s) left untouched)`);
  }
  manifest.save();

  let creditsBefore = null;
  if (mode === "video" && submit) {
    creditsBefore = (await readCredits(page).catch(() => ({ credits: null }))).credits;
    if (creditsBefore !== null) log(`credits before run: ${creditsBefore}`);
  }

  const resumed = await collect(page, into);
  if (resumed) log(`recovered ${resumed} finished ${mediaKind === "video" ? "video(s)" : "image(s)"} from an earlier session`);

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

    log("  waiting for Flow to finish the batch…");
    const settleTimeoutMs = mode === "video" ? 12 * 60_000 : 8 * 60_000;
    const ok = await settle(page, { timeoutMs: settleTimeoutMs, onTick: (busy) => busy && log(`  ${busy} still rendering`) });
    if (!ok) log(`  some tiles were still rendering after ${settleTimeoutMs / 60_000} min; collecting what is ready`);

    const tiles = await readTiles(page);
    const failedTiles = tiles.filter((t) => t.failed).length;
    const unusual = tiles.some((t) => t.unusual);
    await collect(page, into);
    if (batch.some(rendered)) {
      log("  some downloads failed; refreshing Flow and trying those downloads once more");
      await reload(page);
      await collect(page, into);
    }
    const undownloaded = batch.filter(rendered);

    const failed = batch.filter((it) => manifest.items[it.id].status !== "done" && !rendered(it));
    for (const it of failed) {
      const st = manifest.items[it.id];
      st.status = "failed";
      st.error ??= unusual ? "Flow reported unusual activity" : "generation failed";
    }
    manifest.save();
    log(`  batch ${batches}: ${batch.length - failed.length - undownloaded.length}/${batch.length} saved${failed.length ? `, failed: ${failed.map((i) => i.id).join(", ")}` : ""}`);

    if (undownloaded.length) {
      stopped = `Could not download ${undownloaded.map((i) => i.id).join(", ")} (they exist in Flow). Run \`collect\` to retry without generating again.`;
      break;
    }
    if (failedTiles || failed.length) {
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
    if (remaining && batches < maxBatches) await pause(8000, 15000);
  }
  cleanInbox(inbox);

  let creditsAfter = null;
  if (mode === "video" && submit) {
    creditsAfter = (await readCredits(page).catch(() => ({ credits: null }))).credits;
    if (creditsAfter !== null) log(`credits after run: ${creditsAfter}`);
  }

  const gallery = writeGallery(runDir, items, manifest, { title: config.topic || (mode === "video" ? "Flow videos" : "Flow images"), aspectRatio: config.aspectRatio });
  const done = items.filter((it) => manifest.items[it.id].status === "done");
  const notDone = items.filter((it) => manifest.items[it.id].status !== "done" && !rendered(it));
  return {
    runDir,
    mode,
    project: manifest.project,
    total: items.length,
    done: done.length,
    files: done.map((it) => manifest.items[it.id].file),
    mediaIds: done.map((it) => manifest.items[it.id].mediaId),
    failed: notDone.filter((it) => manifest.items[it.id].attempts >= config.maxAttempts).map((it) => it.id),
    pending: notDone.filter((it) => manifest.items[it.id].attempts < config.maxAttempts).map((it) => it.id),
    undownloaded: items.filter(rendered).map((it) => it.id),
    notUpscaled: isUpscaleSize(downloadSize, mediaKind) ? notUpscaled(items, manifest, downloadSize, mediaKind).map((it) => it.id) : [],
    creditsBefore,
    creditsAfter,
    creditsSpent: creditsBefore !== null && creditsAfter !== null ? creditsBefore - creditsAfter : null,
    batches,
    gallery,
    stopped,
  };
}
