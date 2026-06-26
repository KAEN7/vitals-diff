#!/usr/bin/env node
/**
 * vitals-diff — before/after performance & bundle comparison engine
 *
 * Measures the Lighthouse metrics + bundle size of the base branch (Before) and
 * the current working tree (After), then prints a markdown scoreboard.
 *
 * Design
 *  - Uses `git worktree` to check out the base branch into a separate directory,
 *    so the user's working tree / branch / uncommitted changes are never touched
 *    (no git stash needed).
 *  - Supports both single repos and monorepos by separating the "git root"
 *    (the worktree unit) from the "app directory" (the build/measure unit).
 *
 * Usage:
 *   node compare-perf.mjs [options]            # run from the app directory to measure
 *
 * Options:
 *   --app <dir>       App directory to build/measure   [default: current dir]
 *   --base <branch>   Baseline branch to compare       [default: main]
 *   --route <path>    Route to measure                 [default: /]
 *   --runs <n>        Lighthouse runs (median)         [default: 3]
 *   --port <n>        Server port                      [default: auto free port]
 *   --build-cmd <c>   Custom build command (run from git root), e.g. monorepo turbo
 *                     e.g. --build-cmd "pnpm --filter myapp build"
 *   --desktop         Desktop form factor              [default: mobile]
 *   --install         Clean-install deps in the worktree (when branches differ in deps)
 *   --html            Save the report to vitals-diff-report.html
 *   --json            Print the result as JSON to stdout (for CI)
 *
 * Env:
 *   CHROME_PATH       Path to the headless Chrome binary (if auto-detection fails)
 */

import { execSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { get as httpGet } from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import os from "node:os";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── logging ────────────────────────────────────────────────────────────────
const C = { reset: "\x1b[0m", dim: "\x1b[2m", cyan: "\x1b[36m", green: "\x1b[32m", yellow: "\x1b[33m", red: "\x1b[31m" };
const log = {
  step: (m) => console.error(`\n${C.cyan}▶ ${m}${C.reset}`),
  info: (m) => console.error(`  ${C.dim}${m}${C.reset}`),
  ok: (m) => console.error(`  ${C.green}✓${C.reset} ${m}`),
  warn: (m) => console.error(`  ${C.yellow}!${C.reset} ${m}`),
  err: (m) => console.error(`  ${C.red}✗${C.reset} ${m}`),
};

// ── arg parsing ──────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const args = { base: "main", route: "/", runs: 3, desktop: false, install: false, html: false, json: false, app: process.cwd() };
  for (let i = 2; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, "");
    const next = () => argv[++i];
    switch (key) {
      case "app": args.app = path.resolve(next()); break;
      case "base": args.base = next(); break;
      case "route": args.route = next(); break;
      case "runs": args.runs = Math.max(1, parseInt(next(), 10) || 1); break;
      case "port": args.port = parseInt(next(), 10); break;
      case "build-cmd": args.buildCmd = next(); break;
      case "desktop": args.desktop = true; break;
      case "install": args.install = true; break;
      case "html": args.html = true; break;
      case "json": args.json = true; break;
      default: log.warn(`unknown option: --${key}`);
    }
  }
  return args;
}

// ── lazy-install + dynamic load of measurement deps ──────────────────────────
async function loadDeps() {
  const need = ["lighthouse", "chrome-launcher"];
  const missing = need.filter((m) => { try { require.resolve(m); return false; } catch { return true; } });
  if (missing.length) {
    log.step(`installing measurement deps (${missing.join(", ")})`);
    execSync("npm install --no-audit --no-fund --loglevel=error", { cwd: __dirname, stdio: "inherit" });
  }
  const chromeLauncher = await import("chrome-launcher");
  const lighthouse = (await import("lighthouse")).default;
  return { chromeLauncher, lighthouse };
}

// ── git helper ───────────────────────────────────────────────────────────────
function git(cmd, opts = {}) {
  return execSync(`git ${cmd}`, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], ...opts }).trim();
}

// ── package manager / framework detection ────────────────────────────────────
function detectPackageManager(root) {
  if (fs.existsSync(path.join(root, "pnpm-lock.yaml"))) return "pnpm";
  if (fs.existsSync(path.join(root, "yarn.lock"))) return "yarn";
  return "npm";
}

function readPkg(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")); } catch { return {}; }
}

/**
 * Detect the project type of the app directory.
 *  - next   : .next build, served with `next start`
 *  - static : Vite/CRA etc., dist|build output served by the built-in static server
 */
function detectProject(appDir) {
  const pkg = readPkg(appDir);
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const has = (re) => fs.existsSync(appDir) && fs.readdirSync(appDir).some((f) => re.test(f));

  if (deps.next || has(/^next\.config\./)) return { framework: "Next.js", serve: "next", bundleDir: ".next/static" };
  if (deps.vite || has(/^vite\.config\./)) return { framework: "Vite", serve: "static", outDir: "dist", bundleDir: "dist" };
  if (deps["react-scripts"]) return { framework: "CRA", serve: "static", outDir: "build", bundleDir: "build/static" };
  for (const d of ["dist", "build"]) {
    if (fs.existsSync(path.join(appDir, d))) return { framework: "React (static)", serve: "static", outDir: d, bundleDir: d };
  }
  throw new Error("Could not detect the framework. Run from a Next.js/Vite/CRA app directory or pass --app.");
}

// ── build ────────────────────────────────────────────────────────────────────
function buildApp({ appDir, repoRoot, pm, buildCmd }) {
  if (buildCmd) {
    log.info(`${buildCmd} (cwd: git root)`);
    execSync(buildCmd, { cwd: repoRoot, stdio: "inherit" });
    return;
  }
  const pkg = readPkg(appDir);
  if (!pkg.scripts || !pkg.scripts.build) {
    throw new Error(`No "build" script in ${appDir}. Pass --build-cmd to specify a build command.`);
  }
  log.info(`${pm} run build (${appDir})`);
  execSync(`${pm} run build`, { cwd: appDir, stdio: "inherit" });
}

// ── node_modules linking (root + app level, handles hoisting) ────────────────
function linkModules(srcDir, dstDir) {
  const src = path.join(srcDir, "node_modules");
  const dst = path.join(dstDir, "node_modules");
  if (fs.existsSync(src) && !fs.existsSync(dst)) {
    fs.symlinkSync(src, dst, "junction");
    return true;
  }
  return false;
}

// ── next binary resolution (app → root, handles hoisting) ────────────────────
function resolveNextBin(appDir, repoRoot) {
  for (const base of [appDir, repoRoot]) {
    const bin = path.join(base, "node_modules", ".bin", "next");
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error("Could not find the next binary. Make sure deps are installed (--install).");
}

// ── port / server ────────────────────────────────────────────────────────────
function findFreePort(start = 41000) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(start, () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}

const MIME = {
  ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".gif": "image/gif", ".ico": "image/x-icon", ".woff": "font/woff",
  ".woff2": "font/woff2", ".ttf": "font/ttf", ".map": "application/json", ".webp": "image/webp",
};

/** Built-in static server (with SPA index.html fallback). Returns a stop function. */
function startStaticServer(rootDir, port) {
  const indexFile = path.join(rootDir, "index.html");
  const server = createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
    let filePath = path.join(rootDir, urlPath);
    try {
      if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) filePath = path.join(filePath, "index.html");
      if (!fs.existsSync(filePath)) filePath = indexFile; // SPA fallback
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      fs.createReadStream(filePath).pipe(res);
    } catch {
      res.writeHead(500); res.end("server error");
    }
  });
  server.listen(port);
  return () => new Promise((r) => server.close(() => r()));
}

/** Next.js server (runs the local next binary directly). Returns a stop function. */
function startNextServer(appDir, repoRoot, port) {
  const bin = resolveNextBin(appDir, repoRoot);
  const child = spawn(bin, ["start", "-p", String(port)], { cwd: appDir, detached: true, stdio: "ignore" });
  child.unref();
  return () => new Promise((r) => { try { process.kill(-child.pid, "SIGTERM"); } catch {} setTimeout(r, 300); });
}

function waitForServer(port, timeoutMs = 60000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const req = httpGet({ host: "127.0.0.1", port, path: "/", timeout: 2000 }, (res) => { res.destroy(); resolve(); });
      const retry = () => (Date.now() - start > timeoutMs ? reject(new Error("server start timeout")) : setTimeout(tick, 400));
      req.on("error", retry);
      req.on("timeout", () => { req.destroy(); retry(); });
    };
    tick();
  });
}

// ── Lighthouse ────────────────────────────────────────────────────────────────
function median(nums) {
  const s = [...nums].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

async function runLighthouse({ chromeLauncher, lighthouse }, url, { runs, desktop, extraHeaders }) {
  const chrome = await chromeLauncher.launch({
    chromeFlags: ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
    chromePath: process.env.CHROME_PATH || undefined,
  });
  try {
    const samples = [];
    for (let i = 0; i < runs; i++) {
      const { lhr } = await lighthouse(url, {
        port: chrome.port, output: "json", logLevel: "error", onlyCategories: ["performance"],
        formFactor: desktop ? "desktop" : "mobile",
        screenEmulation: desktop ? { mobile: false, width: 1350, height: 940, deviceScaleFactor: 1, disabled: false } : undefined,
        ...(extraHeaders && Object.keys(extraHeaders).length ? { extraHeaders } : {}),
      });
      samples.push({
        score: Math.round((lhr.categories.performance.score || 0) * 100),
        fcp: lhr.audits["first-contentful-paint"].numericValue,
        lcp: lhr.audits["largest-contentful-paint"].numericValue,
        tbt: lhr.audits["total-blocking-time"].numericValue,
        si: lhr.audits["speed-index"].numericValue,
        cls: lhr.audits["cumulative-layout-shift"].numericValue,
      });
      log.info(`run ${i + 1}/${runs}: score ${samples[i].score}`);
    }
    const out = {};
    for (const k of ["score", "fcp", "lcp", "tbt", "si", "cls"]) out[k] = median(samples.map((s) => s[k]));
    return out;
  } finally {
    await chrome.kill();
  }
}

// ── bundle size ──────────────────────────────────────────────────────────────
function dirSize(dir) {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) total += dirSize(full);
    else if (e.isFile()) total += fs.statSync(full).size;
  }
  return total;
}

// ── measure one side (Before/After) ──────────────────────────────────────────
async function measure(label, ctx) {
  const { appDir, repoRoot, project, pm, deps, port, url, args } = ctx;
  let stop = null;
  try {
    log.step(`[${label}] build`);
    buildApp({ appDir, repoRoot, pm, buildCmd: args.buildCmd });

    log.step(`[${label}] start server (port ${port})`);
    stop = project.serve === "next"
      ? startNextServer(appDir, repoRoot, port)
      : startStaticServer(path.join(appDir, project.outDir), port);
    await waitForServer(port);
    log.ok(`server ready: ${url}`);

    log.step(`[${label}] Lighthouse x${args.runs}`);
    const metrics = await runLighthouse(deps, url, { runs: args.runs, desktop: args.desktop });
    metrics.bundle = dirSize(path.join(appDir, project.bundleDir));
    log.ok(`[${label}] done (score ${metrics.score}, bundle ${(metrics.bundle / 1024).toFixed(0)}KB)`);
    return metrics;
  } finally {
    if (stop) await stop();
  }
}

// ── report ────────────────────────────────────────────────────────────────────
const fmtMs = (ms) => (ms == null ? "-" : ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`);
const fmtKB = (b) => (b ? `${(b / 1024).toFixed(0)} KB` : "-");

function diffCell(before, after, { lowerIsBetter, fmt }) {
  if (before == null || after == null) return "-";
  const d = after - before;
  if (Math.abs(d) < 1e-9) return "⚪ 0";
  const improved = lowerIsBetter ? d < 0 : d > 0;
  return `${improved ? "🟢" : "🔴"} ${d > 0 ? "+" : "-"}${fmt(Math.abs(d))}`;
}

function buildReport(before, after, meta) {
  const rows = [
    ["Performance Score", String(before.score), String(after.score), diffCell(before.score, after.score, { lowerIsBetter: false, fmt: (v) => String(v) })],
    ["First Contentful Paint", fmtMs(before.fcp), fmtMs(after.fcp), diffCell(before.fcp, after.fcp, { lowerIsBetter: true, fmt: fmtMs })],
    ["Largest Contentful Paint", fmtMs(before.lcp), fmtMs(after.lcp), diffCell(before.lcp, after.lcp, { lowerIsBetter: true, fmt: fmtMs })],
    ["Total Blocking Time", fmtMs(before.tbt), fmtMs(after.tbt), diffCell(before.tbt, after.tbt, { lowerIsBetter: true, fmt: fmtMs })],
    ["Speed Index", fmtMs(before.si), fmtMs(after.si), diffCell(before.si, after.si, { lowerIsBetter: true, fmt: fmtMs })],
    ["Bundle Size", fmtKB(before.bundle), fmtKB(after.bundle), diffCell(before.bundle, after.bundle, { lowerIsBetter: true, fmt: fmtKB })],
  ];
  let md = `\n📊 === Before / After Performance Report ===\n`;
  md += `${meta.framework} · route ${meta.route} · ${meta.desktop ? "desktop" : "mobile"} · runs ${meta.runs}\n\n`;
  md += `| Metric | Before (${meta.base}) | After (${meta.after}) | Diff |\n| :--- | :---: | :---: | :---: |\n`;
  for (const r of rows) md += `| ${r[0]} | ${r[1]} | ${r[2]} | ${r[3]} |\n`;
  return md;
}

function writeHtml(md, meta) {
  const file = path.resolve("vitals-diff-report.html");
  fs.writeFileSync(file,
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>vitals-diff · ${meta.framework}</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;max-width:760px;margin:40px auto;padding:0 16px;color:#111}
pre{white-space:pre-wrap;background:#F5F5F5;padding:16px;border-radius:8px;border:1px solid #E5E5E5}</style></head>
<body><h1>📊 Before / After Performance</h1><pre>${md.replace(/</g, "&lt;")}</pre></body></html>`);
  return file;
}

// ── main ──────────────────────────────────────────────────────────────────────
async function main() {
  const args = parseArgs(process.argv);
  const appDir = args.app;

  // Determine the git root (worktree unit). The app may be a subdirectory of it.
  let repoRoot;
  try {
    repoRoot = git("rev-parse --show-toplevel", { cwd: appDir });
  } catch {
    throw new Error("Not a git repo. Run inside a git-managed project.");
  }
  const appRel = path.relative(repoRoot, appDir); // "" means single-repo root

  const originalRef = git("rev-parse --abbrev-ref HEAD", { cwd: repoRoot });
  const afterLabel = originalRef === "HEAD" ? git("rev-parse --short HEAD", { cwd: repoRoot }) : originalRef;
  if (afterLabel === args.base) throw new Error(`Current branch equals the baseline (${args.base}). Run from a feature branch.`);
  try { git(`rev-parse --verify ${args.base}`, { cwd: repoRoot }); }
  catch { throw new Error(`Baseline branch '${args.base}' not found. Specify one with --base.`); }

  const pm = detectPackageManager(repoRoot);
  const project = detectProject(appDir);
  const port = args.port || (await findFreePort());
  const url = `http://127.0.0.1:${port}${args.route.startsWith("/") ? "" : "/"}${args.route}`;
  log.info(`framework: ${project.framework} · package manager: ${pm} · app: ${appRel || "(repo root)"} · port: ${port}`);

  const deps = await loadDeps();

  // Create the worktree (for Before; the whole monorepo gets checked out)
  const worktreeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vitals-diff-"));
  let worktreeAdded = false;
  const cleanup = () => {
    if (!worktreeAdded) return;
    try { git(`worktree remove --force ${worktreeRoot}`, { cwd: repoRoot }); }
    catch {
      try { fs.rmSync(worktreeRoot, { recursive: true, force: true }); } catch {}
      try { git("worktree prune", { cwd: repoRoot }); } catch {}
    }
    worktreeAdded = false;
  };
  const onSignal = () => { cleanup(); process.exit(130); };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    log.step(`creating baseline worktree: ${args.base}`);
    git(`worktree add --detach ${worktreeRoot} ${args.base}`, { cwd: repoRoot });
    worktreeAdded = true;

    const worktreeApp = path.join(worktreeRoot, appRel);

    // Link node_modules: both root (hoisting) and app level (pnpm workspaces)
    if (args.install) {
      log.info(`clean install in worktree (${pm}, root)`);
      execSync(`${pm} install`, { cwd: worktreeRoot, stdio: "inherit" });
    } else {
      const linkedRoot = linkModules(repoRoot, worktreeRoot);
      const linkedApp = appRel ? linkModules(appDir, worktreeApp) : false;
      log.info(`linked node_modules (root:${linkedRoot ? "o" : "x"}${appRel ? `, app:${linkedApp ? "o" : "x"}` : ""}) · use --install if deps changed`);
    }

    // Before → worktree(base), After → original (working tree)
    const before = await measure("Before", { appDir: worktreeApp, repoRoot: worktreeRoot, project, pm, deps, port, url, args });
    const after = await measure("After", { appDir, repoRoot, project, pm, deps, port, url, args });

    const meta = { framework: project.framework, base: args.base, after: afterLabel, route: args.route, desktop: args.desktop, runs: args.runs };
    const report = buildReport(before, after, meta);
    console.log(report);
    if (args.html) log.ok(`HTML: ${writeHtml(report, meta)}`);
    if (args.json) console.log(JSON.stringify({ before, after, meta }, null, 2));
  } finally {
    cleanup();
  }
}

// ── exports (reused by verify.mjs / scenario runner) ─────────────────────────
export {
  loadDeps, git, detectPackageManager, detectProject, readPkg, buildApp,
  linkModules, resolveNextBin, findFreePort, startStaticServer, startNextServer,
  waitForServer, runLighthouse, dirSize, median, buildReport, diffCell,
  fmtMs, fmtKB, log,
};

// Run the simple single-route CLI only when invoked directly.
const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((e) => { log.err(e.message); process.exit(1); });
}
