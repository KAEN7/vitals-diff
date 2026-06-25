---
description: Measure and compare a React app's performance & bundle size before vs. after (baseline branch vs. current)
argument-hint: "[--base main] [--route /] [--app <dir>] [--desktop] [--runs 3]"
---

Compare the current React project (Next.js / Vite / CRA) against its **baseline branch**.

The engine (`compare-perf.mjs`) uses `git worktree` to check out the baseline branch
into a separate directory and measure Before, then measures the current working tree
as After. It does not touch the user's branch / working tree / uncommitted changes.

Steps:

1. **Determine the target app directory**
   - Monorepo: cd into the app directory (e.g. `apps/web`) or pass `--app <dir>`.
   - Single repo: the project root.
2. **Check for Chrome/Chromium** — if missing, tell the user to install it or set the `CHROME_PATH` env var.
3. **Run the engine** (forwarded args: `$ARGUMENTS`)
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/compare-perf.mjs" $ARGUMENTS
   ```

   - On first run, measurement deps (lighthouse, chrome-launcher) auto-install (takes a moment).
   - In a monorepo where an internal workspace package must be built first, pass
     `--build-cmd "<build command>"` (e.g. `--build-cmd "pnpm --filter web build"`).
4. **Interpret the report** — show the markdown scoreboard to the user, and if anything
   regressed (🔴), point to the likely cause in the change.

Notes:

- If the baseline branch (default `main`) equals the current branch, it won't run (use a feature branch).
- Metrics (especially Performance Score) have local-environment noise, so use `--runs` for a median.
