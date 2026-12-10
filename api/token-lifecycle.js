import { neon } from "@neondatabase/serverless";

const PUMPDATA = "https://pumpdata.fun";
const lifecycleDb = process.env.DATABASE_URL ? neon(process.env.DATABASE_URL) : null;
let shrineGraduationScanAt = 0;
let shrineGraduationScanPromise = null;

async function fetchOtherLaunchpadGraduations() {
  if (!lifecycleDb) return [];
  // Graduation status is maintained by the paced Shrine metadata worker and
  // live migration events in server.js. Do not issue parallel REST scans here:
  // they compete with metadata enrichment and trigger Shrine HTTP 429 limits.
  return lifecycleDb`SELECT mint, name, symbol, image_url, metadata_uri, created_at,
      graduated_at, market_cap_usd, fdv_usd, liquidity_usd,
      volume_24h_usd, price_usd, source, pair_address, token_supply,
      launchpad_name AS launchpad
    FROM pump_launches
    WHERE lifecycle_status = 'graduated'
      AND source IN ('pumpfun','meteora-dbc','bonk','stonkfun','raydium-launchlab','bags','believe','jupiter-studio','moonshot','boop')
    ORDER BY lifecycle_checked_at DESC NULLS LAST, created_at DESC LIMIT 100`;
}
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

const pumpDataLaunchCache = new Map();
let pumpDataEventsAt = 0;
let pumpDataEventsInFlight = null;
async function fetchPumpDataLaunchEvents() {
  if (Date.now() - pumpDataEventsAt < 5000) return [...pumpDataLaunchCache.values()];
  if (pumpDataEventsInFlight) return pumpDataEventsInFlight;
  pumpDataEventsInFlight = (async () => {
    try {
      // Last Chance needs only a short rolling window. The old 10-minute,
      // multi-page scan could take 25 seconds and time out during busy launches.
      const since = Math.floor(Date.now() / 1000) - 120;
      const payload = await fetchJson(PUMPDATA + "/events/since.json?since=" + since, 1800);
      const events = Array.isArray(payload?.events) ? payload.events : [];
      const completed = new Set(events
        .filter(event => ["graduation", "migration"].includes(String(event?.kind || "").toLowerCase()))
        .map(event => event?.mint || event?.token_mint).filter(Boolean));
      for (const event of events) {
        if (String(event?.kind || "").toLowerCase() !== "create") continue;
        const mint = event?.mint || event?.token_mint;
        if (!mint || completed.has(mint)) continue;
        const createdAt = asTimestamp(event.at || event.created || event.created_at ||
          event.ts || event.timestamp || event.time);
        const row = {
          mint,
          name: event.name || null,
          symbol: event.symbol || null,
          description: event.description || event.narrative || null,
          metadata_uri: event.metadata_uri || event.metadataUri || event.uri || event.token_uri || null,
          image_url: normalizeImageUrl(event.image_url || event.image_uri || event.image || null),
          created_at: createdAt,
          source: "pumpfun",
          launchpad: "Pump.fun",
          lifecycle_status: "active"
        };
        const previous = pumpDataLaunchCache.get(mint) || {};
        pumpDataLaunchCache.set(mint, {
          ...previous,
          ...Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null && value !== undefined && value !== ""))
        });
      }
      for (const mint of completed) pumpDataLaunchCache.delete(mint);
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      for (const [mint, row] of pumpDataLaunchCache) {
        if (timestampValue(row.created_at) && timestampValue(row.created_at) < cutoff) pumpDataLaunchCache.delete(mint);
      }
      while (pumpDataLaunchCache.size > 1000) {
        const oldest = pumpDataLaunchCache.keys().next().value;
        if (!oldest) break;
        pumpDataLaunchCache.delete(oldest);
      }
      pumpDataEventsAt = Date.now();
      console.info("KEXIUM PumpData live create events", {
        received: events.length,
        creates: events.filter(event => String(event?.kind || "").toLowerCase() === "create").length,
        activeCached: pumpDataLaunchCache.size
      });
      return [...pumpDataLaunchCache.values()];
    } catch (error) {
      pumpDataEventsAt = Date.now();
      console.warn("KEXIUM PumpData live create events unavailable:", error?.message || error);
      return [...pumpDataLaunchCache.values()];
    }
  })().finally(() => { pumpDataEventsInFlight = null; });
  return pumpDataEventsInFlight;
}

async function fetchLifecycleFeeds(category) {
  const cached = feedCache.get(category);
  const cacheTtl = category === "last" ? 4000 : 45000;
  if (cached && Date.now() - (feedCacheAt.get(category) || 0) < cacheTtl) return cached;
  if (feedInFlight.has(category)) return feedInFlight.get(category);
  const request = (async () => {
    const now = Math.floor(Date.now() / 1000);
    if (category === "last") {
      // Database and PumpData are independent sources. A transient Neon outage
      // must not hide the live Pump.fun event feed.
      const [dbResult, liveResult] = await Promise.allSettled([
        Promise.resolve().then(() => lifecycleDb ? lifecycleDb`SELECT mint, name, symbol, image_url, metadata_uri,
            created_at, graduated_at, graduation_progress, lifecycle_status,
            market_cap_usd, fdv_usd, liquidity_usd, volume_24h_usd, price_usd,
            source, pair_address, token_supply, launchpad_name AS launchpad
          FROM pump_launches
          WHERE source = 'pumpfun'
            AND graduated_at IS NULL
            AND lifecycle_status IS DISTINCT FROM 'graduated'
            AND (graduation_progress IS NULL OR graduation_progress < 100)
          ORDER BY created_at DESC NULLS LAST
          LIMIT 500` : []),
        fetchPumpDataLaunchEvents()
      ]);
      const rows = dbResult.status === "fulfilled" ? dbResult.value : [];
      const liveLaunches = liveResult.status === "fulfilled" ? liveResult.value : [...pumpDataLaunchCache.values()];
      if (dbResult.status === "rejected") {
        console.warn("KEXIUM Last Chance database query unavailable; using live PumpData cache:", dbResult.reason?.message || dbResult.reason);
      }
      const byMint = new Map();
      for (const row of [...rows, ...liveLaunches]) {
        const mint = String(row?.mint || row?.token_mint || "").trim();
        if (!mint) continue;
        const prior = byMint.get(mint) || {};
        byMint.set(mint, {
          ...prior,
          ...Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null && value !== undefined && value !== "")),
          mint
        });
      }
      const lastChance = [...byMint.values()]
        .filter(row => row.graduated_at == null && row.lifecycle_status !== "graduated")
        .map(row => {
          const rawProgress = row.graduation_progress ?? row._progress;
          const progress = rawProgress == null || rawProgress === "" ? NaN : Number(rawProgress);
          const normalized = Number.isFinite(progress) && progress >= 0 && progress <= 1 ? progress * 100 : progress;
          return { ...row, _progress: Number.isFinite(normalized) && normalized >= 0 && normalized < 100 ? normalized : null };
        })
        .sort((a, b) => timestampValue(b.created_at) - timestampValue(a.created_at))
        .slice(0, 500);
      const result = { graduated: [], lastChance };
      feedCache.set(category, result);
      feedCacheAt.set(category, Date.now());
      console.info("KEXIUM Last Chance active-token feed", {
        count: lastChance.length,
        databaseRows: rows.length,
        liveEvents: liveLaunches.length,
        databaseAvailable: dbResult.status === "fulfilled"
      });
      return result;
    }
    if (category === "graduated") {
      const pumpResult = await Promise.allSettled([
        fetchJson(PUMPDATA + "/graduations/since.json?since=" + (now - 3600))
      ]).then(results => results[0]);
      const pumpGraduated = pumpResult.status === "fulfilled"
        ? rowsFrom(pumpResult.value, ["graduations", "events", "items"])
            .filter(row => row && (row.mint || row.token_mint))
            .map(row => ({ ...row, launchpad: "Pump.fun", source: "pumpfun" }))
        : [];
      if (pumpResult.status === "rejected") console.warn("KEXIUM Pump.fun graduation feed unavailable:", pumpResult.reason?.message || pumpResult.reason);
      const byMint = new Map();
      for (const row of pumpGraduated) {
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
const jupiterTokenMetricsCache = new Map();
const jupiterTokenMetricsInFlight = new Map();
let jupiterRateLimitedUntil = 0;
const JUPITER_CACHE_TTL_MS = 120000;
const JUPITER_RATE_LIMIT_COOLDOWN_MS = 120000;
async function fetchJupiterTokenMetrics(mints) {
  const unique = [...new Set(mints.filter(Boolean))];
  const metrics = {};
  let cursor = 0;
  const worker = async () => {
    while (cursor < unique.length) {
      const mint = unique[cursor++];
      const cached = jupiterTokenMetricsCache.get(mint);
      if (cached && Date.now() - cached.at < JUPITER_CACHE_TTL_MS) { metrics[mint] = cached.value; continue; }
      if (Date.now() < jupiterRateLimitedUntil) {
        if (cached?.value) metrics[mint] = cached.value;
        continue;
      }
      if (jupiterTokenMetricsInFlight.has(mint)) {
        const pending = await jupiterTokenMetricsInFlight.get(mint).catch(() => null);
        if (pending) metrics[mint] = pending;
        continue;
      }
      const request = (async () => {
        const headers = { accept: "application/json" };
        if (process.env.JUPITER_API_KEY) headers["x-api-key"] = process.env.JUPITER_API_KEY;
        try {
          const response = await fetch("https://api.jup.ag/tokens/v2/search?query=" + encodeURIComponent(mint), {
            headers, cache: "no-store", signal: AbortSignal.timeout(2500)
          });
          if (!response.ok) {
            if (response.status === 429) {
              jupiterRateLimitedUntil = Date.now() + JUPITER_RATE_LIMIT_COOLDOWN_MS;
              console.warn("KEXIUM Jupiter token lookup rate-limited; cooling down for 120 seconds");
            } else console.warn("KEXIUM Jupiter token lookup HTTP", response.status);
            return {};
          }
          const payload = await response.json();
          const token = (Array.isArray(payload) ? payload : []).find(item => item?.id === mint);
          if (!token) return {};
          const stats = token.stats24h || {};
          const buy = Number(stats.buyVolume), sell = Number(stats.sellVolume);
          return {
            name: token.name || null, symbol: token.symbol || null,
            market_cap_usd: token.mcap ?? null, fdv_usd: token.fdv ?? null,
            liquidity_usd: token.liquidity ?? null,
            volume_24h_usd: Number.isFinite(buy) && Number.isFinite(sell) ? buy + sell : stats.volume ?? stats.volumeUsd ?? null,
            price_usd: token.usdPrice ?? null, price_change_24h: stats.priceChange ?? null,
            image_url: normalizeImageUrl(token.icon || null),
            graduated_pool: token.graduatedPool ?? null,
            graduated_at: token.graduatedAt ?? null,
            launchpad: token.launchpad ?? null
          };
        } catch (error) {
          console.warn("KEXIUM Jupiter token lookup failed", error?.message || error);
          return {};
        }
      })();
      jupiterTokenMetricsInFlight.set(mint, request);
      try {
        const value = await request;
        jupiterTokenMetricsCache.set(mint, { at: Date.now(), value });
        metrics[mint] = value;
      } finally { jupiterTokenMetricsInFlight.delete(mint); }
      if (Date.now() < jupiterRateLimitedUntil) break;
      await new Promise(resolve => setTimeout(resolve, 350));
    }
  };
  await Promise.all(Array.from({ length: Math.min(1, unique.length) }, worker));
  return metrics;
}

let jupiterGraduatedCache = { at: 0, items: [] };
let jupiterGraduatedInFlight = null;
async function fetchJupiterGraduatedTokens() {
  if (Date.now() - jupiterGraduatedCache.at < 90000) return jupiterGraduatedCache.items;
  if (Date.now() < jupiterRateLimitedUntil) return jupiterGraduatedCache.items;
  if (jupiterGraduatedInFlight) return jupiterGraduatedInFlight;
  jupiterGraduatedInFlight = (async () => {
    const headers = { accept: "application/json" };
    if (process.env.JUPITER_API_KEY) headers["x-api-key"] = process.env.JUPITER_API_KEY;
    const endpoints = [
      "https://api.jup.ag/tokens/v2/recent",
      "https://api.jup.ag/tokens/v2/toptraded/24h?limit=100"
    ];
    const byMint = new Map();
    for (const url of endpoints) {
      if (Date.now() < jupiterRateLimitedUntil) break;
      let payload;
      try {
        const response = await fetch(url, { headers, cache: "no-store", signal: AbortSignal.timeout(5000) });
        if (response.status === 429) {
          jupiterRateLimitedUntil = Date.now() + JUPITER_RATE_LIMIT_COOLDOWN_MS;
          console.warn("KEXIUM Jupiter graduated discovery rate-limited; cooling down for 120 seconds");
          break;
        }
        if (!response.ok) throw new Error("Jupiter graduated discovery returned HTTP " + response.status);
        payload = await response.json();
      } catch (error) {
        console.warn("KEXIUM Jupiter graduated discovery unavailable:", error?.message || error);
        continue;
      }
      for (const token of (Array.isArray(payload) ? payload : [])) {
        const mint = token?.id;
        if (!mint || (!token.graduatedAt && !token.graduatedPool)) continue;
        const launchpad = String(token.launchpad || "").toLowerCase();
        const source = launchpad.includes("meteora") || launchpad.includes("met-dbc") ? "meteora-dbc"
          : launchpad.includes("stonk") ? "stonkfun"
          : launchpad.includes("bonk") || launchpad.includes("letsbonk") ? "bonk"
          : launchpad.includes("raydium") || launchpad.includes("launchlab") ? "raydium-launchlab"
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
    if (items.length || !jupiterGraduatedCache.items.length) {
      jupiterGraduatedCache = { at: Date.now(), items };
    } else {
      jupiterGraduatedCache.at = Date.now();
    }
    console.info("KEXIUM Jupiter graduated discovery", {
      count: jupiterGraduatedCache.items.length,
      launchpads: [...new Set(jupiterGraduatedCache.items.map(item => item.launchpad))]
    });
    return jupiterGraduatedCache.items;
  })();
  try { return await jupiterGraduatedInFlight; }
  finally { jupiterGraduatedInFlight = null; }
}
function normalizeImageUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const image = value.trim();
  if (/^https?:\/\//i.test(image) && !/lens\.google\.com|google\.com\/uploadbyurl/i.test(image)) return image;
  if (image.startsWith("ipfs://")) return "https://gateway.pinata.cloud/ipfs/" + image.slice(7).replace(/^ipfs\//, "");
  if (/^https?:\/\/(?:ipfs\.io|dweb\.link)\/ipfs\//i.test(image)) return image.replace(/^https?:\/\/(?:ipfs\.io|dweb\.link)\/ipfs\//i, "https://gateway.pinata.cloud/ipfs/");
  if (image.startsWith("ar://")) return "https://arweave.net/" + image.slice(5);
  return null;
}

async function fetchMetadataImage(uri) {
  if (typeof uri !== "string" || !uri.trim()) return null;
  let url = uri.trim();
  if (url.startsWith("ipfs://")) url = "https://gateway.pinata.cloud/ipfs/" + url.slice(7).replace(/^ipfs\//, "");
  else if (url.startsWith("ar://")) url = "https://arweave.net/" + url.slice(5);
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  const host = parsed.hostname.toLowerCase();
  const allowed = host === "ipfs.io" || host === "gateway.pinata.cloud" ||
    host === "nftstorage.link" || host === "w3s.link" || host === "dweb.link" ||
    host === "ipfs.filebase.io" || host.endsWith(".myfilebase.com") ||
    host === "meta.uxento.io" || host === "m.rapidlaunch.io" ||
    host === "cdn.tokencdn.xyz" || host === "gg.sc" ||
    host === "api.vortexdeployer.com" || host === "j7m.io" ||
    host === "metadata.j7tracker.io" || host === "ipfs.launchblitz.ai" ||
    host === "meta.thecompanysol.fun" || host === "bouncyapple.pages.dev" || host === "qleaf.fun" ||
    host === "meta.sdfgsdfsdf.uk" || host === "pf.jake-98.workers.dev" ||
    (host === "storage.googleapis.com" && (parsed.pathname.startsWith("/pump-fun-metadata/metadata/") || parsed.pathname.startsWith("/padre-user-content-store/coin-launch-metadata-"))) ||
    host === "turbo-gateway.com" || host === "arweave.net";
  if (parsed.protocol !== "https:" || !allowed) return null;
  const ipfsMatch = parsed.pathname.match(/\/ipfs\/(.+)$/);
  const candidates = [];
  if (ipfsMatch) {
    const path = ipfsMatch[1];
    candidates.push(
      "https://gateway.pinata.cloud/ipfs/" + path,
      "https://dweb.link/ipfs/" + path,
      "https://nftstorage.link/ipfs/" + path,
      "https://ipfs.io/ipfs/" + path
    );
  }
  candidates.push(parsed.toString());
  const resolvedImages = await Promise.all([...new Set(candidates)].map(async candidate => {
    try {
      const response = await fetch(candidate, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(2200)
      });
      if (!response.ok) return null;
      const metadata = await response.json();
      const nested = metadata?.metadata || metadata?.data?.metadata ||
        metadata?.data || metadata?.token || metadata?.content || {};
      const files = Array.isArray(metadata?.properties?.files) ? metadata.properties.files :
        Array.isArray(nested?.properties?.files) ? nested.properties.files : [];
      const image = metadata?.image || metadata?.image_url || metadata?.image_uri ||
        metadata?.imageUri || metadata?.properties?.image || nested?.image ||
        nested?.image_url || nested?.image_uri || nested?.imageUrl ||
        nested?.properties?.image || files.find(file => /image/i.test(file?.type || ""))?.uri ||
        metadata?.extensions?.image || nested?.extensions?.image || null;
      const imageValue = typeof image === "string" ? image :
        (image?.uri || image?.url || image?.src || image?.image || null);
      return normalizeImageUrl(imageValue);
    } catch { return null; }
  }));
  return resolvedImages.find(Boolean) || null;
}

async function fetchPumpFunCoinDetails(mint) {
  if (!mint) return null;
  const endpoints = [
    "https://frontend-api-v3.pump.fun/coins-v2/" + encodeURIComponent(mint),
    "https://frontend-api-v3.pump.fun/coins/" + encodeURIComponent(mint) + "?sync=true"
  ];
  for (const url of endpoints) {
    try {
      const response = await fetch(url, {
        headers: { accept: "application/json", origin: "https://pump.fun", referer: "https://pump.fun/" },
        cache: "no-store",
        signal: AbortSignal.timeout(2800)
      });
      if (!response.ok) continue;
      const payload = await response.json();
      const coin = payload?.coin || payload?.data || payload;
      if (!coin || typeof coin !== "object") continue;
      const image = normalizeImageUrl(coin.image_uri || coin.image_url || coin.image || coin.uri_image);
      const created = asTimestamp(coin.created_timestamp ?? coin.created_at ?? coin.createdAt ?? coin.creation_time);
      const decimals = Number(coin.decimals ?? 6);
      const realReserveRaw = coin.real_token_reserves ?? coin.realTokenReserves;
      const realReserveTokens = realReserveRaw == null ? NaN : Number(realReserveRaw) / Math.pow(10, Number.isFinite(decimals) ? decimals : 6);
      const curveProgressRaw = coin.graduation_progress ?? coin.graduationProgress ?? coin.bonding_curve_progress ?? coin.bondingCurveProgress ?? coin.progress;
      const curveProgress = curveProgressRaw == null
        ? (Number.isFinite(realReserveTokens) ? 100 * (1 - realReserveTokens / 793100000) : null)
        : Number(curveProgressRaw);
      const value = {
        name: coin.name || null,
        symbol: coin.symbol || null,
        image_url: image,
        metadata_uri: coin.metadata_uri || coin.metadataUri || null,
        created_at: created,
        graduation_progress: Number.isFinite(curveProgress) ? Math.max(0, Math.min(100, curveProgress <= 1 ? curveProgress * 100 : curveProgress)) : null,
        market_cap_usd: coin.usd_market_cap ?? coin.market_cap_usd ?? null,
        fdv_usd: coin.fdv_usd ?? null,
        liquidity_usd: coin.liquidity_usd ?? null,
        volume_24h_usd: coin.volume_24h_usd ?? coin.volume_24h ?? null,
        price_usd: coin.price_usd ?? null,
        description: coin.description || null
      };
      if (Object.values(value).some(item => item !== null && item !== undefined && item !== "")) return value;
    } catch (error) {
      console.warn("KEXIUM Pump.fun coin metadata fallback failed:", mint, error?.message || error);
    }
  }
  return null;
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
async function fetchPumpDataPrices(mints) {
  if (!mints.length) return {};
  try {
    const response = await fetch("https://pumpdata.fun/price.json?mints=" + mints.map(encodeURIComponent).join(","), {
      headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(2500)
    });
    if (!response.ok) return {};
    const payload = await response.json();
    const values = Array.isArray(payload?.prices) ? payload.prices :
      Array.isArray(payload?.rows) ? payload.rows : [];
    const rows = Array.isArray(payload?.columns) && values.length && Array.isArray(values[0])
      ? values.map(value => Object.fromEntries(payload.columns.map((key, index) => [key, value[index]])))
      : values;
    const result = {};
    rows.forEach((row, index) => {
      if (Array.isArray(row)) {
        const mint = mints[index];
        if (mint) result[mint] = { market_cap_usd: row[1] ?? null, price_usd: row[3] ?? null };
        return;
      }
      const mint = row?.mint || row?.token_mint || mints[index];
      if (!mint) return;
      const rawProgress = row?.curve_progress ?? row?.graduation_progress ?? null;
      const parsedProgress = rawProgress == null || rawProgress === "" ? NaN : Number(rawProgress);
      const priceUsd = Number(row?.price_usd ?? row?.price);
      const priceSol = Number(row?.price_sol ?? row?.price_in_sol);
      const payloadSolUsd = Number(payload?.sol_usd);
      const derivedSolUsd = Number.isFinite(priceUsd) && priceUsd > 0 &&
        Number.isFinite(priceSol) && priceSol > 0 ? priceUsd / priceSol : NaN;
      const solUsd = Number.isFinite(payloadSolUsd) && payloadSolUsd > 0
        ? payloadSolUsd : (Number.isFinite(derivedSolUsd) && derivedSolUsd > 0 ? derivedSolUsd : null);
      if (solUsd) pumpDataSolUsd = solUsd;
      result[mint] = {
        market_cap_usd: row?.market_cap_usd ?? row?.mcap_usd ?? row?.market_cap ?? null,
        price_usd: row?.price_usd ?? row?.price ?? null,
        token_supply: row?.supply_now ?? row?.supply ?? null,
        sol_usd: solUsd,
        quote_mint: row?.quote_mint ?? row?.quote ?? null,
        // Keep PumpData's value as an explicit percent field so values
        // below 1% are not mistaken for a 0-1 fraction a second time.
        graduation_progress_percent: Number.isFinite(parsedProgress)
          ? Math.max(0, Math.min(100, parsedProgress <= 1 ? parsedProgress * 100 : parsedProgress)) : null,
        last_trade: row?.last_trade || null,
        price_source: row?.source || null
      };
    });
    return result;
  } catch { return {}; }
}
let pumpDataSolUsd = null;
const pumpDataCandleCache = new Map();
const pumpDataCandleInFlight = new Map();
let pumpDataCandleBudgetWindow = 0;
let pumpDataCandleBudgetUsed = 0;
let pumpDataCandleCooldownUntil = 0;
function takePumpDataCandleBudget() {
  if (Date.now() < pumpDataCandleCooldownUntil) return false;
  const hasFreeKey = Boolean(process.env.PUMPDATA_API_KEY);
  const windowMs = hasFreeKey ? 60 * 1000 : 60 * 60 * 1000;
  const limit = 12;
  const window = Math.floor(Date.now() / windowMs);
  if (window !== pumpDataCandleBudgetWindow) {
    pumpDataCandleBudgetWindow = window;
    pumpDataCandleBudgetUsed = 0;
  }
  if (pumpDataCandleBudgetUsed >= limit) return false;
  pumpDataCandleBudgetUsed += 1;
  return true;
}
async function fetchPumpDataCandleVolume(mint) {
  const cached = pumpDataCandleCache.get(mint);
  const ttl = cached?.value == null ? 60 * 60 * 1000 :
    (process.env.PUMPDATA_API_KEY ? 10 * 60 * 1000 : 6 * 60 * 60 * 1000);
  if (cached && Date.now() - cached.at < ttl) return cached.value;
  if (pumpDataCandleInFlight.has(mint)) return pumpDataCandleInFlight.get(mint);
  if (!takePumpDataCandleBudget()) return cached?.value ?? null;
  const request = (async () => {
    try {
      const headers = { accept: "application/json" };
      if (process.env.PUMPDATA_API_KEY) headers["x-api-key"] = process.env.PUMPDATA_API_KEY;
      const response = await fetch(PUMPDATA + "/candles/" + encodeURIComponent(mint) + ".json?res=1h&limit=24", {
        headers, cache: "no-store", signal: AbortSignal.timeout(3500)
      });
      if (!response.ok) {
        if (response.status === 429) {
          pumpDataCandleCooldownUntil = Date.now() + 5 * 60 * 1000;
          console.warn("KEXIUM PumpData candle volume rate-limited; pausing candle requests for five minutes");
        } else {
          console.warn("KEXIUM PumpData candle volume HTTP", response.status);
        }
        return cached?.value ?? null;
      }
      const payload = await response.json();
      const candles = Array.isArray(payload?.candles) ? payload.candles : [];
      const solUsd = Number(payload?.sol_usd);
      if (Number.isFinite(solUsd) && solUsd > 0) {
        pumpDataSolUsd = solUsd;
        for (const knownMint of Object.keys(lastChanceFastCache.metrics)) applyCurveLiquidity(knownMint);
      }
      if (!candles.length) {
        pumpDataCandleCache.set(mint, { at: Date.now(), value: null });
        console.info("KEXIUM PumpData candle volume", { mint, candles: 0, quote: payload?.quote || null, solUsd: pumpDataSolUsd });
        return null;
      }
      const volume = candles.reduce((sum, candle) => {
        const value = Number(Array.isArray(candle) ? candle[6] : candle?.volume_usd);
        return sum + (Number.isFinite(value) && value >= 0 ? value : 0);
      }, 0);
      pumpDataCandleCache.set(mint, { at: Date.now(), value: volume });
      console.info("KEXIUM PumpData candle volume", { mint, candles: candles.length, volumeUsd: volume, quote: payload?.quote || null, solUsd: pumpDataSolUsd });
      return volume;
    } catch (error) {
      console.warn("KEXIUM PumpData candle volume unavailable:", mint, error?.message || error);
      return cached?.value ?? null;
    }
  })().finally(() => pumpDataCandleInFlight.delete(mint));
  pumpDataCandleInFlight.set(mint, request);
  return request;
}
async function fetchPumpDataCandleVolumes(mints) {
  const unique = [...new Set(mints.filter(Boolean))].slice(0, 15);
  const output = {};
  // The no-key endpoint is burst-sensitive. One request at a time avoids the
  // 429 burst caused by three simultaneous workers.
  for (const mint of unique) {
    if (Date.now() < pumpDataCandleCooldownUntil) break;
    const value = await fetchPumpDataCandleVolume(mint);
    if (value != null) {
      const metric = { volume_24h_usd: value };
      output[mint] = metric;
      lastChanceFastCache.metrics[mint] = {
        ...(lastChanceFastCache.metrics[mint] || {}),
        ...metric
      };
    }
    await new Promise(resolve => setTimeout(resolve, 1200));
  }
  return output;
}

const dexScreenerTokenMetricsCache = new Map();
let dexScreenerRateLimitedUntil = 0;
const DEXSCREENER_METRICS_TTL_MS = 90 * 1000;
const DEXSCREENER_EMPTY_TTL_MS = 30 * 1000;
const DEXSCREENER_RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000;

async function fetchDexScreenerGraduatedMetrics(mints) {
  const unique = [...new Set(mints.filter(Boolean))];
  const output = {};
  const now = Date.now();
  const stale = [];
  for (const mint of unique) {
    const cached = dexScreenerTokenMetricsCache.get(mint);
    const ttl = cached?.value && Object.keys(cached.value).length
      ? DEXSCREENER_METRICS_TTL_MS : DEXSCREENER_EMPTY_TTL_MS;
    if (cached && now - cached.at < ttl) {
      if (cached.value && Object.keys(cached.value).length) output[mint] = { ...cached.value };
    } else {
      stale.push(mint);
    }
  }

  // Respect provider cooldown and serve stale cached data instead of creating
  // a burst of single-token fallback requests after a 429 response.
  if (Date.now() < dexScreenerRateLimitedUntil) return output;

  for (let offset = 0; offset < stale.length; offset += 30) {
    const batch = stale.slice(offset, offset + 30);
    try {
      const response = await fetch(
        "https://api.dexscreener.com/tokens/v1/solana/" + batch.map(encodeURIComponent).join(","),
        { headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(6000) }
      );
      if (response.status === 429) {
        dexScreenerRateLimitedUntil = Date.now() + DEXSCREENER_RATE_LIMIT_COOLDOWN_MS;
        console.warn("KEXIUM DexScreener rate limited; cached metrics will be served during cooldown");
        break;
      }
      if (!response.ok) {
        console.warn("KEXIUM DexScreener graduated lookup HTTP", response.status);
        continue;
      }
      const pairs = await response.json();
      if (!Array.isArray(pairs)) continue;
      const bestByMint = {};
      for (const pair of pairs) {
        const mint = pair?.baseToken?.address;
        if (!mint || !batch.includes(mint)) continue;
        const liquidity = Number(pair.liquidity?.usd || 0);
        const previous = bestByMint[mint];
        if (previous && Number(previous._liquidity_rank || 0) > liquidity) continue;
        bestByMint[mint] = {
          price_usd: pair.priceUsd == null ? null : Number(pair.priceUsd),
          market_cap_usd: pair.marketCap ?? null,
          fdv_usd: pair.fdv ?? null,
          liquidity_usd: pair.liquidity?.usd ?? null,
          volume_24h_usd: pair.volume?.h24 ?? null,
          price_change_24h: pair.priceChange?.h24 ?? null,
          image_url: normalizeImageUrl(pair.info?.imageUrl || pair.info?.header || null),
          created_at: pair.pairCreatedAt ? asTimestamp(pair.pairCreatedAt) : null,
          graduation_progress: pair.graduationProgress ?? pair.bondingCurveProgress ?? pair.progress ?? null,
          buys_24h: pair.txns?.h24?.buys ?? null,
          sells_24h: pair.txns?.h24?.sells ?? null,
          dex_id: pair.dexId || null,
          pair_address: pair.pairAddress || null,
          _liquidity_rank: liquidity
        };
      }
      for (const mint of batch) {
        const value = bestByMint[mint] || null;
        if (value) delete value._liquidity_rank;
        dexScreenerTokenMetricsCache.set(mint, { at: Date.now(), value: value || {} });
        if (value) output[mint] = value;
      }
    } catch (error) {
      console.warn("KEXIUM DexScreener graduated lookup failed:", error?.message || error);
    }
    if (offset + 30 < stale.length) await new Promise(resolve => setTimeout(resolve, 300));
  }
  return output;
}

const geckoPoolMetricsCache = new Map();
const geckoPoolMetricsInFlight = new Map();
let geckoRateLimitedUntil = 0;
const GECKO_CACHE_TTL_MS = 120000;
const GECKO_RATE_LIMIT_COOLDOWN_MS = 120000;
async function fetchGeckoGraduatedMetrics(rows) {
  const output = {};
  const candidates = rows.filter(row => row.pair_address && (
    row.price_usd == null || row.market_cap_usd == null || row.fdv_usd == null ||
    row.liquidity_usd == null || row.volume_24h_usd == null
  )).slice(0, 15);
  let cursor = 0;
  const worker = async () => {
    while (cursor < candidates.length) {
      const row = candidates[cursor++];
      const mint = row.mint || row.token_mint;
      const pool = row.pair_address;
      if (!mint || !pool) continue;
      const cached = geckoPoolMetricsCache.get(pool);
      if (cached && Date.now() - cached.at < GECKO_CACHE_TTL_MS) {
        if (cached.value) output[mint] = cached.value;
        continue;
      }
      if (Date.now() < geckoRateLimitedUntil) {
        if (cached?.value) output[mint] = cached.value;
        continue;
      }
      if (geckoPoolMetricsInFlight.has(pool)) {
        const pending = await geckoPoolMetricsInFlight.get(pool).catch(() => null);
        if (pending) output[mint] = pending;
        continue;
      }
      const request = (async () => {
        try {
          const response = await fetch("https://api.geckoterminal.com/api/v2/networks/solana/pools/" + encodeURIComponent(pool), {
            headers: { accept: "application/json;version=20230302" }, cache: "no-store", signal: AbortSignal.timeout(4500)
          });
          if (response.status === 429) {
            geckoRateLimitedUntil = Date.now() + GECKO_RATE_LIMIT_COOLDOWN_MS;
            geckoPoolMetricsCache.set(pool, { at: Date.now(), value: null });
            console.warn("KEXIUM GeckoTerminal rate-limited; cooling down for 120 seconds");
            return null;
          }
          if (!response.ok) throw new Error("GeckoTerminal pool HTTP " + response.status);
          const payload = await response.json();
          const data = payload?.data || {};
          const attr = data.attributes || {};
          const baseId = data.relationships?.base_token?.data?.id || "";
          const quoteId = data.relationships?.quote_token?.data?.id || "";
          const isBase = baseId.endsWith("_" + mint) || baseId === "solana_" + mint;
          const isQuote = quoteId.endsWith("_" + mint) || quoteId === "solana_" + mint;
          if (!isBase && !isQuote) return null;
          const value = {
            price_usd: isBase ? (attr.base_token_price_usd == null ? null : Number(attr.base_token_price_usd)) : (attr.quote_token_price_usd == null ? null : Number(attr.quote_token_price_usd)),
            market_cap_usd: isBase && attr.market_cap_usd != null ? Number(attr.market_cap_usd) : null,
            fdv_usd: isBase && attr.fdv_usd != null ? Number(attr.fdv_usd) : null,
            liquidity_usd: attr.reserve_in_usd == null ? null : Number(attr.reserve_in_usd),
            volume_24h_usd: attr.volume_usd?.h24 == null ? null : Number(attr.volume_usd.h24),
            price_change_24h: attr.price_change_percentage?.h24 == null ? null : Number(attr.price_change_percentage.h24)
          };
          geckoPoolMetricsCache.set(pool, { at: Date.now(), value });
          return value;
        } catch (error) {
          geckoPoolMetricsCache.set(pool, { at: Date.now(), value: null });
          console.warn("KEXIUM GeckoTerminal graduated pool fallback failed:", pool, error?.message || error);
          return null;
        }
      })();
      geckoPoolMetricsInFlight.set(pool, request);
      try {
        const value = await request;
        if (value) output[mint] = value;
      } finally {
        geckoPoolMetricsInFlight.delete(pool);
      }
      if (Date.now() < geckoRateLimitedUntil) break;
      await new Promise(resolve => setTimeout(resolve, 350));
    }
  };
  await Promise.all(Array.from({ length: Math.min(1, candidates.length) }, worker));
  return output;
}


const dexLastCache = { at: 0, value: {} };
let dexLastRateLimitedUntil = 0;
let dexLastInFlight = null;
async function fetchDexScreenerLastMetrics(mints) {
  if (Date.now() < dexLastRateLimitedUntil) return dexLastCache.value;
  if (dexLastCache.at && Date.now() - dexLastCache.at < 20000) return dexLastCache.value;
  if (dexLastInFlight) return dexLastInFlight;
  const unique = [...new Set(mints.filter(Boolean))].slice(0, 30);
  if (!unique.length) return {};
  dexLastInFlight = (async () => {
    try {
      const response = await fetch(
        "https://api.dexscreener.com/tokens/v1/solana/" + unique.map(encodeURIComponent).join(","),
        { headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(6500) }
      );
      if (!response.ok) {
        if (response.status === 429) dexLastRateLimitedUntil = Date.now() + 90000;
        console.warn("KEXIUM Last Chance DexScreener batch lookup HTTP", response.status);
        return dexLastCache.value;
      }
      const pairs = await response.json();
      const output = {};
      if (!Array.isArray(pairs)) return dexLastCache.value;
      for (const pair of pairs) {
        const mint = pair?.baseToken?.address;
        if (!mint || !unique.includes(mint)) continue;
        const liquidity = Number(pair.liquidity?.usd || 0);
        const prior = output[mint];
        if (prior && Number(prior._liquidity_rank || 0) >= liquidity) continue;
        output[mint] = {
          name: pair.baseToken?.name || null,
          symbol: pair.baseToken?.symbol || null,
          price_usd: pair.priceUsd == null ? null : Number(pair.priceUsd),
          market_cap_usd: pair.marketCap ?? null,
          fdv_usd: pair.fdv ?? null,
          liquidity_usd: pair.liquidity?.usd ?? null,
          volume_24h_usd: pair.volume?.h24 ?? null,
          price_change_24h: pair.priceChange?.h24 ?? null,
          image_url: normalizeImageUrl(pair.info?.imageUrl || pair.info?.header || null),
          dex_id: pair.dexId || null,
          pair_address: pair.pairAddress || null,
          _liquidity_rank: liquidity
        };
      }
      for (const value of Object.values(output)) delete value._liquidity_rank;
      if (Object.keys(output).length) {
        dexLastCache.at = Date.now();
        dexLastCache.value = { ...dexLastCache.value, ...output };
      }
      console.info("KEXIUM Last Chance DexScreener batch enrichment", { requested: unique.length, enriched: Object.keys(output).length });
      return output;
    } catch (error) {
      console.warn("KEXIUM Last Chance DexScreener batch lookup failed:", error?.message || error);
      return dexLastCache.value;
    }
  })();
  try { return await dexLastInFlight; }
  finally { dexLastInFlight = null; }
}

const geckoLastCache = { at: 0, value: {} };
let geckoLastInFlight = null;
let geckoLastRateLimitedUntil = 0;
async function fetchGeckoLastMetrics(rows) {
  if (Date.now() - geckoLastCache.at < 90000) return geckoLastCache.value;
  if (Date.now() < geckoLastRateLimitedUntil) return geckoLastCache.value;
  if (geckoLastInFlight) return geckoLastInFlight;
  const mints = [...new Set(rows.map(row => row.mint || row.token_mint).filter(Boolean))].slice(0, 30);
  if (!mints.length) return {};
  geckoLastInFlight = (async () => {
    const headers = { accept: "application/json;version=20230302" };
    const base = "https://api.geckoterminal.com/api/v2/networks/solana/tokens/multi/";
    const requests = await Promise.allSettled([
      fetch(base + mints.map(encodeURIComponent).join(","), { headers, cache: "no-store", signal: AbortSignal.timeout(6000) }),
      fetch(base + mints.map(encodeURIComponent).join(",") + "/info", { headers, cache: "no-store", signal: AbortSignal.timeout(6000) })
    ]);
    const output = {};
    for (const result of requests) {
      if (result.status !== "fulfilled") continue;
      const response = result.value;
      if (response.status === 429) {
        geckoLastRateLimitedUntil = Date.now() + 120000;
        console.warn("KEXIUM Last Chance GeckoTerminal rate-limited; cooling down for 120 seconds");
        continue;
      }
      if (!response.ok) continue;
      let payload;
      try { payload = await response.json(); } catch { continue; }
      for (const item of (Array.isArray(payload?.data) ? payload.data : [])) {
        const attr = item?.attributes || {};
        const mint = attr.address || String(item?.id || "").replace(/^solana_/, "");
        if (!mint) continue;
        const current = output[mint] || {};
        const volume = attr.volume_usd || {};
        const image = attr.image_url || attr.image?.large || attr.image?.small || attr.image?.thumb;
        output[mint] = {
          ...current,
          name: attr.name || current.name || null,
          symbol: attr.symbol || current.symbol || null,
          image_url: normalizeImageUrl(image || current.image_url),
          price_usd: attr.price_usd == null ? current.price_usd ?? null : Number(attr.price_usd),
          market_cap_usd: attr.market_cap_usd == null ? current.market_cap_usd ?? null : Number(attr.market_cap_usd),
          fdv_usd: attr.fdv_usd == null ? current.fdv_usd ?? null : Number(attr.fdv_usd),
          liquidity_usd: attr.total_reserve_in_usd == null ? current.liquidity_usd ?? null : Number(attr.total_reserve_in_usd),
          volume_24h_usd: volume.h24 == null ? current.volume_24h_usd ?? null : Number(volume.h24)
        };
      }
    }
    if (Object.keys(output).length) {
      geckoLastCache.at = Date.now();
      geckoLastCache.value = { ...geckoLastCache.value, ...output };
    }
    console.info("KEXIUM Last Chance GeckoTerminal metadata/market enrichment", { requested: mints.length, enriched: Object.keys(output).length });
    return output;
  })();
  try { return await geckoLastInFlight; }
  finally { geckoLastInFlight = null; }
}

// Chord is a separate keyless Solana token endpoint. It returns supply-derived USD
// market cap plus token image/identity and 24h pool aggregates; use it as a fallback
// when DexScreener/Gecko are rate-limited, and prefer its supply-derived cap.
const chordTokenCache = new Map();
const chordTokenInFlight = new Map();
async function fetchChordTokenInfo(mint) {
  const cached = chordTokenCache.get(mint);
  if (cached && Date.now() - cached.at < 60000) return cached.value;
  if (chordTokenInFlight.has(mint)) return chordTokenInFlight.get(mint);
  const request = (async () => {
    try {
      const response = await fetch("https://api.getchord.xyz/v1/chains/solana/token/" + encodeURIComponent(mint), {
        headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(4500)
      });
      if (!response.ok) {
        // Cache misses and transient provider errors briefly; otherwise every
        // 4-second Last Chance refresh can fan out another request per token.
        chordTokenCache.set(mint, { at: Date.now(), value: cached?.value || null });
        return cached?.value || null;
      }
      const item = await response.json();
      const price = Number(item.priceUsd);
      const supply = Number(item.supply);
      const fdv = Number.isFinite(price) && price > 0 && Number.isFinite(supply) && supply > 0 ? price * supply : null;
      const value = {
        name: item.name || null,
        symbol: item.symbol || null,
        image_url: normalizeImageUrl(item.image || item.image_url || item.imageUrl || item.icon || item.logo || null),
        graduation_progress: (() => {
          const raw = item.graduationProgress ?? item.graduation_progress ??
            item.bondingCurveProgress ?? item.bonding_curve_progress ?? item.curveProgress ?? null;
          const parsed = raw == null || raw === "" ? NaN : Number(raw);
          return Number.isFinite(parsed) ? Math.max(0, Math.min(100, parsed <= 1 ? parsed * 100 : parsed)) : null;
        })(),
        created_at: asTimestamp(item.firstSeen),
        price_usd: Number.isFinite(price) && price > 0 ? price : null,
        market_cap_usd: Number.isFinite(Number(item.marketCapUsd)) && Number(item.marketCapUsd) > 0 ? Number(item.marketCapUsd) : null,
        fdv_usd: fdv,
        liquidity_usd: Number.isFinite(Number(item.liquidityUsd)) && Number(item.liquidityUsd) > 0 ? Number(item.liquidityUsd) : null,
        volume_24h_usd: item.volume24hUsd == null ? null : (Number.isFinite(Number(item.volume24hUsd)) && Number(item.volume24hUsd) >= 0 ? Number(item.volume24hUsd) : null),
        price_change_24h: item.change24hPct == null ? null : (Number.isFinite(Number(item.change24hPct)) ? Number(item.change24hPct) : null)
      };
      if (Object.values(value).some(v => v !== null && v !== undefined && v !== "")) {
        chordTokenCache.set(mint, { at: Date.now(), value });
        return value;
      }
      chordTokenCache.set(mint, { at: Date.now(), value: cached?.value || null });
      return cached?.value || null;
    } catch (error) {
      chordTokenCache.set(mint, { at: Date.now(), value: cached?.value || null });
      console.warn("KEXIUM Last Chance Chord token lookup unavailable:", mint, error?.message || error);
      return cached?.value || null;
    }
  })().finally(() => chordTokenInFlight.delete(mint));
  chordTokenInFlight.set(mint, request);
  return request;
}
async function fetchChordTokenInfoBatch(mints) {
  const output = {};
  let cursor = 0;
  const worker = async () => {
    while (cursor < mints.length) {
      const mint = mints[cursor++];
      const value = await fetchChordTokenInfo(mint);
      if (value) output[mint] = value;
    }
  };
  // Token lookups are independent and keyless; parallelize enough to avoid
  // serial batches delaying the first usable market data for new launches.
  await Promise.all(Array.from({ length: Math.min(5, mints.length) }, worker));
  return output;
}

const pumpCoinCache = new Map();
async function fetchCachedPumpCoinDetails(mint) {
  const cached = pumpCoinCache.get(mint);
  if (cached && Date.now() - cached.at < 10000) return cached.value;
  const value = await fetchPumpFunCoinDetails(mint);
  if (value) pumpCoinCache.set(mint, { at: Date.now(), value });
  return value;
}

const shrineTokenInfoCache = new Map();
const shrineTokenInfoInFlight = new Map();
async function fetchShrineTokenInfo(mint) {
  const cached = shrineTokenInfoCache.get(mint);
  const cacheTtl = cached?.value?.image_url ? 5 * 60 * 1000 : 60000;
  if (cached && Date.now() - cached.at < cacheTtl) return cached.value;
  if (shrineTokenInfoInFlight.has(mint)) return shrineTokenInfoInFlight.get(mint);
  const request = (async () => {
    try {
      const response = await fetch("https://sol.shrine.trade/metadata?mint=" + encodeURIComponent(mint), {
        headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(2500)
      });
      if (!response.ok) return cached?.value || null;
      const payload = await response.json();
      const item = payload?.token || payload?.data?.token || payload?.data ||
        payload?.result?.token || payload?.result || payload;
      const metadata = item?.metadata || item?.tokenMetadata || item?.token_metadata || {};
      const pumpfun = item?.pumpfun || item?.pump_fun || {};
      const bonding = item?.bonding_curve || item?.bondingCurve || item?.curve || {};
      const rawProgress = item.graduation_progress ?? item.graduationProgress ??
        item.bonding_curve_progress ?? item.bondingCurveProgress ?? item.curve_progress ??
        item.curveProgress ?? item.progress ?? pumpfun.graduation_progress ??
        bonding.graduation_progress ?? bonding.progress ?? null;
      const parsedProgress = rawProgress == null || rawProgress === "" ? NaN : Number(rawProgress);
      const imageValue = item.image || item.image_url || item.imageUrl || item.image_uri ||
        item.imageUri || item.icon || item.logo || metadata.image || metadata.image_url ||
        metadata.imageUri || metadata.image_uri || metadata.properties?.image ||
        item.extensions?.image || null;
      const uri = item.metadata_uri || item.metadataUri || item.uri || metadata.uri || null;
      const value = {
        name: item.name || metadata.name || null,
        symbol: item.symbol || metadata.symbol || null,
        description: item.description || metadata.description || null,
        image_url: normalizeImageUrl(typeof imageValue === "string" ? imageValue :
          (imageValue?.uri || imageValue?.url || imageValue?.src || null)),
        metadata_uri: uri,
        created_at: asTimestamp(item.created_at || item.createdAt || item.timestamp || item.firstSeen),
        price_usd: item.priceUSD ?? item.price_usd ?? item.priceUsd ?? null,
        market_cap_usd: item.marketCapUSD ?? item.market_cap_usd ?? item.marketCapUsd ?? null,
        liquidity_usd: item.liquidityUSD ?? item.liquidity_usd ?? item.liquidityUsd ?? null,
        volume_24h_usd: item.volume24hUSD ?? item.volume_24h_usd ?? item.volume24hUsd ?? null,
        graduation_progress: Number.isFinite(parsedProgress)
          ? Math.max(0, Math.min(100, parsedProgress <= 1 ? parsedProgress * 100 : parsedProgress)) : null,
        launchpad: typeof item.launchpad === "string" ? item.launchpad :
          (item.protocol || item.program || null),
        pair_address: item.pool || item.pair || item.pair_address || null,
        real_sol_reserves: pumpfun.real_sol_reserves ?? item.real_sol_reserves ?? bonding.real_sol_reserves ?? null,
        real_token_reserves: pumpfun.real_token_reserves ?? item.real_token_reserves ?? bonding.real_token_reserves ?? null,
        decimals: item.decimals ?? null,
        quote_mint: pumpfun.quote_mint || item.quote || null,
        metadata_fetched: item.metadata_fetched ?? null
      };
      shrineTokenInfoCache.set(mint, { at: Date.now(), value });
      return value;
    } catch (error) {
      console.warn("KEXIUM Last Chance Shrine metadata unavailable:", mint, error?.message || error);
      return cached?.value || null;
    }
  })().finally(() => shrineTokenInfoInFlight.delete(mint));
  shrineTokenInfoInFlight.set(mint, request);
  return request;
}
let shrineMetadataBatchInFlight = null;
async function fetchShrineTokenInfoBatch(mints, metadataUris = {}) {
  if (shrineMetadataBatchInFlight) return shrineMetadataBatchInFlight;
  const unique = [...new Set(mints.filter(Boolean))].slice(0, 15);
  shrineMetadataBatchInFlight = (async () => {
    const output = {};
    for (const mint of unique) {
      const cached = shrineTokenInfoCache.get(mint);
      const ttl = cached?.value?.image_url ? 5 * 60 * 1000 : 60000;
      if (cached && Date.now() - cached.at < ttl) {
        output[mint] = cached.value;
        mergeShrineInfoIntoLastChanceCache(mint, cached.value, metadataUris[mint]);
        continue;
      }
      const value = await fetchShrineTokenInfo(mint);
      if (value) {
        output[mint] = value;
        mergeShrineInfoIntoLastChanceCache(mint, value, metadataUris[mint]);
        console.info("KEXIUM Last Chance token metadata", {
          mint,
          image: Boolean(value.image_url || metadataUris[mint]),
          reserves: value.real_sol_reserves != null && value.real_token_reserves != null,
          quote: value.quote_mint || null
        });
      }
      // Shrine's free metadata endpoint is paced at one request per second.
      await new Promise(resolve => setTimeout(resolve, 1050));
    }
    return output;
  })().finally(() => { shrineMetadataBatchInFlight = null; });
  return shrineMetadataBatchInFlight;
}

const lastChanceFastCache = { at: 0, metrics: {}, images: {} };
const lastChanceMetadataImageInFlight = new Map();
const lastChanceMetadataImageCheckedAt = new Map();
function resolveLastChanceImage(mint, uri) {
  if (!mint || !uri || lastChanceFastCache.images[mint]) return Promise.resolve(null);
  const checkedAt = lastChanceMetadataImageCheckedAt.get(mint) || 0;
  if (checkedAt && Date.now() - checkedAt < 5 * 60 * 1000) return Promise.resolve(null);
  if (lastChanceMetadataImageInFlight.has(mint)) return lastChanceMetadataImageInFlight.get(mint);
  const task = fetchMetadataImage(uri).then(resolved => {
    lastChanceMetadataImageCheckedAt.set(mint, Date.now());
    if (resolved) {
      lastChanceFastCache.images[mint] = resolved;
      lastChanceFastCache.metrics[mint] = {
        ...(lastChanceFastCache.metrics[mint] || {}),
        image_url: resolved
      };
      console.info("KEXIUM Last Chance image resolved", { mint, image: resolved });
    } else {
      console.info("KEXIUM Last Chance metadata has no resolvable image", { mint, uri });
    }
    return resolved;
  }).catch(error => {
    lastChanceMetadataImageCheckedAt.set(mint, Date.now());
    console.warn("KEXIUM Last Chance image lookup failed", { mint, error: error?.message || error });
    return null;
  }).finally(() => lastChanceMetadataImageInFlight.delete(mint));
  lastChanceMetadataImageInFlight.set(mint, task);
  return task;
}
async function fetchLastChanceMetadataImages(metadataUris) {
  const jobs = Object.entries(metadataUris).filter(([mint, uri]) =>
    mint && uri && !lastChanceFastCache.images[mint]);
  let cursor = 0;
  const worker = async () => {
    while (cursor < jobs.length) {
      const [mint, uri] = jobs[cursor++];
      await resolveLastChanceImage(mint, uri);
    }
  };
  await Promise.all(Array.from({ length: Math.min(6, jobs.length) }, worker));
}
function applyCurveLiquidity(mint) {
  const current = lastChanceFastCache.metrics[mint] || {};
  const price = Number(current.price_usd);
  const solUsd = Number(current.sol_usd ?? pumpDataSolUsd);
  const decimals = Number(current.decimals);
  const realSol = Number(current.real_sol_reserves);
  const realTokens = Number(current.real_token_reserves);
  const quote = String(current.quote_mint || "");
  if (Number.isFinite(price) && price > 0 && Number.isFinite(solUsd) && solUsd > 0 &&
      Number.isFinite(realSol) && realSol >= 0 && Number.isFinite(realTokens) && realTokens >= 0 &&
      Number.isFinite(decimals) && decimals >= 0 && decimals <= 18 &&
      quote.includes("So11111111111111111111111111111111111111112")) {
    const curveLiquidity = (realSol / 1e9) * solUsd +
      (realTokens / Math.pow(10, decimals)) * price;
    if (Number.isFinite(curveLiquidity) && curveLiquidity > 0) {
      lastChanceFastCache.metrics[mint] = { ...current, curve_liquidity_usd: curveLiquidity };
      console.info("KEXIUM Last Chance curve liquidity", { mint, usd: curveLiquidity });
    }
  }
}
function mergeShrineInfoIntoLastChanceCache(mint, info, fallbackMetadataUri = null) {
  if (!mint || !info) return;
  const current = lastChanceFastCache.metrics[mint] || {};
  const merged = { ...current };
  for (const key of ["name", "symbol", "description", "image_url", "metadata_uri",
    "price_usd", "market_cap_usd", "liquidity_usd", "volume_24h_usd",
    "graduation_progress", "pair_address"]) {
    if (info[key] != null && info[key] !== "") merged[key] = info[key];
  }
  for (const key of ["real_sol_reserves", "real_token_reserves", "decimals", "quote_mint"]) {
    if (info[key] != null) merged[key] = info[key];
  }
  lastChanceFastCache.metrics[mint] = merged;
  applyCurveLiquidity(mint);
  const image = normalizeImageUrl(info.image_url);
  if (image) {
    lastChanceFastCache.images[mint] = image;
    return;
  }
  const uri = info.metadata_uri || fallbackMetadataUri;
  if (uri && !lastChanceFastCache.images[mint]) void resolveLastChanceImage(mint, uri);
}
let lastChanceRefreshInFlight = null;
function refreshLastChanceFastCache(rows) {
  if (lastChanceRefreshInFlight) return lastChanceRefreshInFlight;
  lastChanceRefreshInFlight = (async () => {
    const selected = rows.slice(0, 15);
    const mints = selected.map(row => row.mint || row.token_mint).filter(Boolean);
    const pumpMints = selected.filter(row => String(row.source || "").toLowerCase().includes("pump") ||
      String(row.mint || "").endsWith("pump")).map(row => row.mint || row.token_mint).filter(Boolean);
    for (const row of selected) {
      const mint = row.mint || row.token_mint;
      const image = normalizeImageUrl(row.image_url || row.image_uri || row.image);
      if (mint && image) lastChanceFastCache.images[mint] = image;
    }

    // Use PumpData only for active bonding-curve price/progress. Do not call
    // its candle endpoint for volume: it frequently returns empty candles and
    // rate-limits the whole enrichment queue. DexScreener's batched token
    // endpoint is the independent, keyless source for pool liquidity, 24h
    // volume and indexed token images (including PumpSwap pairs).
    const metadataUris = Object.fromEntries(selected.map(row => [
      row.mint || row.token_mint,
      row.metadata_uri || row.metadataUri || row.uri || row.token_uri || null
    ]).filter(([mint, uri]) => mint && uri));
    // Start image resolution alongside market-data requests so Last Chance can
    // return usable token artwork on its first response instead of relying on a
    // slow, rate-limited browser-side metadata queue.
    const metadataImageTask = fetchLastChanceMetadataImages(metadataUris);
    const [pumpPriceMap, dexMarketMap, geckoMarketMap, chordMarketMap] = await Promise.all([
      fetchPumpDataPrices(pumpMints),
      fetchDexScreenerGraduatedMetrics(pumpMints),
      fetchGeckoLastMetrics(selected),
      fetchChordTokenInfoBatch(pumpMints)
    ]);
    const metrics = {};
    for (const mint of pumpMints) {
      const price = pumpPriceMap[mint] || {};
      const dex = dexMarketMap[mint] || {};
      const gecko = geckoMarketMap[mint] || {};
      const chord = chordMarketMap[mint] || {};
      // Prefer DexScreener's best indexed pool, then GeckoTerminal's token
      // aggregate, then Chord's independent token endpoint. Only non-null
      // values are merged, so an empty provider response never erases data.
      const marketSources = [dex, gecko, chord];
      const combined = {};
      for (const source of marketSources) {
        for (const [key, value] of Object.entries(source)) {
          if (key !== "_liquidity_rank" && value != null && value !== "" && combined[key] == null) {
            combined[key] = value;
          }
        }
      }
      metrics[mint] = {
        ...combined,
        ...Object.fromEntries(Object.entries({
          price_usd: price.price_usd,
          market_cap_usd: price.market_cap_usd,
          token_supply: price.token_supply,
          sol_usd: price.sol_usd,
          quote_mint: price.quote_mint,
          graduation_progress_percent: price.graduation_progress_percent
        }).filter(([, value]) => value != null && value !== ""))
      };
      const image = normalizeImageUrl(dex.image_url || gecko.image_url || chord.image_url);
      if (image) lastChanceFastCache.images[mint] = image;
    }
    // PumpData's 24 hourly candles provide an additional keyless 24h-volume
    // source when indexed pool APIs have no volume. Strictly budgeted and
    // cached per mint, so this runs in the background without slowing cards.
    void fetchPumpDataCandleVolumes(pumpMints).catch(error =>
      console.warn("KEXIUM Last Chance candle-volume fallback failed:", error?.message || error));
    const mergedMetrics = { ...lastChanceFastCache.metrics };
    for (const [mint, fresh] of Object.entries(metrics)) {
      const validFields = Object.fromEntries(Object.entries(fresh)
        .filter(([, value]) => value != null && value !== ""));
      mergedMetrics[mint] = { ...(mergedMetrics[mint] || {}), ...validFields };
    }
    lastChanceFastCache.metrics = mergedMetrics;
    for (const mint of pumpMints) applyCurveLiquidity(mint);
    lastChanceFastCache.at = Date.now();

    // No per-token candle polling here. The previous PumpData candle queue
    // returned empty datasets for new launches and triggered 429 cooldowns.
    // Pool volume is now taken from the single batched DexScreener response.

    // Image metadata is fetched in parallel with market metrics above.
    // Keep failures isolated so one malformed URI cannot break the feed.
    await metadataImageTask.catch(error =>
      console.warn("KEXIUM Last Chance image batch failed:", error?.message || error));
    void fetchShrineTokenInfoBatch(pumpMints, metadataUris).then(shrineInfoMap => {
      console.info("KEXIUM Last Chance Shrine metadata enrichment", {
        requested: pumpMints.length,
        enriched: Object.keys(shrineInfoMap).length,
        images: Object.values(shrineInfoMap).filter(info => Boolean(info.image_url)).length
      });
    }).catch(error => console.warn("KEXIUM Last Chance Shrine metadata batch failed:", error?.message || error));

    console.info("KEXIUM Last Chance fast enrichment", {
      tokens: selected.length,
      marketData: Object.keys(metrics).length,
      dex: Object.keys(dexMarketMap).length,
      gecko: Object.keys(geckoMarketMap).length,
      chord: Object.keys(chordMarketMap).length,
      images: Object.values(metrics).filter(value => Boolean(value.image_url)).length,
      volumeFallback: "pumpdata-hourly-candles"
    });
  })().catch(error => {
    console.warn("KEXIUM Last Chance background refresh failed:", error?.message || error);
  }).finally(() => { lastChanceRefreshInFlight = null; });
  return lastChanceRefreshInFlight;
}

function imageUrlMatchesMint(value, mint) {
  if (typeof value !== "string" || !value) return false;
  try {
    const parsed = new URL(value);
    const addressLike = (parsed.pathname + " " + parsed.search).match(/[1-9A-HJ-NP-Za-km-z]{32,44}/g) || [];
    return addressLike.length === 0 || addressLike.every(address => address === mint);
  } catch { return false; }
}

function normalizeItem(row, category, metrics, metadataImages = {}, tokenDetails = {}) {
  const mint = row.mint || row.token_mint;
  const market = metrics[mint] || {};
  const details = tokenDetails[mint] || {};
  // Prefer the launchpad's authoritative creation timestamp over the time Shrine
  // first observed or re-emitted the token. This avoids showing every feed refresh
  // as if the token had just launched.
  const created = asTimestamp(details.created_at || row.created || row.created_at || row.launch_time || market.created_at);
  const graduatedAt = asTimestamp(row.graduated_at || row.migrated_at || row.completed_at);
  const positivePrice = [market.price_usd, row.price_usd, row.price, details.price_usd]
    .map(value => value == null || value === "" ? NaN : Number(value))
    .find(value => Number.isFinite(value) && value > 0);
  const priceCandidate = positivePrice ?? NaN;
  const supplyCandidate = Number(market.token_supply ?? row.token_supply);
  const derivedCap = Number.isFinite(priceCandidate) && priceCandidate > 0 &&
    Number.isFinite(supplyCandidate) && supplyCandidate > 0 ? priceCandidate * supplyCandidate : null;
  const reportedCap = Number(market.market_cap_usd ?? row.market_cap_usd ?? row.market_cap ?? row.mc ?? details.market_cap_usd);
  // New-launch feeds occasionally expose a unit-scaled cap (for example price
  // multiplied by 1,000 instead of the token's full supply). When the saved
  // launch supply proves a discrepancy greater than 10x, use price × supply.
  // Pump.fun launches have a fixed 1B token supply; before migration, the
  // launchpad market cap is price × minted supply. Use this only when the
  // stored supply is present and the launchpad is explicitly Pump.fun.
  const pumpFunCurveCap = String(row.source || "").toLowerCase() === "pumpfun" &&
    Number.isFinite(derivedCap) && derivedCap > 0 ? derivedCap : null;
  const marketCap = Number.isFinite(reportedCap) && reportedCap > 0 ? reportedCap : pumpFunCurveCap;
  const reportedFdv = Number(market.fdv_usd ?? row.fdv_usd ?? row.fdv);
  const fdv = Number.isFinite(reportedFdv) && reportedFdv > 0 ? reportedFdv : derivedCap;
  return {
    mint,
    name: market.name || details.name || (row.name && row.name !== "Unknown token" ? row.name : null) || row.symbol || "Unknown token",
    symbol: market.symbol || (row.symbol && row.symbol !== "TOKEN" ? row.symbol : null) || details.symbol || "TOKEN",
    description: row.description || market.description || details.description || null,
    image_url: market.image_url || metadataImages[mint] || details.image_url ||
      (() => { const candidate = normalizeImageUrl(row.image_url || row.image_uri || row.image); return imageUrlMatchesMint(candidate, mint) ? candidate : null; })(),
    created_at: created,
    graduated_at: graduatedAt,
    complete: category === "graduated",
    launchpad: (() => {
      const stored = String(row.launchpad || "").trim();
      const live = String(market.launchpad || "").trim();
      const chosen = stored && stored.toLowerCase() !== "meteora dbc" ? stored : (live || stored || row.source || "");
      const raw = String(chosen).toLowerCase();
      if (raw.includes("bags")) return "Bags";
      if (raw.includes("believe")) return "Believe";
      if (raw.includes("jupiter")) return "Jupiter Studio";
      if (raw.includes("moon")) return "Moonshot";
      if (raw.includes("boop")) return "Boop";
      if (raw.includes("met-dbc") || raw.includes("meteora")) return "Meteora DBC";
      if (raw.includes("bonk")) return "Bonk · Raydium LaunchLab";
      if (raw.includes("stonk")) return "StonkFun · Raydium LaunchLab";
      if (raw.includes("launchlab") || raw.includes("raydium")) return "Raydium LaunchLab";
      if (raw.includes("pump")) return "Pump.fun";
      return chosen || "Solana launchpad";
    })(),
    source: row.source || null,
    graduated_pool_address: row.graduated_pool_address || null,
    graduation_progress: category === "graduated" ? 100 : (() => {
      const explicitPercent = market.graduation_progress_percent ?? row.graduation_progress_percent;
      if (explicitPercent != null && explicitPercent !== "") {
        const value = Number(explicitPercent);
        return Number.isFinite(value) && value >= 0 && value < 100 ? value : null;
      }
      const raw = market.graduation_progress ?? row._progress ?? row.graduation_progress;
      const parsed = raw == null || raw === "" ? NaN : Number(raw);
      // Legacy DB/Shrine curve values can be fractions (0-1) or percentages.
      const value = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed * 100 : parsed;
      return Number.isFinite(value) && value >= 0 && value < 100 ? value : null;
    })(),
    market_cap_usd: Number.isFinite(marketCap) && marketCap > 0 ? marketCap : null,
    fdv_usd: Number.isFinite(fdv) && fdv > 0 ? fdv : null,
    liquidity_usd: (() => { const value = Number(market.liquidity_usd ?? market.curve_liquidity_usd ?? row.liquidity_usd ?? row.liquidity); return Number.isFinite(value) && value > 0 ? value : null; })(),
    volume_24h_usd: (() => { const value = Number(market.volume_24h_usd ?? row.volume_24h_usd ?? row.volume_24h ?? row.volume); return Number.isFinite(value) && value > 0 ? value : null; })(),
    price_usd: (() => { const value = Number(market.price_usd ?? row.price_usd ?? row.price ?? details.price_usd); return Number.isFinite(value) && value > 0 ? value : null; })(),
    price_change_24h: market.price_change_24h ?? row.price_change_24h ?? row.price_change ?? null,
    dex_id: market.dex_id || null,
    pair_address: market.pair_address || row.graduated_pool_address || row.pair_address || null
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
  res.setHeader("Cache-Control", category === "last" ? "no-store" : "public, max-age=5, s-maxage=10, stale-while-revalidate=15");
  try {
    const feeds = await fetchLifecycleFeeds(category);
    let sourceRows = category === "graduated" ? feeds.graduated : feeds.lastChance;
    // A feed can contain the same mint more than once after source replays or
    // historical backfills. Collapse by mint before any metadata/market requests.
    if (category === "last") {
      const uniqueRows = new Map();
      for (const row of sourceRows) {
        const mint = String(row?.mint || row?.token_mint || "").trim();
        if (!mint) continue;
        const prior = uniqueRows.get(mint) || {};
        uniqueRows.set(mint, {
          ...prior,
          ...Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null && value !== undefined && value !== "")),
          mint
        });
      }
      // Collapse copied launches that reuse the exact same metadata URI,
      // name and symbol. Keep separate mints when their token identity differs.
      const uniqueLaunchIdentity = new Map();
      for (const row of uniqueRows.values()) {
        const metadataUri = String(row.metadata_uri || row.metadataUri || row.token_uri || "").trim().replace(/\/+$/, "").toLowerCase();
        const identity = metadataUri
          ? [String(row.name || "").trim().toLowerCase(), String(row.symbol || "").trim().toLowerCase(), metadataUri].join("|")
          : String(row.mint || "").trim();
        const prior = uniqueLaunchIdentity.get(identity);
        if (!prior || timestampValue(row.created_at || row.created || row.launch_time) > timestampValue(prior.created_at || prior.created || prior.launch_time)) {
          uniqueLaunchIdentity.set(identity, row);
        }
      }
      sourceRows = [...uniqueLaunchIdentity.values()].sort((a, b) =>
        timestampValue(b.created_at || b.created || b.launch_time) - timestampValue(a.created_at || a.created || a.launch_time) ||
        (Number(b._progress) || 0) - (Number(a._progress) || 0)
      );
      // Pump.fun can emit many more launches per minute than other platforms.
      // Round-robin the newest rows by source so supported launchpads remain
      // visible instead of being pushed below the first 30 Pump.fun entries.
      const sourceGroups = new Map();
      for (const row of sourceRows) {
        const source = String(row.source || "other").toLowerCase();
        if (!sourceGroups.has(source)) sourceGroups.set(source, []);
        sourceGroups.get(source).push(row);
      }
      const sourceOrder = [...sourceGroups.keys()].sort((a, b) =>
        timestampValue(sourceGroups.get(b)?.[0]?.created_at) - timestampValue(sourceGroups.get(a)?.[0]?.created_at)
      );
      const balancedRows = [];
      while (sourceOrder.length) {
        for (let i = sourceOrder.length - 1; i >= 0; i--) {
          const group = sourceGroups.get(sourceOrder[i]);
          if (!group?.length) sourceOrder.splice(i, 1);
        }
        for (const source of sourceOrder) {
          const row = sourceGroups.get(source)?.shift();
          if (row) balancedRows.push(row);
        }
      }
      sourceRows = balancedRows;
    }
    if (category === "graduated") {
      const otherLaunchpadRows = await fetchOtherLaunchpadGraduations().catch(error => {
        console.warn("KEXIUM other-launchpad graduation scan unavailable:", error?.message || error);
        return [];
      });
      const merged = new Map(sourceRows.map(row => [row.mint || row.token_mint, row]));
      for (const row of otherLaunchpadRows) {
        if (!row?.mint) continue;
        const saved = Object.fromEntries(Object.entries(row).filter(([key, value]) =>
          value !== null && value !== undefined && value !== "" &&
          !(key === "name" && value === "Unknown token") &&
          !(key === "symbol" && value === "TOKEN")
        ));
        merged.set(row.mint, { ...(merged.get(row.mint) || {}), ...saved });
      }
      sourceRows = [...merged.values()].sort((a,b) => timestampValue(b.graduated_at || b.graduatedAt || b.created_at) - timestampValue(a.graduated_at || a.graduatedAt || a.created_at));
    }
    const selected = sourceRows.slice(0, limit);
    if (category === "last") {
      // Give the fast, independent providers a short first-response window.
      // Previously the endpoint always returned before enrichment, so new cards
      // repeatedly rendered with blank metrics/images while the cache warmed.
      // Shrine's paced metadata worker remains detached and never blocks this.
      const refresh = refreshLastChanceFastCache(selected);
      await Promise.race([
        refresh,
        new Promise(resolve => setTimeout(resolve, 5500))
      ]);
      const fastMetrics = lastChanceFastCache.metrics;
      const fastImages = lastChanceFastCache.images;
      // Keep every eligible Pump.fun launch visible. Progress is sourced from
      // the saved live curve reading first and refreshed independently; never
      // collapse the feed to only tokens whose optional enrichment succeeded.
      const items = selected.map(row => normalizeItem(row, "last", fastMetrics, fastImages, {}));
      return res.status(200).json({
        success: true,
        category: "last",
        source: "shrine-live-launch-feed",
        data_as_of: new Date().toISOString(),
        items
      });
    }
    const mints = selected.map(row => row.mint || row.token_mint).filter(Boolean);
    // Graduated tokens use persisted Shrine migration records, PumpData prices,
    // GeckoTerminal pool metrics, and batched DexScreener token-pair data.
    // Jupiter is intentionally excluded from this category.
    // Last Chance uses saved Shrine metadata and one batched PumpData price request.
    // Do not make sequential per-token Jupiter calls when opening the active feed.
    const [jupiterResult, pumpResult, geckoResult, dexResult] = await Promise.allSettled([
      Promise.resolve({}),
      fetchPumpDataPrices(mints),
      category === "graduated" ? fetchGeckoGraduatedMetrics(selected) : fetchGeckoLastMetrics(selected),
      category === "graduated" ? fetchDexScreenerGraduatedMetrics(mints) : fetchDexScreenerLastMetrics(mints)
    ]);
    const jupiterMetrics = category === "graduated" ? {} :
      (jupiterResult.status === "fulfilled" ? jupiterResult.value : {});
    const pumpMetrics = pumpResult.status === "fulfilled" ? pumpResult.value : {};
    const geckoMetrics = geckoResult.status === "fulfilled" ? geckoResult.value : {};
    const dexMetrics = dexResult.status === "fulfilled" ? dexResult.value : {};
    // Last Chance cards use already-saved Shrine metadata and PumpData's
    // live curve/price data. Avoid blocked Pump.fun page lookups and rate-limited
    // per-token pair requests in the critical response path.
    const pumpCoinDetails = {};
    const metrics = {};
    for (const mint of mints) {
      metrics[mint] = {};
      for (const source of (category === "last" ? [dexMetrics[mint], geckoMetrics[mint], pumpMetrics[mint], jupiterMetrics[mint], pumpCoinDetails[mint]] : [pumpMetrics[mint], geckoMetrics[mint], dexMetrics[mint], jupiterMetrics[mint], pumpCoinDetails[mint]])) {
        if (!source) continue;
        for (const [key, value] of Object.entries(source)) {
          if (value !== null && value !== undefined && value !== "" && metrics[mint][key] == null) metrics[mint][key] = value;
        }
      }
    }
    const metadataImages = {};
    const tokenDetails = {};
    const enrichRows = selected;
    // Do not call Helius or Jupiter for Graduated metadata. Use the saved
    // launchpad metadata and image URI as the independent fallback.
    for (const row of enrichRows) {
      const mint = row.mint || row.token_mint;
      if (!mint) continue;
      const market = metrics[mint] || {};
      tokenDetails[mint] = {
        name: market.name || pumpCoinDetails[mint]?.name || row.name || null,
        symbol: market.symbol || pumpCoinDetails[mint]?.symbol || row.symbol || null,
        image_url: normalizeImageUrl(market.image_url || pumpCoinDetails[mint]?.image_url || row.image_url || row.image_uri || row.image),
        metadata_uri: row.uri || row.metadata_uri || row.metadataUri || row.token_uri || pumpCoinDetails[mint]?.metadata_uri || null,
        created_at: asTimestamp(row.created || row.created_at || row.launch_time || row.timestamp) || null,
        description: pumpCoinDetails[mint]?.description || null
      };
    }
    if (category === "graduated" || category === "last") {
      // Resolve images directly from the token's saved metadata URI. This is
      // independent of DexScreener/Jupiter and avoids waiting on per-token pages.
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
    }
    const items = selected.map(row => normalizeItem(row, category, metrics, metadataImages, tokenDetails));
    return res.status(200).json({
      success: true,
      category,
      source: category === "graduated" ? "shrine-migrations+pumpdata" : "pumpdata-onchain-lifecycle",
      data_as_of: category === "graduated" ? null : feeds.lastChance[0]?.created || null,
      items
    });
  } catch (error) {
    console.error("KEXIUM lifecycle feed failed:", error?.message || error);
    return res.status(502).json({ success: false, error: "Live Pump.fun lifecycle feed temporarily unavailable" });
  }
}
