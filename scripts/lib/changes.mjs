/**
 * Change detection — decide which scenarios a change actually affects, so a
 * verify run measures the routes the user touched (plus critical ones) instead
 * of blindly re-measuring everything.
 *
 * Mapping is intentionally conservative: when in doubt, include the scenario.
 * It is better to over-measure than to miss a regression. The plan is always
 * shown to the user for confirmation before anything runs.
 */

import { execSync } from "node:child_process";
import path from "node:path";

function git(cmd, cwd) {
  try {
    return execSync(`git ${cmd}`, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

/** All files that differ between `base` and the current working tree (committed + uncommitted + untracked). */
export function getChangedFiles(repoRoot, base) {
  const out = new Set();
  const add = (s) => s.split("\n").map((l) => l.trim()).filter(Boolean).forEach((f) => out.add(f));
  add(git(`diff --name-only ${base}...HEAD`, repoRoot)); // committed on this branch
  add(git(`diff --name-only HEAD`, repoRoot)); // unstaged
  add(git(`diff --name-only --cached`, repoRoot)); // staged
  add(git(`ls-files --others --exclude-standard`, repoRoot)); // untracked
  return [...out];
}

// Paths that, when changed, plausibly affect many routes at once.
const SHARED_RE = /(^|\/)(components?|lib|libs|utils|hooks|styles?|layout|providers?|context|store|theme|packages|shared|middleware|next\.config|tailwind\.config|tsconfig|package\.json|pnpm-lock|globals?\.css)(\/|\.|$)/i;

// Next.js / common route file → URL path. Best-effort.
function fileToRoutePath(file, appRel) {
  let f = file;
  if (appRel && f.startsWith(appRel + "/")) f = f.slice(appRel.length + 1);
  // app router: app/(group)/foo/bar/page.tsx -> /foo/bar   (strip (group), route groups)
  let m = f.match(/(^|\/)app\/(.*)\/(page|route|layout)\.(t|j)sx?$/);
  if (m) {
    const segs = m[2].split("/").filter((s) => s && !/^\(.*\)$/.test(s));
    return "/" + segs.join("/");
  }
  // pages router: pages/foo/bar.tsx -> /foo/bar ; pages/index.tsx -> /
  m = f.match(/(^|\/)pages\/(.*)\.(t|j)sx?$/);
  if (m) {
    let p = m[2].replace(/\/index$/, "").replace(/^index$/, "");
    return "/" + p;
  }
  return null;
}

// Does a route path match a scenario route, ignoring locale/dynamic segments?
function routeMatches(changedRoutePath, scenarioRoute) {
  const norm = (r) =>
    r.split("/").filter(Boolean).map((s) => (/^\[.*\]$/.test(s) ? "*" : s));
  const a = norm(changedRoutePath);
  const b = norm(scenarioRoute);
  // compare from the end so a leading locale segment (e.g. /ko) doesn't block a match
  const len = Math.min(a.length, b.length);
  if (len === 0) return a.length === b.length; // both root
  for (let i = 1; i <= len; i++) {
    const x = a[a.length - i];
    const y = b[b.length - i];
    if (x === "*" || y === "*") continue;
    if (x !== y) return false;
  }
  return true;
}

function fileMatchesGlobs(file, globs, dir) {
  return globs.some((g) => {
    const rel = path.relative(dir, path.resolve(dir, g));
    // crude glob: support trailing ** and * within a segment
    const re = new RegExp(
      "^" +
        rel
          .replace(/[.+^${}()|[\]\\]/g, "\\$&")
          .replace(/\*\*/g, "::DSTAR::")
          .replace(/\*/g, "[^/]*")
          .replace(/::DSTAR::/g, ".*") +
        "$"
    );
    return re.test(file);
  });
}

/**
 * Select affected scenarios from a change set.
 * @returns {{ selected, broadImpact, reasons }}
 */
export function selectScenarios({ changedFiles, scenarios, appRel = "", configDir }) {
  if (!changedFiles.length) {
    // no diff (e.g. base == HEAD elsewhere) → run everything, note it
    return { selected: scenarios, broadImpact: true, reasons: new Map(scenarios.map((s) => [s.name, "no change set — running all"])) };
  }

  const broadImpact = changedFiles.some((f) => SHARED_RE.test(f));
  const changedRoutes = changedFiles.map((f) => fileToRoutePath(f, appRel)).filter(Boolean);

  const reasons = new Map();
  const selected = scenarios.filter((s) => {
    // 1) explicit file deps win
    if (s.files) {
      if (changedFiles.some((f) => fileMatchesGlobs(f, s.files, configDir))) {
        reasons.set(s.name, "declared file dependency changed");
        return true;
      }
    }
    // 2) a changed page file maps to this route
    if (changedRoutes.some((r) => routeMatches(r, s.route))) {
      reasons.set(s.name, "route file changed");
      return true;
    }
    // 3) broad/shared change → include critical scenarios
    if (broadImpact && s.critical) {
      reasons.set(s.name, "shared code changed (critical route)");
      return true;
    }
    return false;
  });

  // Fallback: a broad change but nothing matched a route and no criticals set →
  // run everything rather than measure nothing.
  if (!selected.length && broadImpact) {
    scenarios.forEach((s) => reasons.set(s.name, "shared code changed — no route map, running all"));
    return { selected: scenarios, broadImpact, reasons };
  }

  return { selected, broadImpact, reasons };
}
