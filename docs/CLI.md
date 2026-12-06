# CLI reference

```
node plugins/google-flow/skills/images/scripts/flow.mjs <command> [run-dir] [options]
```

(`flow-agent` below, after `npm install` / `npx github:Ariantabib/AI-Agent-to-Google-Flow`.)

Every command prints progress lines (`[hh:mm:ss] …`) and finishes with **one** line:

```
RESULT {"…": …}
```

On error the process exits with code 1 and prints `ERROR <message>` plus `RESULT {"ok":false,"error":"…"}`.

## Commands

### `setup`
Installs `playwright-core` into `~/.flow-agent/runtime` (skipped if it is already resolvable, e.g. after `npm install`).
No browser is downloaded.

### `install codex | antigravity | all | project` or `install --dir <folder>`
Copies the skill, named `google-flow-images`, into an agent's skills folder and installs `playwright-core` into
`~/.flow-agent/runtime` if it is missing. Run it again to update. It never replaces a folder that is not this skill.
Claude Code uses the plugin instead. `RESULT {ok, installed[]}`

| Target | Skills folder |
| --- | --- |
| `codex` | `~/.agents/skills` |
| `antigravity` | `~/.gemini/config/skills` |
| `all` | both of the above |
| `project` | `./.agents/skills` (current project only) |

### `doctor [--launch] [--credits]`
Reports `node`, `playwright`, `chrome` (path), `config` (path or null), `chromeRunning`, `signedIn`, `inProject`,
`url`, `composer` (current settings pill), optional `credits` / `creditsReset` (with `--credits`), `ready`, and `next` (what to do). `error` is set when it cannot use the browser on the port.
Without `--launch` it does not start Chrome.

### `credits`
Reads the signed-in Google Flow credit balance and cycle reset date (`RESULT {ok, credits, resetsAt, url}`). Spends 0 credits and never logs personal account names or emails.

### `login`
Starts the dedicated Chrome (if needed) on flow.google.com so you can sign in. `RESULT {signedIn, profile, url}`.

### `open [--project latest|new|current|<url>]`
Opens the project from the config (or the flag) and reports the composer settings. `new` creates a project.

### `init [options]`
Writes `flow-images.config.json` in the current folder (or `--config <file>`) from defaults + options:
`--topic --out --project --aspect --model --quality --size --batch --attempts --port --profile`.

### `config`
Prints `{ path, config }` after applying options.

### `generate <run-dir> [--retry] [--wait <sec>]`
Generates every prompt in batches and verifies rendered tiles in Flow via *Reuse prompt* **without downloading yet** (storing `mediaId` and `status: "rendered"` in `manifest.json`). On any failed tile, reloads Flow, re-verifies rendered tiles so nothing is duplicated or skipped, and retries missing items in subsequent batches. Ideal as Stage A of a 3-stage video workflow before `collect --size 720p --out-dir ./720p` (Stage B) and `upscale --size 1080p --out-dir ./1080p` (Stage C).

### `run <run-dir> [--retry]`
Generates every item of `<run-dir>/prompts.json` in batches; resumable. On a resumed run it returns to the Flow
project stored in `manifest.json`. `--retry` gives items that used up their attempts a fresh set.

`RESULT {runDir, project, total, done, failed[], pending[], undownloaded[], notUpscaled[], batches, gallery, stopped}`:
- `failed`: ids that used all attempts
- `pending`: ids not done but with attempts left (e.g. the run was stopped)
- `undownloaded`: ids that exist in Flow but could not be downloaded; run `collect`, they are not generated again
- `notUpscaled`: ids saved at another size because the 2K/4K upscale failed; run `upscale` to retry
- `stopped`: null, or why it stopped early (e.g. two batches in a row mostly failed)

### `batch <run-dir>`
Like `run` but at most one batch.

### `collect <run-dir>`
Downloads finished images that belong to the run (matched by prompt) without submitting anything.

### `upscale <run-dir> --size 2K|4K`
Downloads the run's finished images again at 2K or 4K, one at a time. Generates nothing and keeps the 1K files; new
files get a `-2k` / `-4k` suffix. Stops after 2 images in a row fail.
`RESULT {runDir, size, saved, failed[], notUpscaled[], stopped, gallery}`

### `gallery <run-dir>`
Rebuilds `<run-dir>/index.html` from `manifest.json`.

### `inspect [--shot <file.png>]`
Dumps what Flow shows (buttons, radios, menu items, text boxes, tile/media counts) and optionally a screenshot.
Does not start Chrome. Use it to update selectors after a Flow UI change.

## Options

| Option | Meaning |
| --- | --- |
| `--config <file>` | Use this config file instead of searching for `flow-images.config.json` |
| `--project <target>` | `latest`, `new`, `current` or a project URL |
| `--mode <m>` | `image` (default) or `video` |
| `--submode <s>` | Video sub-mode: `ingredients` (Text to Video, default) or `frames` |
| `--aspect <ratio>` | `9:16`, `16:9`, `1:1`, `4:3`, `3:4` |
| `--model <name>` | e.g. `"Nano Banana 2.1"` or `"Omni 1.2 Flash"` (token-order-tolerant matching) |
| `--quality <q>` | Image quality: `Low`, `Medium`, `High` |
| `--resolution <r>` | Video generation resolution: `360p`, `720p` |
| `--duration <sec>` | Video clip length: `3`–`15` seconds (e.g. `10` or `10s`) |
| `--size <s>` | Download size: images `1K` (default), `2K`, `4K`; videos `720p` (default), `1080p`, `4K`, `original` |
| `--out-dir <dir>` | Save downloaded/upscaled files into a separate folder (clean matching filenames, keeps 720p & 1080p separate) |
| `--wait <sec>` | Minimum wait after submitting each batch before checking tiles (default 45s for video `generate`) |
| `--no-download` | Skip downloading during `run`/`batch` (same as `generate`) |
| `--batch <n>` | Prompts per batch, 1–20 (default 10; keep small for credit-bearing video runs) |
| `--attempts <n>` | Tries per prompt (default 3) |
| `--port <n>` | Chrome remote-debugging port (default 9333) |
| `--profile <dir>` | Chrome profile folder (default `~/.flow-agent/chrome-profile`) |

## Files

### `prompts.json` (you write it)

```json
{ "items": [ { "id": "01", "name": "short-name", "prompt": "Full English prompt" } ] }
```

`id` is optional (auto-numbered, zero-padded), `name` is optional (derived from the prompt) and becomes part of
the file name. A plain array of strings or objects is accepted too. Identical prompts are fine: each item is one image.

### `manifest.json` (the tool writes it)

```json
{
  "createdAt": "…",
  "project": "https://flow.google.com/project/…",
  "ignoreByProject": { "<project url>": ["<media ids that existed before the run>"] },
  "items": {
    "01": { "status": "done", "attempts": 1, "mediaId": "…", "file": "…/01-short-name.jpg", "title": "Flow's title", "error": null }
  }
}
```

`status`: `pending` → `submitted` → `done` | `failed`, or `rendered` (exists in Flow, download failed). `size` is the saved size. Delete an item's entry to regenerate it.

## Environment variables

| Variable | Default |
| --- | --- |
| `FLOW_AGENT_HOME` | `~/.flow-agent` (runtime + default profile) |
| `FLOW_AGENT_PROFILE` | `$FLOW_AGENT_HOME/chrome-profile` |
| `FLOW_AGENT_CDP_PORT` | `9333` |
| `FLOW_AGENT_CHROME` | auto-detected Chrome path |
