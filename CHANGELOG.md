# Changelog

## 1.3.0 (2026-12-06)

- **3-stage video workflow (`generate` → `collect --out-dir` → `upscale --out-dir`):**
  - New `generate <run-dir>` command (and `--no-download` / `--wait <sec>`): submits batches (e.g. `--batch 5 --wait 45`), verifies every rendered tile via *Reuse prompt* without downloading yet, refreshes Flow on any error, re-checks post-refresh so nothing is missed or duplicated, and tracks all `mediaId`s in `manifest.json`.
  - New `--out-dir <folder>` option on `collect` and `upscale` with per-resolution `filesBySize` tracking so `720p` originals and `1080p` upscales download cleanly into separate folders with identical shot names for side-by-side quality comparison.
  - Added grid auto-scrolling (`locateTile`) so large 50–80+ clip Flow projects reliably match and download every tile.

## 1.2.0 (2026-12-06)

- **Video generation (Text to Video):** Added `--mode video` (`--submode ingredients|frames`, `--model "Omni 1.2 Flash"` / Veo models, `--resolution 360p|720p`, `--duration 3..15s`, `--size 720p|1080p|4K|original`).
- **1080p video upscaling & download:** Supports right-click Download → `720p Original size`, `1080p Upscaled`, and `4K Upscaled`, plus Flow's `/asb/` video tile containers (`play_circle` / `img.thumbnail` / `<video>`).
- **Live credit balance tracking:** New `credits` command (and `doctor --credits`) reads the signed-in Google Flow credit balance & reset date without exposing personal account PII, and video runs report `creditsBefore`, `creditsAfter`, and `creditsSpent`.
- **Token-order-tolerant model matching:** Handles aliases like `"Omni Flash 1.2"` → `"Omni 1.2 Flash"` automatically.
- **Video-aware gallery:** `index.html` now renders playable `<video controls>` cards for video runs alongside image grids.

## 1.1.0 (2026-12-01)

- 2K and 4K downloads: `downloadSize` in the config or `--size`. Images are upscaled one at a time; the tool waits for
  each file, notices *"Upscaling failed!"*, retries (3 tries), then saves the 1K original and reports it.
- New command `upscale <run-dir> --size 2K|4K` for images that are already done.
- New command `install`: adds the skill to Codex, Antigravity, one project, or any agent's skills folder. `npx` now
  includes the whole skill, and `AGENTS.md` tells agents how to install it.
- Safety: the tool stops if the browser on the debugging port is not the Flow Chrome.
- Automatic tests (`npm test`) for upscale retries, the 1K fallback, failed downloads, the installer and the browser check.
- English and Persian guides for every agent.
- Fix: downloads could fail with *"Tile menu has no Download item"* because the tool did not wait for the menu.
- Fix: an image whose download failed is no longer generated again (`undownloaded` in the result).
- Downloads are checked by media id and size, and only taken once the file is complete.

## 1.0.0 (2026-11-22)

First public release.

- Claude Code plugin `google-flow` with the `images` skill: first-run setup questions, batching rules,
  prompt guide, UI-change repair guide.
- `flow.mjs` CLI: `setup`, `doctor`, `login`, `open`, `init`, `config`, `run`, `batch`, `collect`, `gallery`, `inspect`.
- Batches of 10 (configurable 1–20); each batch is downloaded before the next one is submitted.
- Prompts pasted in one insert; images matched to prompts through Flow's *Reuse prompt*.
- Failure handling: refresh + cool-down + resubmit later (3 tries), stop after two bad batches in a row.
- Resumable runs (`manifest.json`), images already in the Flow project are never touched.
- Gallery page per run.
- Verified against Google Flow's UI of 2026-11-22 (Nano Banana 2.1 / Pro / 2 Lite).
