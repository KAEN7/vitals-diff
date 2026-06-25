---
name: vitals-diff
description: "Use when comparing a React app's performance and bundle size before vs. after a code change. Triggers on: 'compare performance', 'did my change get faster', 'bundle size diff', 'Lighthouse before/after', 'performance regression check'. Supports Next.js/Vite/CRA, single repo and monorepo."
license: MIT
metadata:
  author: kaen7
  version: "0.1.0"
---

# vitals-diff (before/after performance comparison)

Measures the **Lighthouse performance metrics + bundle size** of the base branch
(Before) and the current working tree (After) in one go, then prints a markdown
scoreboard. Use it to confirm — with numbers — whether a code change made things
faster or slower.

## When to use

- After editing code, to see the performance impact
- To check whether a change grew or shrank the bundle
- Before opening a PR, to catch a performance regression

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
