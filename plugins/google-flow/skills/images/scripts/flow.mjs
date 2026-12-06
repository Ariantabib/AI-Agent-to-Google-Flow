#!/usr/bin/env node
// flow-agent — batch image & video generation in Google Flow, driven through your own signed-in Chrome.
// Run `node flow.mjs help` for commands. Docs: https://github.com/Ariantabib/AI-Agent-to-Google-Flow
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { connect, cdpUp, findChrome } from "./lib/browser.mjs";
import { TARGETS, installSkill } from "./lib/install.mjs";
import { log, result } from "./lib/log.mjs";
import { CONFIG_NAME, FLOW_URL, HOME, RUNTIME_DIR } from "./lib/paths.mjs";
import { installRuntime, playwrightAvailable, runtimeEntry } from "./lib/playwright.mjs";
import { DEFAULTS, loadConfig, loadManifest, loadPrompts, saveConfig } from "./lib/project.mjs";
import { writeGallery } from "./lib/gallery.mjs";
import {
  describePage,
  gotoProject,
  inProject,
  isSignedIn,
  isUpscaleSize,
  parseDurationSeconds,
  readComposerSettings,
  readCredits,
} from "./lib/ui.mjs";
import { run, upscaleRun } from "./lib/runner.mjs";

const HELP = `flow-agent — batch image & video generation in Google Flow

Usage: node flow.mjs <command> [run-dir] [options]

Commands
  setup                 Install the one dependency (playwright-core) into ${RUNTIME_DIR}
  install <agent>       Install the skill for codex | antigravity | all | project (or --dir <skills folder>)
  doctor                Check Node, Chrome, sign-in and the open Flow project (add --launch to start Chrome, --credits to read balance)
  credits               Read the signed-in Google Flow credit balance & reset date (0 credits spent)
  login                 Open the dedicated Flow Chrome window so you can sign in to Google
  open                  Open the Flow project from the config (or --project) and report its state
  init                  Write ${CONFIG_NAME} in the current folder from the options below
  config                Print the resolved configuration
  generate <run-dir>    Stage A: generate all prompts in batches and verify in Flow WITHOUT downloading yet
  run <run-dir>         Generate and download every prompt in <run-dir>/prompts.json, batch by batch (resumable)
  batch <run-dir>       Same as run, but only one batch
  collect <run-dir>     Stage B: download finished items of the run (optionally into --out-dir <folder>) without submitting
  upscale <run-dir>     Stage C: upscale & download finished items at --size 2K|4K|1080p (optionally into --out-dir <folder>)
  gallery <run-dir>     Rebuild <run-dir>/index.html
  inspect               Dump Flow's current buttons/radios/tiles (and --shot <file.png>) to fix UI changes

Options
  --config <file>       Config file (default: ${CONFIG_NAME} in this folder or a parent)
  --project <target>    latest | new | current | https://flow.google.com/project/...
  --mode <m>            image (default) | video
  --submode <s>         Video sub-mode: ingredients (Text to Video, default) | frames
  --aspect <ratio>      9:16 | 16:9 | 1:1 | 4:3 | 3:4
  --model <name>        Flow model label, e.g. "Nano Banana 2.1" or "Omni 1.2 Flash"
  --quality <q>         Image quality: Low | Medium | High
  --resolution <r>      Video generation resolution: 360p | 720p
  --duration <sec>      Video length: 3..15 seconds (e.g. 10 or 10s)
  --size <s>            Download size: images 1K|2K|4K (default 1K); videos 720p|1080p|4K|original (default 720p)
  --out-dir <dir>       Save downloaded/upscaled files into a separate folder (e.g. ./720p or ./1080p)
  --wait <sec>          Minimum seconds to wait after submitting each batch (default 45s for video generate)
  --no-download         Skip downloading during run/batch (same as \`generate\`)
  --batch <n>           Prompts per batch (default 10; 5 recommended for video generate)
  --attempts <n>        Tries per prompt before giving up (default 3)
  --retry               Give items that ran out of attempts a fresh set of tries
  --topic <text>        Project topic (init)
  --out <dir>           Output folder (init)
  --port <n>            Chrome remote-debugging port (default 9333)
  --profile <dir>       Chrome profile folder (default ${join(HOME, "chrome-profile")})
  --dir <folder>        install: any other agent's skills folder
  --launch              doctor: start Chrome if it is not running
  --credits             doctor: also read live Flow credit balance
  --shot <file.png>     inspect: also save a screenshot
`;

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) out._.push(a);
    else {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) out[key] = true;
      else (out[key] = next), i++;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const [command = "help", target] = args._;

function resolvedConfig() {
  const { path, config } = loadConfig(args.config);
  const flag = (k, f = (v) => v) => (args[k] !== undefined && args[k] !== true ? f(args[k]) : undefined);
  const over = {
    flowProject: flag("project"),
    mode: flag("mode", (v) => String(v).toLowerCase()),
    subMode: flag("submode", (v) => String(v).toLowerCase()),
    aspectRatio: flag("aspect"),
    model: flag("model"),
    quality: flag("quality"),
    resolution: flag("resolution", (v) => String(v).toLowerCase()),
    duration: flag("duration", parseDurationSeconds),
    downloadSize: flag("size"),
    batchSize: flag("batch", Number),
    maxAttempts: flag("attempts", Number),
    cdpPort: flag("port", Number),
    chromeProfile: flag("profile", (v) => resolve(v)),
    topic: flag("topic"),
    outputDir: flag("out", (v) => resolve(v)),
  };
  for (const [k, v] of Object.entries(over)) if (v !== undefined) config[k] = v;
  config.mode = String(config.mode ?? "image").toLowerCase();
  if (!["image", "video"].includes(config.mode)) throw new Error('mode must be "image" or "video".');
  if (config.duration !== null && config.duration !== undefined) config.duration = parseDurationSeconds(config.duration);
  if (config.resolution && !["360p", "720p"].includes(config.resolution)) throw new Error('resolution must be "360p" or "720p".');

  const defaultSize = config.mode === "video" ? "720P" : "1K";
  config.downloadSize = String(config.downloadSize ?? defaultSize).toUpperCase();
  const validSizes = config.mode === "video" ? ["720P", "1080P", "4K", "ORIGINAL"] : ["1K", "2K", "4K"];
  if (!validSizes.includes(config.downloadSize)) {
    throw new Error(`downloadSize for ${config.mode} must be one of: ${validSizes.join(", ")}.`);
  }
  if (!(config.batchSize >= 1 && config.batchSize <= 20)) throw new Error("batchSize must be between 1 and 20.");
  return { path, config };
}

async function needPlaywright() {
  if (!(await playwrightAvailable())) throw new Error("playwright-core is not installed yet. Run: node flow.mjs setup");
}

async function openSession(config, project = config.flowProject ?? "latest") {
  await needPlaywright();
  const s = await connect({ port: config.cdpPort, profile: config.chromeProfile });
  if (!(await isSignedIn(s.page))) {
    await s.page.goto(FLOW_URL, { waitUntil: "domcontentloaded" });
    if (!(await isSignedIn(s.page))) throw new Error("Not signed in. Run `login`, sign in to Google in the Flow Chrome window, then retry.");
  }
  await gotoProject(s.page, project);
  return s;
}

async function main() {
  switch (command) {
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return;

    case "setup": {
      if (await playwrightAvailable()) log("playwright-core already available");
      else {
        log(`installing playwright-core into ${RUNTIME_DIR} …`);
        installRuntime();
      }
      result({ ok: true, playwright: await playwrightAvailable(), chrome: findChrome() });
      return;
    }

    case "install": {
      const custom = typeof args.dir === "string" ? args.dir : null;
      const names = target === "all" ? ["codex", "antigravity"] : target ? [target] : [];
      const unknown = names.find((n) => !Object.hasOwn(TARGETS, n));
      if (unknown || (!names.length && !custom)) {
        throw new Error("Usage: install codex | antigravity | all | project, or install --dir <skills folder>. For Claude Code, install the plugin (see the README).");
      }
      const installed = [...names.map((n) => TARGETS[n]()), ...(custom ? [custom] : [])].map((dir) => installSkill(dir));
      for (const dir of installed) log(`installed ${dir}`);
      if (!existsSync(runtimeEntry())) {
        log(`installing playwright-core into ${RUNTIME_DIR} …`);
        installRuntime();
      }
      log("Restart the agent, then ask it for images or videos in Google Flow.");
      result({ ok: true, installed });
      return;
    }

    case "doctor": {
      const { path, config } = resolvedConfig();
      const node = Number(process.versions.node.split(".")[0]);
      const report = {
        node: process.versions.node,
        nodeOk: node >= 20,
        playwright: await playwrightAvailable(),
        chrome: findChrome(),
        config: path,
        cdpPort: config.cdpPort,
        chromeRunning: await cdpUp(config.cdpPort),
        signedIn: null,
        inProject: null,
        url: null,
        composer: null,
        credits: null,
        creditsReset: null,
      };
      if (report.playwright && (report.chromeRunning || args.launch)) {
        try {
          const { page } = await connect({ port: config.cdpPort, profile: config.chromeProfile });
          report.chromeRunning = true;
          report.url = page.url();
          report.signedIn = await isSignedIn(page);
          report.inProject = inProject(page);
          report.composer = report.inProject ? await readComposerSettings(page) : null;
          if (report.signedIn && args.credits) {
            const bal = await readCredits(page);
            report.credits = bal.credits;
            report.creditsReset = bal.resetsAt;
          }
        } catch (e) {
          report.error = e.message;
        }
      }
      const next = report.error ? [report.error] : [];
      if (!report.nodeOk) next.push("Install Node.js 20 or newer");
      if (!report.playwright) next.push("node flow.mjs setup");
      if (!report.chrome) next.push("Install Google Chrome (or set FLOW_AGENT_CHROME)");
      if (!report.config) next.push(`Create ${CONFIG_NAME} (the skill asks you, or: node flow.mjs init --topic "..." --out ./images)`);
      if (report.playwright && !report.chromeRunning) next.push("node flow.mjs login   (opens the Flow Chrome window)");
      if (report.signedIn === false) next.push("Sign in to Google in the Flow Chrome window");
      report.ready = report.nodeOk && report.playwright && !!report.chrome && report.signedIn === true;
      report.next = next;
      result(report);
      return;
    }

    case "credits": {
      const { config } = resolvedConfig();
      await needPlaywright();
      const { page } = await connect({ port: config.cdpPort, profile: config.chromeProfile });
      if (!(await isSignedIn(page))) throw new Error("Not signed in. Run `login` first.");
      const bal = await readCredits(page);
      result({ ok: bal.credits !== null, ...bal, url: page.url() });
      return;
    }

    case "login": {
      const { config } = resolvedConfig();
      await needPlaywright();
      const { page } = await connect({ port: config.cdpPort, profile: config.chromeProfile });
      if (!/flow\.google\.com/.test(page.url())) await page.goto(FLOW_URL, { waitUntil: "domcontentloaded" });
      const signedIn = await isSignedIn(page);
      log(signedIn ? "Already signed in." : "Sign in to Google in the Chrome window that just opened. Your login is kept in the dedicated profile.");
      result({ signedIn, profile: config.chromeProfile, url: page.url() });
      return;
    }

    case "open": {
      const { config } = resolvedConfig();
      const { page } = await openSession(config);
      result({ signedIn: true, url: page.url(), composer: await readComposerSettings(page) });
      return;
    }

    case "init": {
      const file = resolve(args.config ?? CONFIG_NAME);
      const { config } = resolvedConfig();
      const out = { ...DEFAULTS, ...config };
      delete out.chromeProfile;
      if (args.profile) out.chromeProfile = resolve(args.profile);
      saveConfig(file, out);
      result({ written: file, config: out });
      return;
    }

    case "config": {
      result(resolvedConfig());
      return;
    }

    case "generate":
    case "run":
    case "batch":
    case "collect": {
      if (!target) throw new Error(`Usage: node flow.mjs ${command} <run-dir>`);
      const runDir = resolve(target);
      mkdirSync(runDir, { recursive: true });
      const { config } = resolvedConfig();
      const items = loadPrompts(runDir);
      const manifest = loadManifest(runDir, items);
      if (args.retry) for (const it of items) if (!["done", "rendered"].includes(manifest.items[it.id].status)) manifest.items[it.id].attempts = 0;
      manifest.save();
      const outDir = typeof args["out-dir"] === "string" ? resolve(args["out-dir"]) : null;
      const download = command === "generate" || args["no-download"] ? false : true;
      const batchWaitMs = args.wait && args.wait !== true ? Number(args.wait) * 1000 : null;
      log(`${items.length} ${config.mode} prompt(s), batch size ${config.batchSize}, ${download ? "download enabled" : "generate-only (no download)"}, run folder ${runDir}`);
      const project = (args.project && args.project !== true ? args.project : null) ?? manifest.project ?? config.flowProject;
      const { browser, page } = await openSession(config, project);
      const summary = await run({
        browser,
        page,
        items,
        manifest,
        runDir,
        outDir,
        config,
        maxBatches: command === "batch" ? 1 : Infinity,
        submit: command !== "collect",
        download,
        batchWaitMs,
      });
      log(`${download ? "done" : "rendered"}: ${download ? summary.done : summary.rendered + summary.done}/${summary.total}${summary.stopped ? ` — stopped: ${summary.stopped}` : ""}`);
      if (download) log(`gallery: ${summary.gallery}`);
      result(summary);
      return;
    }

    case "upscale": {
      if (!target) throw new Error("Usage: node flow.mjs upscale <run-dir> --size 2K|4K|1080p [--out-dir <folder>]");
      const runDir = resolve(target);
      const { config } = resolvedConfig();
      const mediaKind = config.mode === "video" ? "video" : "img";
      if (!isUpscaleSize(config.downloadSize, mediaKind)) {
        throw new Error(config.mode === "video" ? "Choose a video upscale size: --size 1080p or --size 4K." : "Choose an image upscale size: --size 2K or --size 4K.");
      }
      const items = loadPrompts(runDir);
      const manifest = loadManifest(runDir, items);
      if (!manifest.project) throw new Error("This run has no Flow project yet. Use `generate` or `run` first.");
      const outDir = typeof args["out-dir"] === "string" ? resolve(args["out-dir"]) : null;
      const { browser, page } = await openSession(config, manifest.project);
      const summary = await upscaleRun({ browser, page, items, manifest, runDir, outDir, size: config.downloadSize, mode: config.mode });
      const gallery = writeGallery(runDir, items, manifest, { title: config.topic || "Flow media", aspectRatio: config.aspectRatio });
      result({ runDir, outDir: outDir || runDir, mode: config.mode, size: config.downloadSize, ...summary, gallery });
      return;
    }

    case "gallery": {
      if (!target) throw new Error("Usage: node flow.mjs gallery <run-dir>");
      const runDir = resolve(target);
      const { config } = resolvedConfig();
      const items = loadPrompts(runDir);
      const manifest = loadManifest(runDir, items);
      result({ gallery: writeGallery(runDir, items, manifest, { title: config.topic || "Flow media", aspectRatio: config.aspectRatio }) });
      return;
    }

    case "inspect": {
      const { config } = resolvedConfig();
      await needPlaywright();
      const { page } = await connect({ port: config.cdpPort, profile: config.chromeProfile, launch: false });
      const info = await describePage(page);
      if (args.shot && args.shot !== true) {
        await page.screenshot({ path: resolve(args.shot) });
        info.screenshot = resolve(args.shot);
      }
      result(info);
      return;
    }

    default:
      console.log(HELP);
      throw new Error(`Unknown command "${command}"`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(`ERROR ${err?.message ?? err}`);
    result({ ok: false, error: err?.message ?? String(err) });
    process.exit(1);
  });
