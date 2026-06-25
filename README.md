<!-- Language: **English** · [한국어](./README.ko.md) -->

<p align="center">
  <img src="./assets/icon.png" width="112" alt="vitals-diff" />
</p>

<h1 align="center">vitals-diff</h1>

> Compare your React app's **performance and bundle size before vs. after a change** — in one command. A plugin for Claude Code and Codex.

After an AI agent (or you) edits code, `vitals-diff` tells you — with numbers — whether the change made things faster or slower. It measures the **base branch (Before)** and your **current working tree (After)**, then prints a markdown scoreboard of **Lighthouse metrics** (Performance Score, FCP, LCP, TBT, Speed Index) and **bundle size**.

```
📊 === Before / After Performance Report ===
Next.js · route / · mobile · runs 3

| Metric                   | Before (main) | After (feature) | Diff       |
| :----------------------- | :-----------: | :-------------: | :--------: |
| Performance Score        |      82       |       95        | 🟢 +13     |
| First Contentful Paint   |     2.1s      |      1.4s       | 🟢 -0.7s   |
| Total Blocking Time      |     450ms     |      120ms      | 🟢 -330ms  |
| Bundle Size              |    245 KB     |     252 KB      | 🔴 +7 KB   |
```

🟢 = improvement, 🔴 = regression.

---

## How it works

You run it from your app directory while on a feature branch. The engine then:

1. **Snapshots the base branch with `git worktree`.** The base branch (default `main`) is checked out into a throwaway temp directory. Your branch, working tree, and uncommitted changes are **never touched** — there is no `git stash` / `git checkout` dance, so nothing can be left in a half-switched state.
2. **Builds both sides as production builds.** Before = the base worktree; After = your current working tree. It runs your project's real `build` script (or a `--build-cmd` you provide).
3. **Serves and measures each side.** Next.js is served with `next start`; Vite / CRA / static builds are served by a dependency-free built-in static server (with SPA `index.html` fallback). Lighthouse runs **N times and the median is taken** to dampen local noise.
4. **Measures bundle size statically** from the build output (`.next/static`, `dist`, or `build`) — no server needed.
5. **Prints the scoreboard and cleans up.** The worktree is removed automatically; cleanup also runs on `Ctrl+C` / termination, so no leftover servers or temp checkouts.

### Single repo and monorepo

`vitals-diff` separates the **git root** (the `worktree` unit) from the **app directory** (the build/measure unit):

- **Single repo** — run it at the project root; that's both.
- **Monorepo** — the whole repo is checked out into the worktree, and only your target app (e.g. `apps/web`) is built. `node_modules` is reused via symlinks at **both the root and app level**, so pnpm workspaces / npm hoisting just work. If an internal workspace package must be built first, pass `--build-cmd` to run the build from the repo root (e.g. Turborepo).

## Why you can trust the numbers

- **Non-destructive & crash-safe** — uses `git worktree`, never mutates your branch or stashes your changes. Interrupt it anytime; only a temp worktree needs cleanup, and that's automatic.
- **Production builds, not the dev server** — measures what users actually get.
- **Noise-dampened** — Lighthouse Performance Score fluctuates locally; the median of `--runs N` (default 3) smooths it.
- **Deterministic bundle metric** — raw byte sum of the build output; ideal for relative comparison.
- **Honest about limits** (see below) — local scores are relative indicators, not lab-grade absolutes.

## Install

### Claude Code

```
/plugin marketplace add kaen7/vitals-diff
/plugin install vitals-diff
```

### Codex

```
/plugin marketplace add kaen7/vitals-diff
/plugin install vitals-diff
```

## Usage

From the app directory you want to measure:

- **Claude Code (slash command):** `/vitals-diff --base main --route /`
- **Direct:**
  ```bash
  node <plugin-path>/scripts/compare-perf.mjs --base main --route /
  ```

On first run, the measurement dependencies (`lighthouse`, `chrome-launcher`) are auto-installed inside the plugin (takes a moment).

### Options

| Option              | Description                                                       | Default              |
| ------------------- | ----------------------------------------------------------------- | -------------------- |
| `--app <dir>`       | App directory to build/measure (monorepo)                         | current dir          |
| `--base <branch>`   | Baseline branch to compare against                                | `main`               |
| `--route <path>`    | Route to measure                                                  | `/`                  |
| `--runs <n>`        | Lighthouse runs (median)                                          | `3`                  |
| `--build-cmd "<c>"` | Custom build command (run from git root; for monorepo Turbo etc.) | app `build` script   |
| `--desktop`         | Desktop form factor                                               | mobile               |
| `--install`         | Clean-install deps in the worktree (when branches differ in deps) | symlink node_modules |
| `--html` / `--json` | Save HTML report / print JSON                                     | off                  |

### Monorepo example

```bash
# Measure apps/web; build internal workspace deps from the root via Turbo
node <plugin-path>/scripts/compare-perf.mjs \
  --app apps/web --build-cmd "pnpm --filter web build"
```

## Requirements

- **Node ≥ 18**
- **Chrome or Chromium** installed locally (or set `CHROME_PATH=/path/to/chrome`)
- Target is a **git repo** with an existing **base branch**
- Measurement is on the **production build** (`build`), not the dev server

## Limitations

- Lighthouse Performance Score has local-environment noise. Read the **relative change**, not the absolute value; raise `--runs` for stability.
- Bundle size is the raw byte sum of the output folder (pre-gzip) — best for relative comparison.
- If branches differ in dependencies, use `--install` to clean-install the worktree for accuracy.

## License

MIT
