#!/usr/bin/env node
/**
 * vitals-diff verify — change-aware before/after verification.
 *
 * Reads a `vitals-diff.config.*` file, figures out which scenarios the current
 * change affects, and (after the plan is confirmed) measures each scenario on
 * the baseline build (Before) and the current working tree (After):
 *   - Lighthouse performance + bundle size  (the original engine, reused)
 *   - optional login so auth-gated routes are measured as a real user
 *   - optional declarative e2e steps to confirm the change actually works
 *
 * It never touches your branch/working tree (git worktree for Before) and it
 * never stores secrets (login values come from env via the config).
 *
 * Usage:
 *   node verify.mjs                 # detect changes, show plan, then measure
 *   node verify.mjs --plan          # show the plan only (no build/measure)
 *   node verify.mjs --all           # measure every scenario (skip detection)
 *   node verify.mjs --config <path> --base <branch> --json --html
 */

import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "./lib/config.mjs";
import { getChangedFiles, selectScenarios } from "./lib/changes.mjs";
import { loadPlaywright, login, runE2e } from "./lib/browser.mjs";
import {
  loadDeps, git, detectPackageManager, detectProject, buildApp, linkModules,
  startStaticServer, startNextServer, waitForServer, runLighthouse, dirSize,
  findFreePort, diffCell, fmtMs, fmtKB, log,
} from "./compare-perf.mjs";

function parseArgs(argv) {
  const a = { plan: false, all: false, json: false, html: false };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i].replace(/^--/, "");
    const next = () => argv[++i];
    switch (k) {
      case "config": a.config = next(); break;
      case "base": a.base = next(); break;
      case "runs": a.runs = Math.max(1, parseInt(next(), 10) || 1); break;
      case "desktop": a.desktop = true; break;
      case "install": a.install = true; break;
      case "plan": a.plan = true; break;
      case "all": a.all = true; break;
      case "json": a.json = true; break;
      case "html": a.html = true; break;
      default: log.warn(`unknown option: --${k}`);
    }
  }
  return a;
}

// ── threshold evaluation ─────────────────────────────────────────────────────
function parseThreshold(metric, raw, before) {
  // returns { allowedDelta, label } in the metric's native unit; violation when
  // the actual delta is "worse" than allowedDelta.
  if (metric === "score" || metric === "perfScore") {
    const min = Number(raw); // e.g. -3 → score may drop at most 3
    return { kind: "scoreFloor", min, label: `Δscore ≥ ${min}` };
  }
  const s = String(raw).trim();
  const pct = s.match(/^\+?(-?\d+(?:\.\d+)?)%$/);
  if (pct) {
    const ratio = Number(pct[1]) / 100;
    return { kind: "maxIncrease", max: Math.abs(before) * ratio, label: `≤ +${pct[1]}%` };
  }
  const ms = s.match(/^\+?(-?\d+(?:\.\d+)?)ms$/);
  if (ms) return { kind: "maxIncrease", max: Number(ms[1]), label: `≤ +${ms[1]}ms` };
  const kb = s.match(/^\+?(-?\d+(?:\.\d+)?)\s*KB$/i);
  if (kb) return { kind: "maxIncrease", max: Number(kb[1]) * 1024, label: `≤ +${kb[1]}KB` };
  return null;
}

const METRIC_KEYS = { score: "perfScore", fcp: "fcp", lcp: "lcp", tbt: "tbt", si: "si", bundle: "bundle" };

function evaluateThresholds(before, after, thresholds) {
  const violations = [];
  for (const [mKey, cfgKey] of Object.entries(METRIC_KEYS)) {
    const raw = thresholds[cfgKey] ?? thresholds[mKey];
    if (raw == null) continue;
    const b = before[mKey], a = after[mKey];
    if (b == null || a == null) continue;
    const t = parseThreshold(mKey, raw, b);
    if (!t) continue;
    if (t.kind === "scoreFloor") {
      if (a - b < t.min) violations.push(`${mKey}: Δ${a - b} < ${t.min}`);
    } else {
      if (a - b > t.max) violations.push(`${mKey}: +${(a - b).toFixed(0)} > ${t.label}`);
    }
  }
  return violations;
}

// ── plan rendering ────────────────────────────────────────────────────────────
function renderPlan(plan) {
  let md = `\n📋 === vitals-diff plan ===\n`;
  md += `base: ${plan.base}  ·  after: ${plan.after}  ·  app: ${plan.appRel || "(repo root)"}  ·  runs: ${plan.runs}\n`;
  md += `changed files: ${plan.changedCount}${plan.broadImpact ? " (shared/broad change)" : ""}\n\n`;
  md += `| # | Scenario | Route | Auth | e2e | Why selected |\n| - | --- | --- | :-: | :-: | --- |\n`;
  plan.scenarios.forEach((s, i) => {
    md += `| ${i + 1} | ${s.name} | \`${s.route}\` | ${s.auth ? "🔒" : "—"} | ${s.e2e.length ? `${s.e2e.length} step(s)` : "—"} | ${plan.reasons.get(s.name) || "selected"} |\n`;
  });
  if (plan.skipped.length) {
    md += `\n_skipped (unaffected): ${plan.skipped.map((s) => s.name).join(", ")}_\n`;
  }
  if (plan.needsAuth && !plan.authConfigured) {
    md += `\n⚠️ a scenario needs auth but no \`auth\` block is configured.\n`;
  }
  return md;
}

// ── per-side measurement (build + serve once, loop scenarios) ────────────────
async function measureSide({ label, appDir, repoRoot, project, pm, deps, port, origin, scenarios, args, auth, chromium, runE2eHere }) {
  let stop = null;
  const out = { metricsByScenario: {}, bundle: 0, e2e: {} };
  try {
    log.step(`[${label}] build`);
    buildApp({ appDir, repoRoot, pm, buildCmd: args.buildCmd });

    log.step(`[${label}] start server (port ${port})`);
    stop = project.serve === "next"
      ? startNextServer(appDir, repoRoot, port)
      : startStaticServer(path.join(appDir, project.outDir), port);
    await waitForServer(port);
    log.ok(`server ready: ${origin}`);

    out.bundle = dirSize(path.join(appDir, project.bundleDir));

    // log in once per side if any selected scenario needs auth
    let cookieHeader = "", storageState = null;
    const needAuth = scenarios.some((s) => s.auth);
    if (needAuth && auth) {
      log.step(`[${label}] login`);
      const session = await login(chromium, { baseUrl: origin, auth });
      cookieHeader = session.cookieHeader;
      storageState = session.storageState;
      log.ok(`logged in (${session.cookies.length} cookie(s))`);
    }

    for (const s of scenarios) {
      const url = `${origin}${s.route.startsWith("/") ? "" : "/"}${s.route}`;
      const extraHeaders = s.auth && cookieHeader ? { Cookie: cookieHeader } : undefined;
      log.step(`[${label}] ${s.name} — Lighthouse x${args.runs}${extraHeaders ? " (auth)" : ""}`);
      const m = await runLighthouse(deps, url, { runs: args.runs, desktop: args.desktop, extraHeaders });
      m.bundle = out.bundle;
      out.metricsByScenario[s.name] = m;

      if (runE2eHere && s.e2e.length) {
        log.step(`[${label}] ${s.name} — e2e (${s.e2e.length} step)`);
        out.e2e[s.name] = await runE2e(chromium, { baseUrl: origin, route: s.route, steps: s.e2e, storageState });
        out.e2e[s.name].ok ? log.ok(`e2e passed`) : log.err(`e2e failed: ${out.e2e[s.name].error}`);
      }
    }
  } finally {
    if (stop) await stop();
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv);
  const cfg = await loadConfig({ cwd: process.cwd(), configPath: args.config });
  if (!cfg) {
    throw new Error("No vitals-diff.config.{mjs,js,json} found. Create one (see README) or use compare-perf.mjs for a single route.");
  }
  // CLI overrides
  const base = args.base || cfg.base;
  const runs = args.runs || cfg.runs;
  const desktop = args.desktop ?? cfg.desktop;

  const appDir = path.resolve(cfg.dir, cfg.app);
  let repoRoot;
  try { repoRoot = git("rev-parse --show-toplevel", { cwd: appDir }); }
  catch { throw new Error("Not a git repo."); }
  const appRel = path.relative(repoRoot, appDir);

  const originalRef = git("rev-parse --abbrev-ref HEAD", { cwd: repoRoot });
  const after = originalRef === "HEAD" ? git("rev-parse --short HEAD", { cwd: repoRoot }) : originalRef;
  if (after === base) throw new Error(`Current branch equals baseline (${base}). Run from a feature branch.`);
  try { git(`rev-parse --verify ${base}`, { cwd: repoRoot }); }
  catch { throw new Error(`Baseline '${base}' not found. Set "base" in config or pass --base.`); }

  // change detection → scenario selection
  const changedFiles = getChangedFiles(repoRoot, base);
  const sel = args.all
    ? { selected: cfg.scenarios, broadImpact: false, reasons: new Map(cfg.scenarios.map((s) => [s.name, "--all"])) }
    : selectScenarios({ changedFiles, scenarios: cfg.scenarios, appRel, configDir: cfg.dir });

  const skipped = cfg.scenarios.filter((s) => !sel.selected.includes(s));
  const needsAuth = sel.selected.some((s) => s.auth);
  const plan = {
    base, after, appRel, runs, changedCount: changedFiles.length,
    broadImpact: sel.broadImpact, scenarios: sel.selected, skipped,
    reasons: sel.reasons, needsAuth, authConfigured: Boolean(cfg.auth),
    buildCmd: cfg.buildCmd,
  };

  const planMd = renderPlan(plan);
  console.log(planMd);
  if (args.plan) {
    if (args.json) console.log(JSON.stringify({ plan: { ...plan, reasons: Object.fromEntries(plan.reasons) } }, null, 2));
    return; // dry run: let the caller confirm before measuring
  }
  if (!plan.scenarios.length) { log.warn("no scenarios selected — nothing to measure."); return; }
  if (needsAuth && !cfg.auth) throw new Error("A selected scenario needs auth but config has no `auth` block.");

  const pm = detectPackageManager(repoRoot);
  const project = detectProject(appDir);
  const port = args.port || (await findFreePort());
  const origin = `http://127.0.0.1:${port}`;
  const deps = await loadDeps();
  const chromium = needsAuth || plan.scenarios.some((s) => s.e2e.length) ? await loadPlaywright() : null;

  const measureArgs = { buildCmd: cfg.buildCmd, runs, desktop };

  // baseline worktree
  const worktreeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vitals-diff-"));
  let added = false;
  const cleanup = () => {
    if (!added) return;
    try { git(`worktree remove --force ${worktreeRoot}`, { cwd: repoRoot }); }
    catch { try { fs.rmSync(worktreeRoot, { recursive: true, force: true }); } catch {} try { git("worktree prune", { cwd: repoRoot }); } catch {} }
    added = false;
  };
  process.on("SIGINT", () => { cleanup(); process.exit(130); });
  process.on("SIGTERM", () => { cleanup(); process.exit(130); });

  try {
    log.step(`creating baseline worktree: ${base}`);
    git(`worktree add --detach ${worktreeRoot} ${base}`, { cwd: repoRoot });
    added = true;
    const worktreeApp = path.join(worktreeRoot, appRel);

    if (cfg.install || args.install) {
      execSync(`${pm} install`, { cwd: worktreeRoot, stdio: "inherit" });
    } else {
      linkModules(repoRoot, worktreeRoot);
      if (appRel) linkModules(appDir, worktreeApp);
    }

    const common = { project, pm, deps, port, origin, scenarios: plan.scenarios, args: measureArgs, auth: cfg.auth, chromium };
    const before = await measureSide({ label: "Before", appDir: worktreeApp, repoRoot: worktreeRoot, ...common, runE2eHere: false });
    const afterRes = await measureSide({ label: "After", appDir, repoRoot, ...common, runE2eHere: true });

    const report = buildScenarioReport({ plan, before, afterRes, cfg, desktop });
    console.log(report.md);
    if (args.html) { const f = path.resolve("vitals-diff-report.html"); fs.writeFileSync(f, htmlWrap(report.md)); log.ok(`HTML: ${f}`); }
    if (args.json) console.log(JSON.stringify(report.json, null, 2));
    if (report.failed) process.exitCode = 2; // regressions or e2e failures → non-zero for CI
  } finally {
    cleanup();
  }
}

// ── combined report ────────────────────────────────────────────────────────
function buildScenarioReport({ plan, before, afterRes, cfg, desktop }) {
  let md = `\n📊 === vitals-diff report ===\n`;
  md += `base: ${plan.base} → after: ${plan.after}  ·  ${desktop ? "desktop" : "mobile"}  ·  runs ${plan.runs}\n`;
  const json = { base: plan.base, after: plan.after, scenarios: [] };
  let failed = false;

  for (const s of plan.scenarios) {
    const b = before.metricsByScenario[s.name];
    const a = afterRes.metricsByScenario[s.name];
    const thresholds = { ...cfg.thresholds, ...(s.thresholds || {}) };
    const violations = evaluateThresholds(b, a, thresholds);
    const e2e = afterRes.e2e[s.name];
    if (violations.length || (e2e && !e2e.ok)) failed = true;

    md += `\n### ${s.auth ? "🔒 " : ""}${s.name}  \`${s.route}\`\n`;
    md += `| Metric | Before | After | Diff |\n| :-- | :-: | :-: | :-: |\n`;
    md += `| Performance Score | ${b.score} | ${a.score} | ${diffCell(b.score, a.score, { lowerIsBetter: false, fmt: String })} |\n`;
    md += `| FCP | ${fmtMs(b.fcp)} | ${fmtMs(a.fcp)} | ${diffCell(b.fcp, a.fcp, { lowerIsBetter: true, fmt: fmtMs })} |\n`;
    md += `| LCP | ${fmtMs(b.lcp)} | ${fmtMs(a.lcp)} | ${diffCell(b.lcp, a.lcp, { lowerIsBetter: true, fmt: fmtMs })} |\n`;
    md += `| TBT | ${fmtMs(b.tbt)} | ${fmtMs(a.tbt)} | ${diffCell(b.tbt, a.tbt, { lowerIsBetter: true, fmt: fmtMs })} |\n`;
    md += `| Speed Index | ${fmtMs(b.si)} | ${fmtMs(a.si)} | ${diffCell(b.si, a.si, { lowerIsBetter: true, fmt: fmtMs })} |\n`;
    md += `| Bundle Size | ${fmtKB(b.bundle)} | ${fmtKB(a.bundle)} | ${diffCell(b.bundle, a.bundle, { lowerIsBetter: true, fmt: fmtKB })} |\n`;
    if (e2e && !e2e.skipped) md += `\ne2e: ${e2e.ok ? "✅ passed" : `❌ ${e2e.error}`}\n`;
    if (violations.length) md += `\n🔴 threshold violations: ${violations.join("; ")}\n`;
    json.scenarios.push({ name: s.name, route: s.route, before: b, after: a, e2e: e2e || null, violations });
  }
  md += `\n${failed ? "🔴 FAIL — regressions or e2e failures above." : "🟢 PASS — within thresholds."}\n`;
  json.failed = failed;
  return { md, json, failed };
}

function htmlWrap(md) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>vitals-diff</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;max-width:820px;margin:40px auto;padding:0 16px;color:#111}
pre{white-space:pre-wrap;background:#F5F5F5;padding:16px;border-radius:8px;border:1px solid #E5E5E5}</style></head>
<body><h1>📊 vitals-diff report</h1><pre>${md.replace(/</g, "&lt;")}</pre></body></html>`;
}

export { parseThreshold, evaluateThresholds, renderPlan, buildScenarioReport };

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((e) => { log.err(e.message); process.exit(1); });
}
