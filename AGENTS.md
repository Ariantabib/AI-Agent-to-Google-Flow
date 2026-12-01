# AGENTS.md

Instructions for AI agents that are given this repository. Developed by Arian Tabib (آرین طبیب).

## If the user wants to install or use it

1. Check that Node.js 20+ (`node -v`) and Google Chrome are installed. If one is missing, ask the user to install it.
2. Install it for the agent you are. From a clone, run these in the repository folder:
   - **Claude Code:** `claude plugin marketplace add Ariantabib/AI-Agent-to-Google-Flow`, then
     `claude plugin install google-flow@ai-agent-to-google-flow`. If `claude` is not on PATH, ask the user to type the
     `/plugin` commands from the README.
   - **Codex:** `node plugins/google-flow/skills/images/scripts/flow.mjs install codex`
   - **Antigravity:** `node plugins/google-flow/skills/images/scripts/flow.mjs install antigravity`
   - **Other agents:** the same command with `install --dir <your skills folder>`. If you have no skills folder, read
     `plugins/google-flow/skills/images/SKILL.md` and follow it.

   Without a clone, use `npx --yes github:Ariantabib/AI-Agent-to-Google-Flow install <agent>` (needs Git).
3. Ask the user to start a new session so the agent finds the skill. To use it right away, follow `SKILL.md`.
4. The user signs in to Google themselves. Never type a password or handle a sign-in page.

## If you are changing the code

- Read `CONTRIBUTING.md`. Flow's selectors are all in `SEL` in `plugins/google-flow/skills/images/scripts/lib/ui.mjs`.
- Run `npm install`, `npm run check` and `npm test` (about 2 minutes, no Google account needed).
- Do not add anything that hides automation or gets around Google's checks or access rules.
- When commands or options change, update `SKILL.md`, `docs/CLI.md`, `README.md` and `README.fa.md`.
- Never commit account names, emails, Chrome profiles or generated images.
