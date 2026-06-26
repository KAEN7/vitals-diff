/**
 * vitals-diff config loader.
 *
 * Loads a `vitals-diff.config.{mjs,js,json}` describing scenarios, auth, and
 * thresholds, then normalizes it into a stable shape the runner consumes.
 *
 * Secrets are NEVER stored in the config file. String values may reference
 * environment variables with `$VAR` or `${VAR}` and are resolved at load time
 * (e.g. `value: '$E2E_PASSWORD'`).
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const CONFIG_NAMES = [
  "vitals-diff.config.mjs",
  "vitals-diff.config.js",
  "vitals-diff.config.json",
];

/** Resolve `$VAR` / `${VAR}` references in any string, recursively over objects. */
export function interpolateEnv(value, env = process.env) {
  if (typeof value === "string") {
    return value.replace(/\$\{(\w+)\}|\$(\w+)/g, (_, a, b) => {
      const key = a || b;
      return env[key] != null ? env[key] : "";
    });
  }
  if (Array.isArray(value)) return value.map((v) => interpolateEnv(v, env));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = interpolateEnv(v, env);
    return out;
  }
  return value;
}

/** Find a config file starting at `cwd` and walking up to the git root / fs root. */
export function findConfig(cwd, explicit) {
  if (explicit) {
    const p = path.resolve(cwd, explicit);
    if (!fs.existsSync(p)) throw new Error(`config not found: ${p}`);
    return p;
  }
  let dir = path.resolve(cwd);
  while (true) {
    for (const name of CONFIG_NAMES) {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) return p;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function normalizeScenario(s, i) {
  if (!s || typeof s !== "object") throw new Error(`scenario[${i}] must be an object`);
  if (!s.route) throw new Error(`scenario[${i}] is missing "route"`);
  return {
    name: s.name || s.route,
    route: s.route,
    auth: Boolean(s.auth),
    // optional explicit dependency globs — when present, change-detection uses
    // these instead of route heuristics.
    files: Array.isArray(s.files) ? s.files : null,
    // mark as always-run on broad/shared changes
    critical: Boolean(s.critical),
    // declarative Playwright e2e steps run against this route (After side)
    e2e: Array.isArray(s.e2e) ? s.e2e : [],
    // per-scenario threshold override
    thresholds: s.thresholds || null,
  };
}

function normalizeAuth(auth) {
  if (!auth) return null;
  return {
    loginUrl: auth.loginUrl || "/login",
    // declarative login steps (fill/click/waitForUrl/...) OR a storageState path
    steps: Array.isArray(auth.steps) ? auth.steps : [],
    storageStatePath: auth.storageStatePath || null,
    // origin cookies live on; defaults to the served origin
    waitAfterLoginMs: auth.waitAfterLoginMs || 0,
  };
}

/** Load + normalize the config. Returns null if none found. */
export async function loadConfig({ cwd = process.cwd(), configPath, env = process.env } = {}) {
  const file = findConfig(cwd, configPath);
  if (!file) return null;

  let raw;
  if (file.endsWith(".json")) {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } else {
    const mod = await import(pathToFileURL(file).href);
    raw = mod.default ?? mod.config ?? mod;
  }

  raw = interpolateEnv(raw, env);

  const scenarios = (raw.scenarios || []).map(normalizeScenario);
  if (!scenarios.length) throw new Error(`config has no scenarios: ${file}`);

  return {
    file,
    dir: path.dirname(file),
    base: raw.base || "main",
    app: raw.app || ".",
    buildCmd: raw.buildCmd || null,
    runs: raw.runs || 3,
    desktop: Boolean(raw.desktop),
    install: Boolean(raw.install),
    thresholds: raw.thresholds || {},
    auth: normalizeAuth(raw.auth),
    scenarios,
  };
}
