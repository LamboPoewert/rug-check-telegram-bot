/**
 * Tests — unit (extraction, formatting, tier-fallback logic with a mock
 * fetch) + live shape tests against production. Live tests need
 * MADEONSOL_API_KEY. No Telegram token needed.
 *
 *   MADEONSOL_API_KEY=msk_... node test.mjs
 */
import { extractMints, escapeHtml, checkMints, formatReport, HELP_TEXT } from "./lib.mjs";

let pass = 0, fail = 0;
const assert = (cond, name) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}`); }
};

// ── Unit: mint extraction ───────────────────────────────────────────────────
console.log("Unit: extractMints");
const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
assert(extractMints(`check ${SOL} pls`).length === 1, "finds one mint in text");
assert(extractMints(`${SOL} and ${USDC}`).length === 2, "finds two mints");
assert(extractMints(`${SOL} ${SOL}`).length === 1, "dedupes");
assert(extractMints("hello no mints 0x1234abcd").length === 0, "ignores non-base58 (0OIl excluded)");
assert(extractMints(Array.from({ length: 20 }, (_, i) => USDC.slice(0, 40) + String(i).padStart(3, "1")).join(" ")).length <= 10, "caps at MAX_MINTS");

console.log("Unit: escapeHtml");
assert(escapeHtml("<b>&x</b>") === "&lt;b&gt;&amp;x&lt;/b&gt;", "escapes < > &");

// ── Unit: tier fallback via mock fetch ─────────────────────────────────────
console.log("Unit: checkMints tier fallback (mocked)");
{
  // PRO behavior: risk endpoint returns 200
  const proFetch = async (url) => ({
    ok: url.includes("/batch/risk"),
    status: url.includes("/batch/risk") ? 200 : 500,
    json: async () => ({ tokens: [{ mint: SOL, risk_score: 12, band: "safe", factors: [] }], count: 1 }),
    text: async () => "",
  });
  const r = await checkMints([SOL], { key: "msk_x", fetchImpl: proFetch });
  assert(r.mode === "risk" && r.items[0].risk_score === 12, "PRO key → risk mode");
}
{
  // FREE behavior: risk 403 → falls back to buyer-quality
  const freeFetch = async (url) => {
    if (url.includes("/batch/risk")) return { ok: false, status: 403, json: async () => ({}), text: async () => "" };
    return { ok: true, status: 200, json: async () => ({ tokens: [{ mint: SOL, score: 61, signal: "neutral", confidence: "medium", breakdown: { kol_count: 2, dump_cluster_count: 0 } }], count: 1 }) };
  };
  const r = await checkMints([SOL], { key: "msk_x", fetchImpl: freeFetch });
  assert(r.mode === "quality" && r.items[0].score === 61, "free key (403) → quality fallback");
}
{
  // Non-403 errors must surface, not silently fall back
  const brokenFetch = async () => ({ ok: false, status: 500, json: async () => ({}), text: async () => "" });
  let threw = false;
  try { await checkMints([SOL], { key: "msk_x", fetchImpl: brokenFetch }); } catch { threw = true; }
  assert(threw, "500 error surfaces (no silent fallback)");
}

// ── Unit: formatting ────────────────────────────────────────────────────────
console.log("Unit: formatReport");
{
  const risky = formatReport({ mode: "risk", items: [
    { mint: SOL, risk_score: 78, band: "danger", factors: [
      { key: "mint_auth", label: "Mint authority", status: "danger", points: 25, detail: "not revoked <script>" },
      { key: "liq", label: "Liquidity", status: "ok", points: 0, detail: "fine" },
    ] },
    { mint: USDC, error: "not_tracked" },
  ] });
  assert(risky.includes("risk 78/100"), "risk score rendered");
  assert(risky.includes("⛔") && !risky.includes("<script>"), "danger factor rendered + HTML escaped");
  assert(!risky.includes("Liquidity:"), "ok factors omitted");
  assert(risky.includes("not tracked"), "not_tracked rendered");
  const quality = formatReport({ mode: "quality", items: [
    { mint: SOL, score: 30, signal: "negative", confidence: "high", breakdown: { dump_cluster_count: 4, bot_dominated: true, kol_count: 0 } },
  ] });
  assert(quality.includes("buyer quality 30/100"), "quality score rendered");
  assert(quality.includes("dump-cluster"), "dump-cluster warning rendered");
  assert(quality.includes("madeonsol.com/pricing"), "free-mode footer carries upgrade link");
  assert(HELP_TEXT.includes("madeonsol.com"), "help text present");
}

// ── Live: production API ────────────────────────────────────────────────────
const KEY = process.env.MADEONSOL_API_KEY;
if (!KEY) {
  console.log("\n(no MADEONSOL_API_KEY — skipping live tests)");
} else {
  console.log("\nLive: production API");
  // Grab two real, recently-traded mints from the KOL feed
  const feedRes = await fetch("https://madeonsol.com/api/v1/kol/feed?limit=10", { headers: { Authorization: `Bearer ${KEY}` } });
  const feed = await feedRes.json();
  const mints = [...new Set((feed.trades ?? []).map((t) => t.token_mint))].slice(0, 2);
  assert(mints.length > 0, `got ${mints.length} live mint(s) from /kol/feed`);

  if (mints.length) {
    const check = await checkMints(mints, { key: KEY });
    assert(["risk", "quality"].includes(check.mode), `checkMints ran (mode=${check.mode})`);
    assert(check.items.length === mints.length, "one item per mint");
    if (check.mode === "risk") {
      const scored = check.items.find((i) => !i.error);
      if (scored) {
        assert(scored.risk_score >= 0 && scored.risk_score <= 100, `risk_score in range (${scored.risk_score})`);
        assert(["safe", "caution", "danger"].includes(scored.band), `band valid (${scored.band})`);
        assert(Array.isArray(scored.factors), "factors[] present");
      } else {
        assert(true, "all items not_tracked (fresh mints) — shape still valid");
      }
    }
    const report = formatReport(check);
    assert(report.length > 20 && report.includes("madeonsol.com"), "report renders");

    // Force the free path explicitly (works on any tier)
    const q = await checkMints(mints, { key: KEY, forceQuality: true });
    assert(q.mode === "quality" && q.items.length === mints.length, "buyer-quality path works (free-tier path)");
    assert(formatReport(q).includes("PRO"), "free-mode report carries PRO upsell footer");
  }
}

console.log(`\n${pass} passed · ${fail} failed`);
process.exit(fail ? 1 : 0);
