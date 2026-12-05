const PUMPDATA = "https://pumpdata.fun";
const feedCache = new Map();
const feedCacheAt = new Map();
const feedInFlight = new Map();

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
      const payload = await fetchJson(PUMPDATA + "/graduations/since.json?since=" + (now - 3600));
      const graduated = rowsFrom(payload, ["graduations", "events", "items"])
        .filter(row => row && (row.mint || row.token_mint))
        .sort((a, b) => timestampValue(b.graduated_at || b.migrated_at || b.created || b.created_at) - timestampValue(a.graduated_at || a.migrated_at || a.created || a.created_at));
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

async function fetchDexMetrics(mints) {
  const metrics = {};
  if (!mints.length) return metrics;
  const response = await fetch("https://api.dexscreener.com/tokens/v1/solana/" + mints.map(encodeURIComponent).join(","), {
    headers: { accept: "application/json" },
    cache: "no-store",
    signal: AbortSignal.timeout(3000)
  });
  if (!response.ok) return metrics;
  const pairs = await response.json();
  for (const pair of Array.isArray(pairs) ? pairs : []) {
    const mint = pair.baseToken?.address;
    if (!mint) continue;
    const candidate = {
      name: pair.baseToken?.name || null,
      symbol: pair.baseToken?.symbol || null,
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
  return metrics;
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
  if (!unique.length) return {};
  if (!rpcUrl) { console.warn("KEXIUM Helius metadata: HELIUS_RPC_URL is missing"); return {}; }
  try {
    const response = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "kexium-token-metadata-batch", method: "getAssetBatch", params: { ids: unique } }),
      signal: AbortSignal.timeout(5000)
    });
    if (response.ok) {
      const payload = await response.json();
      const assets = Array.isArray(payload?.result) ? payload.result : Array.isArray(payload?.result?.items) ? payload.result.items : [];
      if (assets.length) {
        console.info("KEXIUM Helius metadata batch", { requested: unique.length, returned: assets.length, withImages: assets.filter(asset => asset?.content?.links?.image || asset?.content?.metadata?.image).length });
        const mapped = {};
        assets.forEach((asset, index) => {
          const mint = asset?.id || unique[index];
          const normalized = normalizeHeliusAsset(asset);
          if (mint && normalized) mapped[mint] = normalized;
        });
        return mapped;
      }
      console.warn("KEXIUM Helius metadata batch returned no assets", { requested: unique.length, error: payload?.error?.message || null, resultType: typeof payload?.result });
    } else {
      console.warn("KEXIUM Helius metadata batch HTTP", response.status);
    }
  } catch (error) { console.warn("KEXIUM Helius metadata batch failed", error?.message || error); }
  const mapped = {};
  for (let i = 0; i < unique.length; i += 5) {
    await Promise.all(unique.slice(i, i + 5).map(async mint => {
      try {
        const response = await fetch(rpcUrl, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: "kexium-token-metadata", method: "getAsset", params: { id: mint } }),
          signal: AbortSignal.timeout(3500)
        });
        if (!response.ok) { console.warn("KEXIUM Helius getAsset HTTP", response.status); return; }
        const payload = await response.json();
        if (payload?.error) { console.warn("KEXIUM Helius getAsset RPC error", payload.error.message || payload.error.code); return; }
        const normalized = normalizeHeliusAsset(payload?.result);
        if (normalized) mapped[mint] = normalized;
      } catch {}
    }));
  }
  return mapped;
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
    graduation_progress: category === "graduated" ? 100 : Number(row._progress),
    market_cap_usd: market.market_cap_usd ?? row.market_cap_usd ?? row.market_cap ?? row.mc ?? details.market_cap_usd ?? null,
    fdv_usd: market.fdv_usd ?? row.fdv_usd ?? row.fdv ?? null,
    liquidity_usd: market.liquidity_usd ?? row.liquidity_usd ?? row.liquidity ?? null,
    volume_24h_usd: market.volume_24h_usd ?? row.volume_24h_usd ?? row.volume_24h ?? row.volume ?? null,
    price_usd: market.price_usd ?? row.price_usd ?? row.price ?? details.price_usd ?? null,
    price_change_24h: market.price_change_24h ?? row.price_change_24h ?? row.price_change ?? null,
    dex_id: market.dex_id || (category === "graduated" ? "pumpswap" : "pump.fun"),
    pair_address: market.pair_address || null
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
    const sourceRows = category === "graduated" ? feeds.graduated : feeds.lastChance;
    const selected = sourceRows.slice(0, limit);
    const mints = selected.map(row => row.mint || row.token_mint).filter(Boolean);
    // Graduated tokens are already migrated to PumpSwap, so enrich them with
    // real pair data (price, MC, FDV, liquidity, volume and image) as well as
    // PumpData's lifecycle price/MC fallback.
    const [dexResult, pumpResult] = await Promise.allSettled([
      fetchDexMetrics(mints),
      fetchPumpDataPrices(mints)
    ]);
    const dexMetrics = dexResult.status === "fulfilled" ? dexResult.value : {};
    const pumpMetrics = pumpResult.status === "fulfilled" ? pumpResult.value : {};
    const metrics = {};
    for (const mint of mints) {
      metrics[mint] = { ...(pumpMetrics[mint] || {}), ...(dexMetrics[mint] || {}) };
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
