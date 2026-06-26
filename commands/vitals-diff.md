---
description: Verify a change before/after — perf, bundle, and (optionally) login + e2e — driven by a scenario config, or a quick single-route compare
argument-hint: "[--config <path>] [--base main] [--all] | (simple) [--route /] [--app <dir>] [--desktop] [--runs 3]"
---

Compare the current React project (Next.js / Vite / CRA) against its **baseline branch**, measuring the routes the change actually affects. The engine uses `git worktree` to build the baseline (Before) and the current working tree (After) — it never touches the user's branch, working tree, or uncommitted changes.

There are two modes. Pick based on what's present:

## Mode A — change-aware verify (preferred when a config exists)

Use when the repo (or `--config <path>`) has a `vitals-diff.config.{mjs,js,json}`. This measures **multiple scenarios**, supports **login (auth-gated routes)** and **declarative e2e**, and selects scenarios from the **git diff** so only affected routes run.

**Always follow this confirm-first loop:**

1. **Detect the app dir & config.** Monorepo: the config's `app` points at it (e.g. `apps/web`). Pass `--config <path>` if not auto-found.
2. **Show the plan first (dry run):**
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/verify.mjs" --config <path> --plan $ARGUMENTS
   ```
   Render the plan table to the user: which scenarios were selected, which need 🔒 auth, which run e2e, and **why** each was selected (route file changed / shared code / declared dep).
3. **Get confirmation / edits.** Ask the user to confirm or adjust (add/remove a route, force `--all`, change `--base`). Do **not** run measurement until they confirm. If a scenario needs auth but no `auth` block is configured, surface that.
4. **Run the measurement:**
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/verify.mjs" --config <path> $ARGUMENTS
   ```
   - First run auto-installs measurement deps (lighthouse, chrome-launcher) and, if any scenario uses auth/e2e, Playwright.
   - For auth scenarios, the engine logs in once per side and feeds the session cookies to Lighthouse so the page is measured as a real user.
5. **Interpret the report.** Show the per-scenario scoreboard + e2e results + threshold verdict (🟢 PASS / 🔴 FAIL). For any 🔴, point at the likely cause in the change diff.

⚠️ **Shared-DB safety (Arinaru):** dev points at the prod Supabase. Authenticated scenarios hit real data — only run auth with a dedicated **test account / isolated session**, never a real user. Keep credentials in env and any `storageState` file out of git.

## Mode B — quick single-route compare (no config)

Use for a one-off public-route check.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/compare-perf.mjs" $ARGUMENTS
```

Key flags: `--base main`, `--route /`, `--app <dir>` (monorepo), `--runs 3`, `--desktop`, `--build-cmd "<cmd>"`.

## Notes (both modes)

- Requires Chrome/Chromium locally — if missing, tell the user to install it or set `CHROME_PATH`. (In managed environments a pre-installed Chromium is auto-detected.)
- If the baseline branch equals the current branch, it won't run — use a feature branch.
- Metrics (especially Performance Score) have local-environment noise; raise `--runs` for a more stable median.
- Monorepo with internal workspace deps: set `buildCmd` (config) or `--build-cmd` (simple) to a root build, e.g. `pnpm --filter web build`.
