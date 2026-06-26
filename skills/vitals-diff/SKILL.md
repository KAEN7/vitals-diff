---
name: vitals-diff
description: "Use when verifying a React change before/after: performance, bundle size, and optionally login-gated routes + e2e. Triggers on: 'compare performance', 'did my change get faster', 'bundle size diff', 'Lighthouse before/after', 'performance regression check', 'verify my change', 'test the pages I changed'. Supports Next.js/Vite/CRA, single repo and monorepo, multi-scenario, auth, and declarative e2e."
license: MIT
metadata:
  author: kaen7
  version: "0.2.0"
---

# vitals-diff (before/after change verification)

Measures the **Lighthouse performance metrics + bundle size** of the base branch
(Before) and the current working tree (After), then prints a markdown scoreboard.
Use it to confirm — with numbers — whether a code change made things faster or slower.

Two modes:

- **Simple** (`scripts/compare-perf.mjs`) — one public route, quick check.
- **Change-aware verify** (`scripts/verify.mjs`) — config-driven: measures the
  routes the change actually affects, supports **login (auth-gated routes)** and
  **declarative e2e**, and reports a 🟢 PASS / 🔴 FAIL verdict against thresholds.

## When to use

- After editing code, to see the performance impact
- To check whether a change grew or shrank the bundle
- Before opening a PR, to catch a performance regression
- To verify that the specific pages a change touched still work (e2e) and didn't regress

## Change-aware verify (config mode)

A single `vitals-diff.config.{mjs,js,json}` describes scenarios, auth, and thresholds
and is committed to the repo (manage it over time). Flow:

1. **Show the plan first** (selects affected scenarios from the git diff):
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/verify.mjs" --config <path> --plan
   ```
2. **Confirm/edit with the user**, then run for real (drop `--plan`). Use `--all` to
   measure every scenario regardless of the diff.

Config shape (see `examples/pagepress.vitals-diff.config.mjs`):

```js
export default {
  base: "main",
  app: "apps/web",
  buildCmd: "pnpm --filter web build",   // monorepo internal-dep build
  runs: 3,
  thresholds: { perfScore: -3, lcp: "+10%", bundle: "+5%" }, // regression gate
  auth: {
    loginUrl: "/login",
    steps: [                              // declarative login (email/password apps)
      { fill: "input[name=email]", value: "$E2E_EMAIL" },     // $VAR ← env (never hardcode)
      { fill: "input[name=password]", value: "$E2E_PASSWORD" },
      { click: "button[type=submit]" },
      { waitForUrl: "/dashboard" },
    ],
    // OAuth/SSO apps: capture a session once and reference it instead of steps:
    // storageStatePath: "apps/web/.vitals-auth.json",   // gitignore this
  },
  scenarios: [
    { name: "Home", route: "/", auth: false, critical: true },
    { name: "Dashboard", route: "/dashboard", auth: true,
      files: ["apps/web/app/**/dashboard/**"],            // only re-run when this area changes
      e2e: [{ expectVisible: "text=Welcome" }] },
  ],
};
```

- **Change detection**: a scenario is selected when its route's page file changed,
  its declared `files` globs changed, or (for `critical` scenarios) shared code changed.
  When unsure it over-selects — confirm the plan before running.
- **Auth**: logs in once per side; session cookies are fed to Lighthouse (`extraHeaders`)
  so auth routes are measured as a real user, and reused as Playwright `storageState` for e2e.
- **e2e steps** (run on the After side): `goto`, `fill`/`value`, `click`, `press`,
  `waitForUrl`, `waitForSelector`, `waitMs`, `expectVisible`, `expectText`/`text`.
- **Thresholds**: `perfScore` = min allowed score delta (e.g. `-3`); other metrics take
  `"+N%"`, `"+Nms"`, or `"+NKB"` as the max allowed increase. Any breach → 🔴 FAIL (exit 2).

> ⚠️ **Shared-DB safety**: if dev points at a prod DB (e.g. Arinaru/Supabase), auth
> scenarios hit real data — use a dedicated **test account / isolated session** only.
> Never commit credentials or storageState.

## How it works

Uses `git worktree` to check out the base branch into a **separate temp directory**
and build/measure it as Before, then builds/measures the current working tree as
After. It **never touches the user's branch / working tree / uncommitted changes**
(no git stash dance). The worktree is cleaned up automatically afterward.

## Usage

Run the engine from the app directory you want to measure:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/compare-perf.mjs" [options]
```

> In environments without `CLAUDE_PLUGIN_ROOT` (direct use), substitute the
> plugin's install path.

### Key options

| Option              | Description                                                   | Default              |
| ------------------- | ------------------------------------------------------------- | -------------------- |
| `--app <dir>`       | App directory to build/measure (monorepo)                     | current dir          |
| `--base <branch>`   | Baseline branch to compare against                            | `main`               |
| `--route <path>`    | Route to measure                                              | `/`                  |
| `--runs <n>`        | Lighthouse runs (median)                                      | `3`                  |
| `--build-cmd "<c>"` | Custom build command (run from git root; monorepo turbo etc.) | app `build` script   |
| `--desktop`         | Desktop form factor                                           | mobile               |
| `--install`         | Clean-install deps in the worktree (when deps differ)         | symlink node_modules |
| `--html` / `--json` | Save HTML report / print JSON                                 | off                  |

### Monorepo

- `git worktree` checks out the whole repo, and the engine builds the **target app
  subdirectory** inside it.
- `node_modules` is reused via symlinks at both the root and app level (handles
  hoisting / pnpm workspaces).
- If an internal workspace package must be built first, point `--build-cmd` at a
  root build:
  ```bash
  node "${CLAUDE_PLUGIN_ROOT}/scripts/compare-perf.mjs" --app apps/web --build-cmd "pnpm --filter web build"
  ```

## Reading the result

```
| Metric              | Before (main) | After (feature) | Diff      |
| Performance Score   | 82            | 95              | 🟢 +13    |
| Total Blocking Time | 450ms         | 120ms           | 🟢 -330ms |
| Bundle Size         | 245 KB        | 252 KB          | 🔴 +7 KB  |
```

🟢 = improvement, 🔴 = regression. If something regressed, look at the change diff
and explain the likely cause (a heavy dependency added, large image, render
blocking, etc.) to the user.

## Troubleshooting

| Symptom                             | Fix                                                                   |
| ----------------------------------- | --------------------------------------------------------------------- |
| `Could not find Chrome`             | Install Chrome/Chromium locally, or set `CHROME_PATH=/path/to/chrome` |
| `Baseline branch not found`         | Pass `--base <existing-branch>` (default `main`)                      |
| `Current branch equals baseline`    | Run from a feature branch                                             |
| Build fails (monorepo internal pkg) | Specify a root build with `--build-cmd`                               |
| Noisy numbers                       | Raise `--runs 5`, reduce background load                              |
| `No build script`                   | Add a `build` script to the app `package.json` or pass `--build-cmd`  |

## Prerequisites

- Node ≥ 18, one local Chrome/Chromium.
- The target must be a git repo, and the baseline branch must exist.
- Measures the **production build** (`build`), not the dev server.
