const PUMP_API = "https://frontend-api-v3.pump.fun";

function numberValue(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function progressFromCoin(coin) {
  const direct = numberValue(coin?.bonding_curve_progress ?? coin?.bondingCurveProgress ?? coin?.graduation_percentage);
  if (direct !== null && direct >= 0 && direct <= 100) return direct;
  const remaining = numberValue(coin?.real_token_reserves ?? coin?.realTokenReserves);
  if (remaining === null || remaining < 0) return null;
  const supply = numberValue(coin?.total_supply ?? coin?.totalSupply);
  const decimals = numberValue(coin?.decimals) ?? 6;
  const scale = 10 ** Math.min(12, Math.max(0, decimals));
  const initialCurveTokens = supply !== null && supply > 0
    ? supply * 0.7931
    : 793100000 * scale;
  const normalizedRemaining = remaining > 1000000000 ? remaining / scale : remaining;
  if (!(initialCurveTokens > 0)) return null;
  const progress = (1 - normalizedRemaining / (initialCurveTokens > 1000000000 ? initialCurveTokens / scale : initialCurveTokens)) * 100;
  return Number.isFinite(progress) ? Math.max(0, Math.min(100, progress)) : null;
}

async function fetchPumpCoins(category, limit) {
  const params = new URLSearchParams({
    limit: String(category === "last" ? 100 : limit),
    offset: "0",
    includeNsfw: "false",
    sort: category === "last" ? "market_cap" : "created_timestamp",
    order: "DESC",
    complete: category === "graduated" ? "true" : "false"
  });
  const response = await fetch(PUMP_API + "/coins?" + params.toString(), {
    headers: { accept: "application/json", referer: "https://pump.fun/" },
    cache: "no-store",
    signal: AbortSignal.timeout(4500)
  });
  if (!response.ok) throw new Error("Pump.fun returned HTTP " + response.status);
  const payload = await response.json();
  const coins = Array.isArray(payload) ? payload : Array.isArray(payload?.coins) ? payload.coins : Array.isArray(payload?.data) ? payload.data : [];
  return coins;
}

async function fetchDexMetrics(mints) {
  const metrics = {};
  const batches = [];
  for (let index = 0; index < mints.length; index += 30) batches.push(mints.slice(index, index + 30));
  await Promise.all(batches.map(async batch => {
    try {
      const response = await fetch("https://api.dexscreener.com/tokens/v1/solana/" + batch.map(encodeURIComponent).join(","), {
        headers: { accept: "application/json" },
        cache: "no-store",
        signal: AbortSignal.timeout(3000)
      });
      if (!response.ok) return;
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
  }));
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
  const limit = Math.min(50, Math.max(1, Number.parseInt(req.query?.limit || "30", 10) || 30));
  res.setHeader("Cache-Control", "public, max-age=2, s-maxage=3, stale-while-revalidate=5");
  try {
    const coins = await fetchPumpCoins(category, limit);
    let selected = coins.filter(coin => coin?.mint && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(coin.mint)));
    if (category === "graduated") {
      selected = selected.filter(coin => coin.complete === true || Boolean(coin.pump_swap_pool || coin.pumpSwapPool));
    } else {
      selected = selected.filter(coin => coin.complete !== true).map(coin => ({ ...coin, graduation_progress: progressFromCoin(coin) }))
        .filter(coin => coin.graduation_progress !== null && coin.graduation_progress >= 80)
        .sort((a, b) => b.graduation_progress - a.graduation_progress);
    }
    selected = selected.slice(0, limit);
    const metrics = await fetchDexMetrics(selected.map(coin => coin.mint));
    const items = selected.map(coin => {
      const market = metrics[coin.mint] || {};
      return {
        mint: coin.mint,
        name: coin.name || coin.symbol || "Unknown token",
        symbol: coin.symbol || "TOKEN",
        description: typeof coin.description === "string" ? coin.description.slice(0, 4000) : null,
        image_url: coin.image_uri || coin.imageUri || market.image_url || null,
        created_at: coin.created_timestamp ? new Date(Number(coin.created_timestamp) * 1000).toISOString() : null,
        complete: coin.complete === true,
        graduation_progress: category === "last" ? coin.graduation_progress : 100,
        market_cap_usd: market.market_cap_usd ?? coin.usd_market_cap ?? coin.market_cap_usd ?? null,
        fdv_usd: market.fdv_usd ?? null,
        liquidity_usd: market.liquidity_usd ?? null,
        volume_24h_usd: market.volume_24h_usd ?? null,
        price_usd: market.price_usd ?? null,
        price_change_24h: market.price_change_24h ?? null,
        dex_id: market.dex_id || (coin.pump_swap_pool ? "pumpswap" : "pump.fun"),
        pair_address: market.pair_address || coin.pump_swap_pool || null
      };
    });
    return res.status(200).json({ success: true, category, source: "pumpfun", items });
  } catch (error) {
    console.error("KEXIUM lifecycle feed failed:", error);
    return res.status(502).json({ success: false, error: "Pump.fun lifecycle feed temporarily unavailable" });
  }
}
