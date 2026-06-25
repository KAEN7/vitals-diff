# vitals-diff — Agent Guide

A plugin that compares a React app's **Lighthouse performance + bundle size** before
vs. after a change (baseline branch vs. current working tree). Works in both Claude
Code and Codex.

## Structure

```
vitals-diff/
├── skills/vitals-diff/SKILL.md   # trigger conditions + procedure (read this first)
├── scripts/compare-perf.mjs      # measurement engine (the real work)
├── commands/vitals-diff.md       # Claude slash command /vitals-diff
├── .claude-plugin/               # Claude Code manifest + marketplace
└── .codex-plugin/                # Codex manifest
```

## What the agent should do

When the user asks to "compare performance / measure before-after / bundle size change /
did my change get faster?":

1. Determine the target app directory (in a monorepo, that app or `--app <dir>`).
2. Check for a local Chrome/Chromium (if missing, advise `CHROME_PATH`).
3. Run the engine:
   ```bash
   node "<plugin-path>/scripts/compare-perf.mjs" [options]
   ```
   (In Claude Code use `${CLAUDE_PLUGIN_ROOT}`; in Codex use the plugin install path.)
4. Show the markdown scoreboard to the user and analyze any regression (🔴).

See `skills/vitals-diff/SKILL.md` for detailed options, troubleshooting, and monorepo usage.

## Safety

The engine uses `git worktree`, so it never mutates the user's branch / working tree /
uncommitted changes. Even if interrupted, only the temp worktree needs cleanup, which
runs automatically via a finally block + signal handlers.
