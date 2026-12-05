import { neon } from "@neondatabase/serverless";

const GT_API = "https://api.geckoterminal.com/api/v2";
const sql = () => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not configured");
  return neon(process.env.DATABASE_URL);
};

async function fetchLifecycleInfo(mint) {
  const response = await fetch(GT_API + "/networks/solana/tokens/" + encodeURIComponent(mint) + "/info", {
    headers: { accept: "application/json;version=20230203" },
    cache: "no-store",
    signal: AbortSignal.timeout(3500)
  });
  if (response.status === 429) return { retry: true };
  if (!response.ok) return { checked: true, status: "unverified" };
  const payload = await response.json();
  const attributes = payload?.data?.attributes || {};
  const details = attributes.launchpad_details;
  if (!details || typeof details !== "object") return { checked: true, status: "unverified" };
  const progressValue = Number(details.graduation_percentage);
  const progress = Number.isFinite(progressValue) ? Math.max(0, Math.min(100, progressValue)) : null;
  const completed = details.completed === true || progress === 100 || Boolean(details.migrated_destination_pool_address);
  return {
    checked: true,
    status: completed ? "graduated" : "bonding",
    progress,
    completedAt: details.completed_at || null,
    migratedPool: details.migrated_destination_pool_address || null
  };
}

async function scanLifecycleCandidates(db) {
  const candidates = await db`SELECT mint FROM pump_launches
    WHERE lifecycle_checked_at IS NULL
    ORDER BY created_at DESC NULLS LAST, discovered_at DESC
    LIMIT 300`;
  const refreshCandidates = candidates.length ? [] : await db`SELECT mint FROM pump_launches
    WHERE lifecycle_checked_at < NOW() - INTERVAL '5 minutes'
    ORDER BY lifecycle_checked_at ASC
    LIMIT 12`;
  const batch = (candidates.length ? candidates : refreshCandidates).slice(0, 12);
  await Promise.all(batch.map(async row => {
    try {
      const result = await fetchLifecycleInfo(row.mint);
      if (result.retry) {
        await db`UPDATE pump_launches SET lifecycle_status = 'unverified', lifecycle_checked_at = NOW() WHERE mint = ${row.mint}`;
        return;
      }
      await db`UPDATE pump_launches
        SET lifecycle_status = ${result.status},
            graduation_progress = ${result.progress ?? null},
            lifecycle_checked_at = NOW()
        WHERE mint = ${row.mint}`;
    } catch (error) {
      console.warn("KEXIUM lifecycle verification retry:", error?.message || error);
    }
  }));
  const remainingRows = await db`SELECT COUNT(*)::int AS remaining FROM (
    SELECT lifecycle_checked_at FROM pump_launches
    ORDER BY created_at DESC NULLS LAST, discovered_at DESC
    LIMIT 300
  ) recent
  WHERE lifecycle_checked_at IS NULL`;
  return Number(remainingRows[0]?.remaining || 0) > 0;
}

async function fetchDexMetrics(mints) {
  const metrics = {};
  if (!mints.length) return metrics;
  try {
    const response = await fetch("https://api.dexscreener.com/tokens/v1/solana/" + mints.map(encodeURIComponent).join(","), {
      headers: { accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(2500)
    });
    if (!response.ok) return metrics;
    const pairs = await response.json();
    for (const pair of Array.isArray(pairs) ? pairs : []) {
      const mint = pair.baseToken?.address;
      if (!mint) continue;
      const candidate = {
        market_cap_usd: pair.marketCap ?? null,
        fdv_usd: pair.fdv ?? null,
        liquidity_usd: pair.liquidity?.usd ?? null,
        volume_24h_usd: pair.volume?.h24 ?? null,
        price_usd: pair.priceUsd ?? null,
        price_change_24h: pair.priceChange?.h24 ?? null,
        image_url: pair.info?.imageUrl ?? null,
        dex_id: pair.dexId ?? null,
        pair_address: pair.pairAddress ?? null
      };
      const current = metrics[mint];
      if (!current || Number(candidate.liquidity_usd || 0) > Number(current.liquidity_usd || 0)) metrics[mint] = candidate;
    }
  } catch (error) {
    console.warn("KEXIUM lifecycle market enrichment failed:", error?.message || error);
  }
  return metrics;
}

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }
  const category = String(req.query?.category || "").toLowerCase();
  if (!["graduated", "last"].includes(category)) {
    return res.status(400).json({ success: false, error: "Invalid lifecycle category" });
  }
  const limit = Math.min(30, Math.max(1, Number.parseInt(req.query?.limit || "30", 10) || 30));
  res.setHeader("Cache-Control", "public, max-age=3, s-maxage=5, stale-while-revalidate=10");
  try {
    const db = sql();
    const scanning = await scanLifecycleCandidates(db);
    const rows = category === "graduated"
      ? await db`SELECT mint, name, symbol, created_at, image_url, narrative, lifecycle_status, graduation_progress
          FROM pump_launches
          WHERE lifecycle_status = 'graduated'
          ORDER BY created_at DESC NULLS LAST
          LIMIT ${limit}`
      : await db`SELECT mint, name, symbol, created_at, image_url, narrative, lifecycle_status, graduation_progress
          FROM pump_launches
          WHERE lifecycle_status = 'bonding' AND graduation_progress >= 80 AND graduation_progress < 100
          ORDER BY graduation_progress DESC, created_at DESC NULLS LAST
          LIMIT ${limit}`;
    const metrics = await fetchDexMetrics(rows.map(row => row.mint));
    const items = rows.map(row => {
      const market = metrics[row.mint] || {};
      return {
        mint: row.mint,
        name: row.name || row.symbol || "Unknown token",
        symbol: row.symbol || "TOKEN",
        description: row.narrative || null,
        image_url: market.image_url || row.image_url || null,
        created_at: row.created_at || null,
        complete: category === "graduated",
        graduation_progress: category === "graduated" ? 100 : Number(row.graduation_progress),
        market_cap_usd: market.market_cap_usd ?? null,
        fdv_usd: market.fdv_usd ?? null,
        liquidity_usd: market.liquidity_usd ?? null,
        volume_24h_usd: market.volume_24h_usd ?? null,
        price_usd: market.price_usd ?? null,
        price_change_24h: market.price_change_24h ?? null,
        dex_id: market.dex_id || (category === "graduated" ? "pumpswap" : "pump.fun"),
        pair_address: market.pair_address || null
      };
    });
    return res.status(200).json({ success: true, category, source: "geckoterminal-launchpad-details", scanning, items });
  } catch (error) {
    console.error("KEXIUM lifecycle feed failed:", error);
    return res.status(502).json({ success: false, error: "Verified lifecycle data temporarily unavailable" });
  }
}
