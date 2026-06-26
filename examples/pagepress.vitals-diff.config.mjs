/**
 * Example vitals-diff config for the Arinaru `pagepress` app (a Next.js app in a
 * pnpm/turbo monorepo). Copy to `apps/pagepress/vitals-diff.config.mjs` and adjust.
 *
 * Run from the repo (feature branch):
 *   node <plugin>/scripts/verify.mjs --config apps/pagepress/vitals-diff.config.mjs --plan
 *   node <plugin>/scripts/verify.mjs --config apps/pagepress/vitals-diff.config.mjs
 *
 * ⚠️ Arinaru note: dev points at the SAME prod Supabase. Authenticated scenarios
 * will hit real data — use a dedicated TEST account / isolated project, never a
 * real user. Keep credentials and any storageState file OUT of git.
 */
export default {
  base: "main",
  app: "apps/pagepress",
  // internal workspace deps must be built; run the build from the repo root via turbo/pnpm
  buildCmd: "pnpm --filter pagepress build",
  runs: 3,
  thresholds: {
    perfScore: -3, // After score may drop at most 3 points
    lcp: "+10%", // LCP may grow at most 10%
    tbt: "+50ms",
    bundle: "+5%",
  },

  // --- Public routes (safe, no login) — validated first ---
  scenarios: [
    { name: "마케팅 홈", route: "/en", auth: false, critical: true,
      e2e: [{ expectVisible: "text=PagePress" }] },
    { name: "가격", route: "/en/pricing", auth: false, critical: true },
    { name: "블로그", route: "/en/blog", auth: false },
    { name: "무료도구", route: "/en/free-tools", auth: false },
    { name: "트렌딩", route: "/en/trending", auth: false },

    // --- Authenticated route (enable once a safe TEST session exists) ---
    // pagepress uses Google OAuth, so scripted fill/click login won't work.
    // Capture a logged-in session once and reference it via auth.storageStatePath below.
    // {
    //   name: "예약 발행",
    //   route: "/en/<TEST_USER_ID>/scheduled",
    //   auth: true,
    //   files: ["apps/pagepress/app/**/scheduled/**"], // only re-measured when this area changes
    //   e2e: [{ expectVisible: "text=예약" }],
    // },
  ],

  // Uncomment for the authenticated scenario above:
  // auth: {
  //   // one-time: npx playwright codegen <dev-url> --save-storage=apps/pagepress/.vitals-auth.json
  //   storageStatePath: "apps/pagepress/.vitals-auth.json", // add to .gitignore
  // },
};
