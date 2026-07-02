/**
 * Rug-check core — mint extraction, API calls, Telegram-HTML formatting.
 * Pure-ish (fetch injectable) so the whole thing is testable without Telegram.
 *
 * Tier behavior (auto-detected per call):
 *   PRO/ULTRA → POST /tokens/batch/risk        — full 0–100 risk score, 10 auditable factors
 *   FREE      → POST /tokens/batch/buyer-quality — 0–100 early-buyer quality score
 * The free path is a real signal (dump-cluster detection, KOL presence, bot
 * domination), not a teaser — but the full rug score is the PRO upsell.
 */

const MINT_RE = /[1-9A-HJ-NP-Za-km-z]{32,44}/g;
export const MAX_MINTS = 10;

export function extractMints(text, max = MAX_MINTS) {
  if (typeof text !== "string") return [];
  return [...new Set(text.match(MINT_RE) ?? [])].slice(0, max);
}

export function escapeHtml(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Check mints. Tries the PRO risk endpoint first; on 403 falls back to the
 * free buyer-quality endpoint. Returns { mode: "risk"|"quality", items: [...] }.
 */
export async function checkMints(mints, { key, base = "https://madeonsol.com/api/v1", fetchImpl = fetch, forceQuality = false } = {}) {
  if (!key) throw new Error("API key required");
  if (!mints?.length) throw new Error("No mints given");

  const post = async (path) => {
    const res = await fetchImpl(`${base}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ mints }),
    });
    if (!res.ok) {
      const err = new Error(`API ${res.status} on ${path}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  };

  if (!forceQuality) {
    try {
      const data = await post("/tokens/batch/risk");
      return { mode: "risk", items: data.tokens ?? [] };
    } catch (err) {
      if (err.status !== 403) throw err; // real error — surface it
      // 403 = free key. Fall through to buyer-quality.
    }
  }
  const data = await post("/tokens/batch/buyer-quality");
  // Same wrapper as batch risk: { tokens: [...], count, cache_hits }
  const items = (data.tokens ?? []).map((item, i) => ({ mint: mints[i], ...item }));
  return { mode: "quality", items };
}

const BAND_EMOJI = { safe: "🟢", caution: "🟡", danger: "🔴" };
const SIGNAL_EMOJI = { positive: "🟢", neutral: "🟡", negative: "🔴" };

function shortMint(m) { return `${m.slice(0, 4)}…${m.slice(-4)}`; }

/** Format one risk item (PRO mode) as Telegram HTML. */
function formatRiskItem(item) {
  if (item.error) {
    return `⚪ <code>${escapeHtml(shortMint(item.mint))}</code> — not tracked (too new, or never indexed)`;
  }
  const emoji = BAND_EMOJI[item.band] ?? "⚪";
  const lines = [`${emoji} <code>${escapeHtml(shortMint(item.mint))}</code> — <b>risk ${item.risk_score}/100</b> (${escapeHtml(item.band)})`];
  const flagged = (item.factors ?? []).filter((f) => f.status !== "ok");
  for (const f of flagged.slice(0, 5)) {
    const mark = f.status === "danger" ? "⛔" : "⚠️";
    lines.push(`   ${mark} ${escapeHtml(f.label)}: ${escapeHtml(f.detail)}`);
  }
  if (flagged.length === 0) lines.push("   ✅ no flagged factors");
  return lines.join("\n");
}

/** Format one buyer-quality item (free mode) as Telegram HTML. */
function formatQualityItem(item) {
  if (item.error || item.score == null) {
    return `⚪ <code>${escapeHtml(shortMint(item.mint))}</code> — no early-buyer data (too new, or not tracked)`;
  }
  const emoji = SIGNAL_EMOJI[item.signal] ?? "⚪";
  const b = item.breakdown ?? {};
  const lines = [`${emoji} <code>${escapeHtml(shortMint(item.mint))}</code> — <b>buyer quality ${item.score}/100</b> (${escapeHtml(item.signal ?? "?")}, ${escapeHtml(item.confidence ?? "?")} confidence)`];
  if (b.dump_cluster_count > 0) lines.push(`   ⛔ ${b.dump_cluster_count} known dump-cluster wallet(s) in first buyers`);
  if (b.bot_dominated) lines.push("   ⚠️ early buying is bot-dominated");
  if (b.kol_count > 0) lines.push(`   ⭐ ${b.kol_count} KOL(s) among early buyers`);
  if (b.alpha_wallet_count > 0) lines.push(`   📈 ${b.alpha_wallet_count} proven alpha wallet(s) early`);
  return lines.join("\n");
}

/** Full report for a checkMints() result → Telegram-HTML string. */
export function formatReport(check) {
  const fmt = check.mode === "risk" ? formatRiskItem : formatQualityItem;
  const body = check.items.map(fmt).join("\n\n");
  const footer = check.mode === "risk"
    ? `\n\n<i>0–100, higher = riskier · 10 auditable factors · data by madeonsol.com</i>`
    : `\n\n<i>Early-buyer quality (free tier) · the full 10-factor rug score is PRO → madeonsol.com/pricing</i>`;
  return body + footer;
}

export const HELP_TEXT = [
  "<b>Solana rug-check bot</b>",
  "",
  "Paste one or more token mint addresses and I'll score them:",
  "• <b>PRO key</b>: full 0–100 rug-risk score — mint/freeze authority, liquidity depth, LP burn, transfer fee, deployer track record, bundled launch, and more.",
  "• <b>Free key</b>: 0–100 early-buyer quality — dump-cluster wallets, bot domination, KOL presence.",
  "",
  `Up to ${MAX_MINTS} mints per message.`,
  "",
  "<i>Data by madeonsol.com — free API key at madeonsol.com/pricing</i>",
].join("\n");
