import { neon } from "@neondatabase/serverless";

const PUMPDATA = "https://pumpdata.fun";
const lifecycleDb = process.env.DATABASE_URL ? neon(process.env.DATABASE_URL) : null;
let shrineGraduationScanAt = 0;
let shrineGraduationScanPromise = null;

async function fetchShrineGraduatedMetadata(mint) {
  const response = await fetch("https://sol.shrine.trade/metadata?mint=" + encodeURIComponent(mint), {
    headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(3500)
  });
  if (!response.ok) throw new Error("Shrine metadata HTTP " + response.status);
  return response.json();
}

async function fetchOtherLaunchpadGraduations() {
  if (!lifecycleDb) return [];
  if (shrineGraduationScanPromise) return shrineGraduationScanPromise;
  if (Date.now() - shrineGraduationScanAt < 12000) return [];
  shrineGraduationScanPromise = (async () => {
    const known = await lifecycleDb`SELECT mint, name, symbol, image_url, metadata_uri, created_at, market_cap_usd, fdv_usd, liquidity_usd, volume_24h_usd, price_usd, source, pair_address
      FROM pump_launches WHERE lifecycle_status = 'graduated'
      AND source IN ('meteora-dbc','bonk','stonkfun','raydium-launchlab')
      ORDER BY lifecycle_checked_at DESC NULLS LAST, created_at DESC LIMIT 100`;
    const candidates = await lifecycleDb`SELECT mint, name, symbol, image_url, created_at, source
      FROM pump_launches
      WHERE source IN ('meteora-dbc','bonk','stonkfun','raydium-launchlab')
      AND COALESCE(lifecycle_status,'') <> 'graduated'
      AND (lifecycle_checked_at IS NULL OR lifecycle_checked_at < NOW() - INTERVAL '10 minutes')
      ORDER BY lifecycle_checked_at ASC NULLS FIRST, created_at DESC LIMIT 3`;
    const newlyGraduated = [];
    for (let index = 0; index < candidates.length; index++) {
      const row = candidates[index];
      try {
        const meta = await fetchShrineGraduatedMetadata(row.mint);
        const isGraduated = meta.graduated === true || Boolean(meta.graduated_pool);
        const image = normalizeImageUrl(meta.image || meta.image_url || meta.image_uri);
        await lifecycleDb`UPDATE pump_launches SET
          name = COALESCE(NULLIF(name,'Unknown token'), NULLIF(${meta.name || row.name || null},''), name),
          symbol = COALESCE(NULLIF(symbol,'TOKEN'), NULLIF(${meta.symbol || row.symbol || null},''), symbol),
          image_url = COALESCE(image_url, ${image}),
          pair_address = COALESCE(${meta.graduated_pool || null}, pair_address),
          lifecycle_status = CASE WHEN ${isGraduated} THEN 'graduated' ELSE lifecycle_status END,
          graduation_progress = CASE WHEN ${isGraduated} THEN 100 ELSE graduation_progress END,
          lifecycle_checked_at = NOW(), updated_at = NOW()
          WHERE mint = ${row.mint}`;
        if (isGraduated) newlyGraduated.push({
          mint: row.mint, name: meta.name || row.name, symbol: meta.symbol || row.symbol,
          image_url: image || row.image_url, created_at: asTimestamp(meta.created_at) || asTimestamp(row.created_at),
          graduated_at: asTimestamp(meta.graduated_at), launchpad: meta.launchpad || row.source,
          source: row.source, graduated_pool_address: meta.graduated_pool || null
        });
      } catch (error) {
        console.warn("KEXIUM Shrine graduation check failed:", row.mint, error?.message || error);
      }
      if (index < candidates.length - 1) await new Promise(resolve => setTimeout(resolve, 1100));
    }
    shrineGraduationScanAt = Date.now();
    return [...known, ...newlyGraduated];
  })();
  try { return await shrineGraduationScanPromise; }
  finally { shrineGraduationScanPromise = null; }
}
const feedCache = new Map();
const feedCacheAt = new Map();
const feedInFlight = new Map();
const heliusBatchCache = new Map();
const heliusBatchInFlight = new Map();

async function fetchJson(url, timeout = 5000) {
  const response = await fetch(url, {
    headers: { accept: "application/json" },
    cache: "no-store",
    signal: AbortSignal.timeout(timeout)
  });
  if (!response.ok) throw new Error("Lifecycle source returned HTTP " + response.status);
  return response.json();
}

function rowsFrom(payload, preferredKeys = []) {
  for (const key of preferredKeys) {
    if (Array.isArray(payload?.[key])) {
      const values = payload[key];
      if (Array.isArray(payload.columns) && values.length && Array.isArray(values[0])) {
        return values.map(row => Object.fromEntries(payload.columns.map((column, index) => [column, row[index]])));
      }
      return values;
    }
  }
  if (Array.isArray(payload?.rows)) {
    if (Array.isArray(payload.columns) && payload.rows.length && Array.isArray(payload.rows[0])) {
      return payload.rows.map(row => Object.fromEntries(payload.columns.map((column, index) => [column, row[index]])));
    }
    return payload.rows;
  }
  if (Array.isArray(payload?.data)) {
    const values = payload.data;
    if (Array.isArray(payload.columns) && values.length && Array.isArray(values[0])) {
      return values.map(row => Object.fromEntries(payload.columns.map((column, index) => [column, row[index]])));
    }
    return values;
  }
  return [];
}

function timestampValue(value) {
  const normalized = asTimestamp(value);
  return normalized ? Date.parse(normalized) : 0;
}

function asTimestamp(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number" || /^\d+(\.\d+)?$/.test(String(value))) {
    const numeric = Number(value);
    return new Date(numeric < 1e12 ? numeric * 1000 : numeric).toISOString();
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

async function fetchLifecycleFeeds(category) {
  const cached = feedCache.get(category);
  if (cached && Date.now() - (feedCacheAt.get(category) || 0) < 15000) return cached;
  if (feedInFlight.has(category)) return feedInFlight.get(category);
  const request = (async () => {
    const now = Math.floor(Date.now() / 1000);
    if (category === "graduated") {
      const [pumpResult, jupiterResult] = await Promise.allSettled([
        fetchJson(PUMPDATA + "/graduations/since.json?since=" + (now - 3600)),
        fetchJupiterGraduatedTokens()
      ]);
      const pumpGraduated = pumpResult.status === "fulfilled"
        ? rowsFrom(pumpResult.value, ["graduations", "events", "items"])
            .filter(row => row && (row.mint || row.token_mint))
            .map(row => ({ ...row, launchpad: "Pump.fun", source: "pumpfun" }))
        : [];
      if (pumpResult.status === "rejected") console.warn("KEXIUM Pump.fun graduation feed unavailable:", pumpResult.reason?.message || pumpResult.reason);
      const jupiterGraduated = jupiterResult.status === "fulfilled" ? jupiterResult.value : [];
      const byMint = new Map();
      for (const row of [...pumpGraduated, ...jupiterGraduated]) {
        const mint = row.mint || row.token_mint;
        if (!mint) continue;
        const previous = byMint.get(mint);
        byMint.set(mint, previous ? { ...previous, ...Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null && value !== undefined && value !== "")) } : row);
      }
      const graduated = [...byMint.values()]
        .sort((a, b) => timestampValue(b.graduated_at || b.graduatedAt || b.migrated_at || b.created || b.created_at) - timestampValue(a.graduated_at || a.graduatedAt || a.migrated_at || a.created || a.created_at));
      const result = { graduated, lastChance: [] };
      feedCache.set(category, result);
      feedCacheAt.set(category, Date.now());
      return result;
    }
    const payload = await fetchJson(PUMPDATA + "/launches/since.json?t=" + (now - 86400));
    const launches = rowsFrom(payload, ["launches", "events", "items"])
      .filter(row => row && (row.mint || row.token_mint));
    const lastChance = launches
      .filter(row => row.migrated_at == null && row.curve != null && Number.isFinite(Number(row.curve)) && Number(row.curve) >= 0 && Number(row.curve) < 1)
      .sort((a, b) => Number(b.curve) - Number(a.curve) ||
        timestampValue(b.created || b.created_at || b.launch_time) - timestampValue(a.created || a.created_at || a.launch_time))
      .slice(0, 500)
      .map(row => ({ ...row, _progress: Number(row.curve) * 100 }));
    const result = { graduated: [], lastChance };
    feedCache.set(category, result);
    feedCacheAt.set(category, Date.now());
    return result;
  })();
  feedInFlight.set(category, request);
  try { return await request; }
  finally { feedInFlight.delete(category); }
}

// Jupiter Tokens V2 supplies token metadata and live market statistics across
// Solana launchpads. Use it instead of DexScreener for the Graduated feed.
async function fetchJupiterTokenMetrics(mints) {
  const metrics = {};
  const unique = [...new Set(mints.filter(Boolean))];
  if (!unique.length) return metrics;
  const headers = { accept: "application/json" };
  if (process.env.JUPITER_API_KEY) headers["x-api-key"] = process.env.JUPITER_API_KEY;
  for (let offset = 0; offset < unique.length; offset += 100) {
    const batch = unique.slice(offset, offset + 100);
    try {
      const response = await fetch("https://api.jup.ag/tokens/v2/search?query=" + encodeURIComponent(batch.join(",")), {
        headers, cache: "no-store", signal: AbortSignal.timeout(4500)
      });
      if (!response.ok) {
        console.warn("KEXIUM Jupiter lifecycle metrics HTTP", response.status);
        continue;
      }
      const payload = await response.json();
      for (const token of Array.isArray(payload) ? payload : []) {
        const mint = token?.id;
        if (!mint) continue;
        const stats = token.stats24h || {};
        const buyVolume = stats.buyVolume == null ? NaN : Number(stats.buyVolume);
        const sellVolume = stats.sellVolume == null ? NaN : Number(stats.sellVolume);
        const combinedVolume = Number.isFinite(buyVolume) && Number.isFinite(sellVolume)
          ? buyVolume + sellVolume : null;
        metrics[mint] = {
          name: token.name || null,
          symbol: token.symbol || null,
          market_cap_usd: token.mcap ?? null,
          fdv_usd: token.fdv ?? null,
          liquidity_usd: token.liquidity ?? null,
          volume_24h_usd: combinedVolume ?? stats.volume ?? stats.volumeUsd ?? null,
          price_usd: token.usdPrice ?? null,
          price_change_24h: stats.priceChange ?? null,
          image_url: token.icon ?? null,
          graduated_pool: token.graduatedPool ?? null,
          graduated_at: token.graduatedAt ?? null,
          launchpad: token.launchpad ?? null
        };
      }
    } catch (error) {
      console.warn("KEXIUM Jupiter lifecycle metrics failed:", error?.message || error);
    }
  }
  return metrics;
}

let jupiterGraduatedCache = { at: 0, items: [] };
let jupiterGraduatedInFlight = null;
async function fetchJupiterGraduatedTokens() {
  if (Date.now() - jupiterGraduatedCache.at < 30000) return jupiterGraduatedCache.items;
  if (jupiterGraduatedInFlight) return jupiterGraduatedInFlight;
  jupiterGraduatedInFlight = (async () => {
    const headers = { accept: "application/json" };
    if (process.env.JUPITER_API_KEY) headers["x-api-key"] = process.env.JUPITER_API_KEY;
    const endpoints = [
      "https://api.jup.ag/tokens/v2/recent",
      "https://api.jup.ag/tokens/v2/toptraded/24h?limit=100"
    ];
    const responses = await Promise.allSettled(endpoints.map(async url => {
      const response = await fetch(url, { headers, cache: "no-store", signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error("Jupiter graduated discovery returned HTTP " + response.status);
      return response.json();
    }));
    const byMint = new Map();
    for (const result of responses) {
      if (result.status !== "fulfilled") {
        console.warn("KEXIUM Jupiter graduated discovery unavailable:", result.reason?.message || result.reason);
        continue;
      }
      for (const token of Array.isArray(result.value) ? result.value : []) {
        const mint = token?.id;
        // Only classify tokens as graduated when Jupiter explicitly reports a
        // graduation timestamp or destination pool. Never infer from DEX name.
        if (!mint || (!token.graduatedAt && !token.graduatedPool)) continue;
        const launchpad = String(token.launchpad || "").toLowerCase();
        const source = launchpad.includes("meteora") || launchpad.includes("met-dbc") ? "meteora-dbc"
          : launchpad.includes("raydium") || launchpad.includes("launchlab") || launchpad.includes("letsbonk") ? "raydium-launchlab"
          : launchpad.includes("pump") ? "pumpfun" : "other-launchpad";
        const graduatedPool = token.graduatedPool;
        const graduatedAt = asTimestamp(token.graduatedAt || graduatedPool?.createdAt || null);
        byMint.set(mint, {
          mint,
          name: token.name || "Unknown token",
          symbol: token.symbol || "TOKEN",
          image_url: normalizeImageUrl(token.icon || null),
          created_at: asTimestamp(token.firstPool?.createdAt || token.createdAt || token.updatedAt),
          graduated_at: graduatedAt,
          market_cap_usd: token.mcap ?? null,
          fdv_usd: token.fdv ?? null,
          liquidity_usd: token.liquidity ?? null,
          volume_24h_usd: null,
          price_usd: token.usdPrice ?? null,
          price_change_24h: token.stats24h?.priceChange ?? null,
          launchpad: token.launchpad || "Solana launchpad",
          source,
          graduated_pool_address: typeof graduatedPool === "string" ? graduatedPool : graduatedPool?.id || graduatedPool?.address || null
        });
      }
    }
    const items = [...byMint.values()].sort((a, b) => timestampValue(b.graduated_at) - timestampValue(a.graduated_at));
    jupiterGraduatedCache = { at: Date.now(), items };
    console.info("KEXIUM Jupiter graduated discovery", {
      count: items.length,
      launchpads: [...new Set(items.map(item => item.launchpad))]
    });
    return items;
  })();
  try { return await jupiterGraduatedInFlight; }
  finally { jupiterGraduatedInFlight = null; }
}
function normalizeImageUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const image = value.trim();
  if (/^https?:\/\//i.test(image)) return image;
  if (image.startsWith("ipfs://")) return "https://ipfs.io/ipfs/" + image.slice(7).replace(/^ipfs\//, "");
  if (image.startsWith("ar://")) return "https://arweave.net/" + image.slice(5);
  return null;
}

async function fetchMetadataImage(uri) {
  if (typeof uri !== "string" || !uri.trim()) return null;
  let url = uri.trim();
  if (url.startsWith("ipfs://")) url = "https://ipfs.io/ipfs/" + url.slice(7).replace("ipfs/", "");
  else if (url.startsWith("ar://")) url = "https://arweave.net/" + url.slice(5);
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  const host = parsed.hostname.toLowerCase();
  const allowed = host === "ipfs.io" || host === "arweave.net" ||
    host === "gateway.pinata.cloud" || host === "nftstorage.link" ||
    host === "w3s.link" || host === "dweb.link" ||
    host === "ipfs.filebase.io" || host.endsWith(".myfilebase.com") ||
    (host === "storage.googleapis.com" && parsed.pathname.startsWith("/pump-fun-metadata/metadata/"));
  if (parsed.protocol !== "https:" || !allowed) return null;
  try {
    const response = await fetch(parsed.toString(), { headers: { accept: "application/json" }, signal: AbortSignal.timeout(2500) });
    if (!response.ok) return null;
    const metadata = await response.json();
    return normalizeImageUrl(metadata?.image || metadata?.image_url || metadata?.image_uri ||
      metadata?.imageUri || metadata?.properties?.image || metadata?.extensions?.image);
  } catch { return null; }
}

function normalizeHeliusAsset(asset) {
  if (!asset) return null;
  const content = asset.content || {};
  const metadata = content.metadata || {};
  const links = content.links || {};
  return {
    name: metadata.name || null,
    symbol: metadata.symbol || asset.token_info?.symbol || null,
    image_url: normalizeImageUrl(links.image || content.files?.find(file => file?.mime?.startsWith("image/"))?.uri || metadata.image || null),
    metadata_uri: content.json_uri || asset.metadata?.uri || null,
    narrative: metadata.description || null
  };
}
async function fetchHeliusAssets(mints) {
  const rpcUrl = process.env.HELIUS_RPC_URL;
  const unique = [...new Set(mints.filter(Boolean))];
  if (!unique.length || !rpcUrl) return {};
  // Cache identical metadata batches briefly. The browser refreshes feeds often;
  // without this, each refresh can trigger another burst against Helius.
  const cacheKey = unique.slice().sort().join(",");
  const cached = heliusBatchCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 90000) return cached.value;
  if (heliusBatchInFlight.has(cacheKey)) return heliusBatchInFlight.get(cacheKey);
  const request = (async () => {
    let mapped = {};
    try {
      const response = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: "kexium-token-metadata-batch", method: "getAssetBatch", params: { ids: unique } }),
        signal: AbortSignal.timeout(5000)
      });
      if (response.status === 429) {
        console.warn("KEXIUM Helius metadata batch rate-limited; skipping per-token retries");
      } else if (response.ok) {
        const payload = await response.json();
        const assets = Array.isArray(payload?.result) ? payload.result : Array.isArray(payload?.result?.items) ? payload.result.items : [];
        assets.forEach((asset, index) => {
          const mint = asset?.id || unique[index];
          const normalized = normalizeHeliusAsset(asset);
          if (mint && normalized) mapped[mint] = normalized;
        });
        console.info("KEXIUM Helius metadata batch", { requested: unique.length, returned: assets.length, withImages: Object.values(mapped).filter(asset => asset.image_url).length });
      } else {
        console.warn("KEXIUM Helius metadata batch HTTP", response.status);
      }
    } catch (error) {
      console.warn("KEXIUM Helius metadata batch failed", error?.message || error);
    }
    heliusBatchCache.set(cacheKey, { at: Date.now(), value: mapped });
    return mapped;
  })();
  heliusBatchInFlight.set(cacheKey, request);
  try { return await request; }
  finally { heliusBatchInFlight.delete(cacheKey); }
}
async function fetchHeliusAsset(mint) {
  const assets = await fetchHeliusAssets([mint]);
  return assets[mint] || null;
}
async function fetchPumpFunPageCoin(mint) {
  if (!mint) return null;
  try {
    const response = await fetch("https://pump.fun/coin/" + encodeURIComponent(mint), {
      headers: { accept: "text/html", "user-agent": "Mozilla/5.0 KEXIUM/1.0" },
      cache: "no-store",
      signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) return null;
    const html = await response.text();
    const readUrl = key => {
      const keyIndex = html.indexOf(key);
      if (keyIndex < 0) return null;
      const urlIndex = html.indexOf("https://", keyIndex);
      if (urlIndex < 0 || urlIndex - keyIndex > 160) return null;
      const endings = [html.indexOf("\\", urlIndex), html.indexOf('"', urlIndex), html.indexOf("'", urlIndex)].filter(index => index > urlIndex);
      const end = endings.length ? Math.min(...endings) : Math.min(html.length, urlIndex + 1000);
      return html.slice(urlIndex, end).replace(/\\+$/g, "");
    };
    const image = readUrl("image_uri");
    const metadata = readUrl("metadata_uri");
    return {
      image_url: normalizeImageUrl(image),
      metadata_uri: metadata || null
    };
  } catch { return null; }
}
async function fetchPumpFunImage(mint) {
  const asset = await fetchHeliusAsset(mint);
  if (asset?.image_url) return asset.image_url;
  return asset?.metadata_uri ? await fetchMetadataImage(asset.metadata_uri) : null;
}
async function fetchPumpFunCoin(mint) {
  const asset = await fetchHeliusAsset(mint);
  if (!asset) return null;
  if (!asset.image_url && asset.metadata_uri) asset.image_url = await fetchMetadataImage(asset.metadata_uri);
  
  return asset;
}
async function fetchPumpDataPrices(mints) {
  if (!mints.length) return {};
  try {
    const response = await fetch("https://pumpdata.fun/price.json?mints=" + mints.map(encodeURIComponent).join(","), {
      headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(2500)
    });
    if (!response.ok) return {};
    const payload = await response.json();
    const values = Array.isArray(payload?.rows) ? payload.rows : Array.isArray(payload?.prices) ? payload.prices : [];
    const rows = Array.isArray(payload?.columns) && values.length && Array.isArray(values[0])
      ? values.map(value => Object.fromEntries(payload.columns.map((key, index) => [key, value[index]])))
      : values;
    const result = {};
    rows.forEach((row, index) => {
      if (Array.isArray(row)) {
        const mint = mints[index];
        if (mint) result[mint] = { market_cap_usd: row[1] ?? null, price_usd: row[3] ?? null };
      } else {
        const mint = row?.mint || row?.token_mint || mints[index];
        if (mint) result[mint] = {
          market_cap_usd: row?.market_cap_usd ?? row?.mcap_usd ?? row?.market_cap ?? null,
          price_usd: row?.price_usd ?? row?.price ?? null
        };
      }
    });
    return result;
  } catch { return {}; }
}
function normalizeItem(row, category, metrics, metadataImages = {}, tokenDetails = {}) {
  const mint = row.mint || row.token_mint;
  const market = metrics[mint] || {};
  const details = tokenDetails[mint] || {};
  const created = asTimestamp(row.created || row.created_at || row.launch_time);
  const graduatedAt = asTimestamp(row.graduated_at || row.migrated_at || row.completed_at);
  return {
    mint,
    name: market.name || details.name || (row.name && row.name !== "Unknown token" ? row.name : null) || row.symbol || "Unknown token",
    symbol: market.symbol || (row.symbol && row.symbol !== "TOKEN" ? row.symbol : null) || details.symbol || "TOKEN",
    description: row.description || details.description || null,
    image_url: market.image_url || metadataImages[mint] || details.image_url || normalizeImageUrl(row.image_url || row.image_uri || row.image),
    created_at: created,
    graduated_at: graduatedAt,
    complete: category === "graduated",
    launchpad: row.launchpad || market.launchpad || (row.source === "meteora-dbc" ? "Meteora DBC" : row.source === "bonk" ? "Bonk" : row.source === "stonkfun" ? "StonkFun" : row.source === "raydium-launchlab" ? "Raydium LaunchLab" : category === "graduated" ? "Pump.fun" : null),
    source: row.source || null,
    graduated_pool_address: row.graduated_pool_address || null,
    graduation_progress: category === "graduated" ? 100 : Number(row._progress),
    market_cap_usd: market.market_cap_usd ?? row.market_cap_usd ?? row.market_cap ?? row.mc ?? details.market_cap_usd ?? null,
    fdv_usd: market.fdv_usd ?? row.fdv_usd ?? row.fdv ?? null,
    liquidity_usd: market.liquidity_usd ?? row.liquidity_usd ?? row.liquidity ?? null,
    volume_24h_usd: market.volume_24h_usd ?? row.volume_24h_usd ?? row.volume_24h ?? row.volume ?? null,
    price_usd: market.price_usd ?? row.price_usd ?? row.price ?? details.price_usd ?? null,
    price_change_24h: market.price_change_24h ?? row.price_change_24h ?? row.price_change ?? null,
    dex_id: market.dex_id || null,
    pair_address: market.pair_address || row.graduated_pool_address || null
  };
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
  res.setHeader("Cache-Control", "public, max-age=5, s-maxage=10, stale-while-revalidate=15");
  try {
    const feeds = await fetchLifecycleFeeds(category);
    let sourceRows = category === "graduated" ? feeds.graduated : feeds.lastChance;
    if (category === "graduated") {
      const otherLaunchpadRows = await fetchOtherLaunchpadGraduations().catch(error => {
        console.warn("KEXIUM other-launchpad graduation scan unavailable:", error?.message || error);
        return [];
      });
      const merged = new Map(sourceRows.map(row => [row.mint || row.token_mint, row]));
      for (const row of otherLaunchpadRows) if (row?.mint) merged.set(row.mint, { ...(merged.get(row.mint) || {}), ...row });
      sourceRows = [...merged.values()].sort((a,b) => timestampValue(b.graduated_at || b.graduatedAt || b.created_at) - timestampValue(a.graduated_at || a.graduatedAt || a.created_at));
    }
    const selected = sourceRows.slice(0, limit);
    const mints = selected.map(row => row.mint || row.token_mint).filter(Boolean);
    // Graduated tokens are already migrated to PumpSwap, so enrich them with
    // real pair data (price, MC, FDV, liquidity, volume and image) as well as
    // PumpData's lifecycle price/MC fallback.
    const [jupiterResult, pumpResult] = await Promise.allSettled([
      fetchJupiterTokenMetrics(mints),
      fetchPumpDataPrices(mints)
    ]);
    const jupiterMetrics = jupiterResult.status === "fulfilled" ? jupiterResult.value : {};
    const pumpMetrics = pumpResult.status === "fulfilled" ? pumpResult.value : {};
    const metrics = {};
    for (const mint of mints) {
      metrics[mint] = { ...(pumpMetrics[mint] || {}), ...(jupiterMetrics[mint] || {}) };
    }
    const metadataImages = {};
    const tokenDetails = {};
    const enrichRows = selected;
    const heliusAssets = await fetchHeliusAssets(enrichRows.map(row => row.mint || row.token_mint));
    for (const [mint, coin] of Object.entries(heliusAssets)) tokenDetails[mint] = coin;
    const pageCandidates = enrichRows.filter(row => {
      const mint = row.mint || row.token_mint;
      return mint && !tokenDetails[mint]?.image_url && !tokenDetails[mint]?.metadata_uri &&
        !normalizeImageUrl(row.image_url || row.image_uri || row.image);
    }).slice(0, 20);
    await Promise.all(pageCandidates.map(async row => {
      const mint = row.mint || row.token_mint;
      const coin = await fetchPumpFunPageCoin(mint);
      if (coin) tokenDetails[mint] = { ...(tokenDetails[mint] || {}), ...coin };
    }));
    await Promise.all(enrichRows.map(async row => {
      const mint = row.mint || row.token_mint;
      if (!mint) return;
      const coin = tokenDetails[mint];
      if (!coin?.image_url && !normalizeImageUrl(row.image_url || row.image_uri || row.image)) {
        const uri = row.uri || row.metadata_uri || row.metadataUri || row.token_uri || coin?.metadata_uri;
        const image = await fetchMetadataImage(uri);
        if (image) metadataImages[mint] = image;
      }
    }));
    const items = selected.map(row => normalizeItem(row, category, metrics, metadataImages, tokenDetails));
    return res.status(200).json({
      success: true,
      category,
      source: "pumpdata-onchain-lifecycle",
      data_as_of: category === "graduated" ? null : feeds.lastChance[0]?.created || null,
      items
    });
  } catch (error) {
    console.error("KEXIUM lifecycle feed failed:", error?.message || error);
    return res.status(502).json({ success: false, error: "Live Pump.fun lifecycle feed temporarily unavailable" });
  }
}
