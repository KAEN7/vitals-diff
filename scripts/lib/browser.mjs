/**
 * Playwright layer — handles the things Lighthouse alone can't:
 *   1. Logging in once and capturing the session (cookies + storageState).
 *   2. Running declarative e2e steps/assertions against a route.
 *
 * The captured cookies are fed to Lighthouse via `extraHeaders.Cookie` so the
 * performance measurement runs as an authenticated user (works for cookie-based
 * SSR sessions such as Supabase SSR). storageState is reused for the e2e pass.
 *
 * Browsers are pre-installed in this kind of environment (PLAYWRIGHT_BROWSERS_PATH);
 * we never trigger a browser download. The `playwright` package itself is
 * lazily installed next to the engine on first use, like the Lighthouse deps.
 */

import { execSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const engineDir = path.resolve(__dirname, "..");

const log = (m) => console.error(`  \x1b[2m${m}\x1b[0m`);

/** Lazy-install + load Playwright's chromium. */
export async function loadPlaywright() {
  try {
    require.resolve("playwright");
  } catch {
    log("installing playwright (browser download skipped — using pre-installed)");
    execSync("npm install playwright@^1 --no-audit --no-fund --loglevel=error", {
      cwd: engineDir,
      stdio: "inherit",
      env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1" },
    });
  }
  const { chromium } = await import("playwright");
  return chromium;
}

// Prefer an explicit Chrome, then a pre-installed Playwright Chromium (managed
// environments ship one and skip browser downloads), else let Playwright resolve
// its own bundled browser.
function resolveExecutable() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const browsersRoot = process.env.PLAYWRIGHT_BROWSERS_PATH || "/opt/pw-browsers";
  const candidates = [
    path.join(browsersRoot, "chromium"), // common symlink to the chrome binary
    "/opt/pw-browsers/chromium",
  ];
  for (const c of candidates) {
    try { if (fs.existsSync(c) && fs.statSync(c).isFile()) return c; } catch {}
  }
  return null;
}

function launchOpts() {
  const opts = { headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] };
  const exe = resolveExecutable();
  if (exe) opts.executablePath = exe;
  return opts;
}

/**
 * Run a list of declarative steps against a Playwright page.
 * Supported steps:
 *   { goto: '/path' }                 navigate (relative to baseUrl)
 *   { fill: 'selector', value: '..' } type into an input
 *   { click: 'selector' }             click
 *   { press: 'selector', key: 'Enter' }
 *   { waitForUrl: '/glob' }           wait for navigation
 *   { waitForSelector: 'selector' }
 *   { waitMs: 500 }
 *   { expectVisible: 'selector' }     assertion → throws on failure
 *   { expectText: 'selector', text: '..' }
 */
async function runSteps(page, steps, baseUrl) {
  for (const step of steps) {
    if (step.goto != null) await page.goto(baseUrl + step.goto, { waitUntil: "domcontentloaded" });
    else if (step.fill != null) await page.fill(step.fill, String(step.value ?? ""));
    else if (step.click != null) await page.click(step.click);
    else if (step.press != null) await page.press(step.press, step.key || "Enter");
    else if (step.waitForUrl != null) await page.waitForURL(step.waitForUrl.includes("*") ? step.waitForUrl : `**${step.waitForUrl}`, { timeout: 20000 });
    else if (step.waitForSelector != null) await page.waitForSelector(step.waitForSelector, { timeout: 20000 });
    else if (step.waitMs != null) await page.waitForTimeout(step.waitMs);
    else if (step.expectVisible != null) {
      const ok = await page.locator(step.expectVisible).first().isVisible().catch(() => false);
      if (!ok) throw new Error(`expectVisible failed: ${step.expectVisible}`);
    } else if (step.expectText != null) {
      await page.waitForSelector(step.expectText, { timeout: 20000 });
      const txt = (await page.locator(step.expectText).first().textContent()) || "";
      if (!txt.includes(step.text)) throw new Error(`expectText failed: "${step.text}" not in "${txt.trim().slice(0, 80)}"`);
    } else {
      throw new Error(`unknown e2e step: ${JSON.stringify(step)}`);
    }
  }
}

/** Build a `Cookie` request-header string for cookies that apply to `origin`. */
export function cookiesToHeader(cookies, origin) {
  const { hostname } = new URL(origin);
  return cookies
    .filter((c) => {
      const d = (c.domain || "").replace(/^\./, "");
      return !d || hostname === d || hostname.endsWith("." + d);
    })
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

/**
 * Log in once and return the session.
 * @returns {{ cookies, storageState, cookieHeader }}
 */
export async function login(chromium, { baseUrl, auth }) {
  // OAuth / SSO apps can't be scripted with fill/click. Capture a logged-in
  // session once (e.g. `playwright codegen --save-storage=state.json`), point
  // `auth.storageStatePath` at it (gitignored!), and we reuse it directly.
  if (auth.storageStatePath) {
    const storageState = JSON.parse(fs.readFileSync(auth.storageStatePath, "utf8"));
    const cookies = storageState.cookies || [];
    return { cookies, storageState, cookieHeader: cookiesToHeader(cookies, baseUrl) };
  }
  const browser = await chromium.launch(launchOpts());
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(baseUrl + (auth.loginUrl || "/login"), { waitUntil: "domcontentloaded" });
    await runSteps(page, auth.steps, baseUrl);
    if (auth.waitAfterLoginMs) await page.waitForTimeout(auth.waitAfterLoginMs);
    const storageState = await context.storageState();
    const cookies = storageState.cookies || [];
    return { cookies, storageState, cookieHeader: cookiesToHeader(cookies, baseUrl) };
  } finally {
    await browser.close();
  }
}

/**
 * Run a scenario's e2e steps against `route`. Returns { ok, error }.
 * Navigates to the route first, then runs the steps.
 */
export async function runE2e(chromium, { baseUrl, route, steps, storageState }) {
  if (!steps || !steps.length) return { ok: true, error: null, skipped: true };
  const browser = await chromium.launch(launchOpts());
  try {
    const context = await browser.newContext(storageState ? { storageState } : {});
    const page = await context.newPage();
    await page.goto(baseUrl + route, { waitUntil: "domcontentloaded" });
    await runSteps(page, steps, baseUrl);
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    await browser.close();
  }
}
