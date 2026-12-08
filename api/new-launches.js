import { neon } from "@neondatabase/serverless";

const PUMP_PROGRAM_ID = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const METEORA_DBC_PROGRAM_ID = "dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN";
const RAYDIUM_LAUNCHLAB_PROGRAM_ID = "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj";
const RAYDIUM_LAUNCHLAB_INITIALIZE_DISCRIMINATORS = new Set([
  "4399af27da102620", // initialize_v2
  "25be7ede2c9aab11"  // initialize_with_token_2022
]);
const METEORA_DBC_INITIALIZE_DISCRIMINATORS = new Set([
  "8c55d7b06636684f", // initialize_virtual_pool_with_spl_token
  "a976334e916edc9b", // initialize_virtual_pool_with_token2022
  "b60de9b12a918702"  // initialize_virtual_pool_with_token2022_transfer_hook
]);
const CREATE_EVENT_DISCRIMINATOR = Buffer.from("1b72a94ddeeb6376", "hex");
// Cache individual assets rather than whole batches: the launch list changes
// on every refresh, but most mints repeat. This prevents each poll from
// requesting the same metadata again and reduces pressure on free RPC tiers.
const heliusAssetCache = new Map();
const heliusBatchInFlight = new Map();
let heliusRateLimitedUntil = 0;
let jupiterBatchCache = { at: 0, value: {}, key: "" };
let jupiterBatchInFlight = null;
let jupiterBatchInFlightKey = "";
const sql = () => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not configured");
  return neon(process.env.DATABASE_URL);
};

function base58Encode(bytes) {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let value = BigInt("0x" + Buffer.from(bytes).toString("hex"));
  let encoded = "";
  while (value > 0n) {
    const remainder = Number(value % 58n);
    value /= 58n;
    encoded = alphabet[remainder] + encoded;
  }
  return "1".repeat(zeros) + encoded;
}

function decodeCreateEventData(data, discriminatorOffset = 0) {
  const start = discriminatorOffset;
  if (data.length < start + 12 || !data.subarray(start, start + 8).equals(CREATE_EVENT_DISCRIMINATOR)) return null;
  let offset = start + 8;
  const readString = () => {
    if (offset + 4 > data.length) throw new Error("short string length");
    const length = data.readUInt32LE(offset); offset += 4;
    if (length > 4096 || offset + length > data.length) throw new Error("invalid string length");
    const value = data.subarray(offset, offset + length).toString("utf8"); offset += length;
    return value;
  };
  try {
    const name = readString();
    const symbol = readString();
    const uri = readString();
    if (offset + 32 > data.length) return null;
    const mint = base58Encode(data.subarray(offset, offset + 32)); offset += 32;
    let creator = null, timestamp = null;
    if (offset + 104 <= data.length) {
      offset += 64;
      creator = base58Encode(data.subarray(offset, offset + 32)); offset += 32;
      timestamp = Number(data.readBigInt64LE(offset));
    }
    return { name, symbol, uri, mint, creator, timestamp: Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null };
  } catch { return null; }
}

function decodeCreateEvent(encoded) {
  try { return decodeCreateEventData(Buffer.from(encoded, "base64")); } catch { return null; }
}

function base58Decode(value) {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let number = 0n;
  for (const character of value) {
    const digit = alphabet.indexOf(character);
    if (digit < 0) throw new Error("invalid base58");
    number = number * 58n + BigInt(digit);
  }
  let hex = number.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  const body = number === 0n ? Buffer.alloc(0) : Buffer.from(hex, "hex");
  let zeros = 0;
  while (zeros < value.length && value[zeros] === "1") zeros++;
  return Buffer.concat([Buffer.alloc(zeros), body]);
}

function decodeCpiCreateEvent(encoded) {
  try {
    const data = base58Decode(encoded);
    const eventInstructionTag = Buffer.from("e445a52e51cb9a1d", "hex");
    if (data.length < 16 || !data.subarray(0, 8).equals(eventInstructionTag)) return null;
    return decodeCreateEventData(data, 8);
  } catch { return null; }
}

function normalizeImageUri(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  let image = value.trim();
  if (image.startsWith("ipfs://")) image = "https://ipfs.io/ipfs/" + image.slice(7).replace(/^ipfs\//, "");
  else if (image.startsWith("ar://")) image = "https://arweave.net/" + image.slice(5).replace(/^\//, "");
  if (image.startsWith("//")) image = "https:" + image;
  if (image.startsWith("http://")) image = "https://" + image.slice(7);
  if (image.startsWith("data:image/")) return image;
  try { const parsed = new URL(image); return parsed.protocol === "https:" && !parsed.username && !parsed.password ? parsed.toString() : null; } catch { return null; }
}

async function fetchMetadataImage(uri) {
  if (!uri) return null;
  let url = String(uri).trim();
  if (url.startsWith("ipfs://")) url = "https://ipfs.io/ipfs/" + url.slice(7).replace(/^ipfs\//, "");
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  const host = parsed.hostname.toLowerCase();
  const allowed = host === "ipfs.io" || host === "arweave.net" ||
    host === "gateway.pinata.cloud" || host === "nftstorage.link" ||
    host === "w3s.link" || host === "j7m.io" ||
    host === "meta.uxento.io" || host === "m.rapidlaunch.io" ||
    host === "goshtek-metadata.bigfatmanwithhair.workers.dev" || host === "cdn.tokencdn.xyz" ||
    host === "gg.sc" || host === "api.vortexdeployer.com" ||
    host === "ipfs.filebase.io" || host === "dweb.link" ||
    (host === "storage.googleapis.com" && parsed.pathname.startsWith("/pump-fun-metadata/metadata/")) ||
    host.endsWith(".myfilebase.com");
  if (parsed.protocol !== "https:" || !allowed) return null;

  const candidates = [parsed.toString()];
  const ipfsMatch = parsed.pathname.match(/\/ipfs\/(.+)$/);
  if (ipfsMatch) {
    const path = ipfsMatch[1];
    candidates.push("https://ipfs.io/ipfs/" + path, "https://gateway.pinata.cloud/ipfs/" + path, "https://dweb.link/ipfs/" + path);
  }
  const unique = [...new Set(candidates)];
  const results = await Promise.all(unique.map(async candidate => {
    try {
      const response = await fetch(candidate, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(2500) });
      if (!response.ok) return null;
      const metadata = await response.json();
      const files = Array.isArray(metadata?.properties?.files) ? metadata.properties.files : [];
      const image = metadata?.image || metadata?.image_url || metadata?.image_uri ||
        metadata?.imageUri || metadata?.properties?.image ||
        files.find(file => /image/i.test(file?.type || ""))?.uri || files[0]?.uri ||
        metadata?.extensions?.image || null;
      return normalizeImageUri(image);
    } catch { return null; }
  }));
  return results.find(Boolean) || null;
}

async function fetchMetadataNarrative(uri) {
  if (!uri) return null;
  let url = String(uri).trim();
  if (url.startsWith("ipfs://")) url = "https://ipfs.io/ipfs/" + url.slice(7).replace(/^ipfs\//, "");
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  const host = parsed.hostname.toLowerCase();
  const allowed = host === "ipfs.io" || host === "arweave.net" ||
    host === "gateway.pinata.cloud" || host === "nftstorage.link" ||
    host === "w3s.link" || host === "j7m.io" ||
    host === "meta.uxento.io" || host === "m.rapidlaunch.io" ||
    host === "goshtek-metadata.bigfatmanwithhair.workers.dev" || host === "cdn.tokencdn.xyz" ||
    host === "gg.sc" || host === "api.vortexdeployer.com" ||
    host === "ipfs.filebase.io" || host === "dweb.link" ||
    (host === "storage.googleapis.com" && parsed.pathname.startsWith("/pump-fun-metadata/metadata/")) ||
    host.endsWith(".myfilebase.com");
  if (parsed.protocol !== "https:" || !allowed) return null;
  const candidates = [parsed.toString()];
  const ipfsMatch = parsed.pathname.match(/\/ipfs\/(.+)$/);
  if (ipfsMatch) candidates.push("https://ipfs.io/ipfs/" + ipfsMatch[1], "https://gateway.pinata.cloud/ipfs/" + ipfsMatch[1], "https://dweb.link/ipfs/" + ipfsMatch[1]);
  const results = await Promise.all([...new Set(candidates)].map(async candidate => {
    try {
      const response = await fetch(candidate, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(2500) });
      if (!response.ok) return null;
      const metadata = await response.json();
      const value = metadata?.description ?? metadata?.narrative ?? metadata?.properties?.description ?? metadata?.attributes?.description ?? null;
      if (typeof value !== "string") return null;
      const clean = value.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
      return clean ? clean.slice(0, 4000) : null;
    } catch { return null; }
  }));
  return results.find(Boolean) || null;
}

function rowsFromLaunchPayload(payload) {
  for (const key of ["launches", "events", "items", "rows", "data"]) {
    if (Array.isArray(payload?.[key])) { const values = payload[key]; if (Array.isArray(payload.columns) && values.length && Array.isArray(values[0])) return values.map(row => Object.fromEntries(payload.columns.map((column, index) => [column, row[index]]))); return values; }
  } return [];
}
function normalizeLaunchTimestamp(value) {
  if (value == null || value === "") return null;
  const numeric = typeof value === "number" || /^\d+(\.\d+)?$/.test(String(value)) ? Number(value) : NaN;
  const date = Number.isFinite(numeric) ? new Date(numeric < 1e12 ? numeric * 1000 : numeric) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

// Jupiter's recent feed is a cross-launchpad discovery source. Unlike a
// webhook-only flow, it continues to surface first pools even while webhook
// management is unavailable. Its stats24h contains buy/sell volume and price change.
let jupiterRecentCache = { at: 0, items: [] };
let jupiterRecentInFlight = null;
async function fetchJupiterRecentLaunches() {
  if (Date.now() - jupiterRecentCache.at < 12000) return jupiterRecentCache.items;
  if (jupiterRecentInFlight) return jupiterRecentInFlight;
  jupiterRecentInFlight = (async () => {
    try {
      const headers = { accept: "application/json" };
      if (process.env.JUPITER_API_KEY) headers["x-api-key"] = process.env.JUPITER_API_KEY;
      const response = await fetch("https://api.jup.ag/tokens/v2/recent", {
        headers, cache: "no-store", signal: AbortSignal.timeout(4500)
      });
      if (!response.ok) throw new Error("Jupiter recent feed returned HTTP " + response.status);
      const payload = await response.json();
      const items = (Array.isArray(payload) ? payload : []).map(token => {
        const mint = token?.id;
        if (!mint) return null;
        const stats = token.stats24h || {};
        const buyVolume = stats.buyVolume == null ? NaN : Number(stats.buyVolume);
        const sellVolume = stats.sellVolume == null ? NaN : Number(stats.sellVolume);
        const volume = Number.isFinite(buyVolume) && Number.isFinite(sellVolume)
          ? buyVolume + sellVolume
          : token.volume24h ?? token.volume_24h_usd ?? null;
        const rawLaunchpad = String(token.launchpad || token.launchpadName || "").toLowerCase();
        const isMeteora = rawLaunchpad.includes("meteora") || rawLaunchpad.includes("met-dbc");
        const isRaydium = rawLaunchpad.includes("raydium") || rawLaunchpad.includes("launchlab");
        const isPump = rawLaunchpad.includes("pump");
        const source = isMeteora ? "meteora-dbc" : isRaydium ? "raydium-launchlab" : isPump ? "pumpfun" : "jupiter-recent";
        const launchpad = isMeteora ? "Meteora DBC" : isRaydium ? "Raydium LaunchLab" : isPump ? "Pump.fun" : token.launchpad || "Solana";
        return {
          mint,
          name: token.name || "Unknown token",
          symbol: token.symbol || "TOKEN",
          image_url: normalizeImageUri(token.icon || token.logoURI || null),
          creator: token.dev || token.creator || null,
          created_at: normalizeLaunchTimestamp(token.firstPool?.createdAt || token.createdAt || token.updatedAt),
          market_cap_usd: token.mcap ?? null,
          fdv_usd: token.fdv ?? null,
          liquidity_usd: token.liquidity ?? null,
          price_usd: token.usdPrice ?? null,
          volume_24h_usd: volume !== null && volume !== undefined && volume !== "" && Number.isFinite(Number(volume)) ? Number(volume) : null,
          price_change_24h: stats.priceChange ?? null,
          source,
          launchpad
        };
      }).filter(row => row?.mint && row.created_at)
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
      jupiterRecentCache = { at: Date.now(), items };
      console.info("KEXIUM Jupiter recent launch feed", {
        received: items.length,
        launchpads: [...new Set(items.map(item => item.launchpad))]
      });
      return items;
    } catch (error) {
      console.warn("KEXIUM Jupiter recent launch feed unavailable:", error?.message || error);
      return jupiterRecentCache.items;
    }
  })();
  try { return await jupiterRecentInFlight; }
  finally { jupiterRecentInFlight = null; }
}
async function fetchPumpDataLaunches() {
  const since = Math.floor(Date.now() / 1000) - 600;
  const response = await fetch("https://pumpdata.fun/events/since.json?since=" + since + "&kinds=create", {
    headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(4500)
  });
  if (!response.ok) throw new Error("PumpData create-event feed returned HTTP " + response.status);
  const payload = await response.json();
  return (Array.isArray(payload?.events) ? payload.events : [])
    .filter(row => row && row.kind === "create" && (row.mint || row.token_mint))
    .map(row => ({
      mint: row.mint || row.token_mint,
      name: row.name || row.token_name || "Unknown token",
      symbol: row.symbol || row.ticker || "TOKEN",
      metadata_uri: row.metadata_uri || row.metadataUri || row.token_uri || row.uri || null,
      creator: row.deployer || row.creator || row.creator_address || null,
      signature: row.signature || row.tx_signature || null,
      created_at: normalizeLaunchTimestamp(row.ts || row.created || row.created_at || row.timestamp),
      image_url: normalizeImageUri(row.image_url || row.image_uri || row.image || null),
      metadata_checked_at: null,
      narrative: row.description || row.narrative || null,
      narrative_checked_at: null,
      market_cap_usd: row.market_cap_usd_now ?? row.market_cap_usd ?? row.market_cap ?? row.mc ?? null,
      fdv_usd: row.fdv_usd ?? row.fdv ?? null,
      liquidity_usd: row.liquidity_usd ?? row.liquidity ?? null,
      volume_24h_usd: row.volume_24h_usd ?? row.volume_24h ?? row.volume ?? null,
      price_usd: row.price_usd ?? row.price ?? null,
      source: "pumpdata-create-events",
      launchpad: "Pump.fun"
    }))
    .filter(row => row.created_at)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

async function fetchRaydiumLaunchLabLaunches() {
  try {
    let response = await fetch("https://launch-mint-v1.raydium.io/launch/get/list?sort=new&size=50", {
      headers: { accept: "application/json", "user-agent": "Mozilla/5.0 KEXIUM/1.0" },
      cache: "no-store",
      signal: AbortSignal.timeout(4500)
    });
    // Retain compatibility with the older route while preferring Raydium's
    // currently documented LaunchLab API path.
    if (!response.ok) {
      response = await fetch("https://launch-mint-v1.raydium.io/get/list?sort=new&size=50", {
        headers: { accept: "application/json", "user-agent": "Mozilla/5.0 KEXIUM/1.0" },
        cache: "no-store",
        signal: AbortSignal.timeout(4500)
      });
    }
    if (!response.ok) throw new Error("Raydium LaunchLab returned HTTP " + response.status);
    const payload = await response.json();
    const body = payload?.data ?? payload;
    const candidates = [];
    const visit = (value, depth = 0) => {
      if (!value || depth > 4) return;
      if (Array.isArray(value)) {
        if (value.some(item => item && typeof item === "object" && (item.mint || item.mintAddress || item.tokenMint || item.baseMint || item.address))) {
          candidates.push(...value);
          return;
        }
        for (const item of value) visit(item, depth + 1);
        return;
      }
      if (typeof value === "object") {
        for (const key of ["rows", "list", "items", "mints", "tokens", "data", "result"]) {
          if (value[key] !== undefined) visit(value[key], depth + 1);
        }
      }
    };
    visit(body);
    console.info("KEXIUM Raydium LaunchLab list", { received: candidates.length, envelope: Object.keys(payload || {}) });
    return candidates.map(coin => {
      const mint = coin?.mint || coin?.mintAddress || coin?.tokenMint || coin?.baseMint || coin?.address;
      const createdAt = normalizeLaunchTimestamp(coin?.createdAt || coin?.createAt || coin?.created_at || coin?.createTime || coin?.createTimestamp || coin?.create_timestamp || coin?.launchTime || coin?.startTime || coin?.timestamp || coin?.create_time || coin?.created || coin?.time);
      // Raydium's newest-launch list can omit timestamps. It is already sorted
      // newest-first, so keep valid mint records instead of dropping the feed.
      if (!mint) return null;
      const launchCreatedAt = createdAt || new Date().toISOString();
      return {
        mint,
        name: coin?.name || coin?.tokenName || coin?.baseToken?.name || "Unknown token",
        symbol: coin?.symbol || coin?.ticker || coin?.tokenSymbol || coin?.baseToken?.symbol || "TOKEN",
        metadata_uri: coin?.uri || coin?.metadataUri || coin?.metadata_uri || null,
        image_url: normalizeImageUri(coin?.logoURI || coin?.logoUrl || coin?.imageUrl || coin?.image || coin?.icon || null),
        creator: coin?.creator || coin?.owner || null,
        created_at: launchCreatedAt,
        market_cap_usd: coin?.marketCap || coin?.market_cap_usd || coin?.marketCapUsd || null,
        fdv_usd: coin?.fdv || coin?.fdv_usd || null,
        liquidity_usd: coin?.liquidity || coin?.liquidity_usd || null,
        volume_24h_usd: coin?.volume24h || coin?.volume_24h_usd || null,
        price_usd: coin?.price || coin?.price_usd || null,
        source: "raydium-launchlab",
        launchpad: "Raydium LaunchLab"
      };
    }).filter(Boolean).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  } catch (error) {
    console.warn("KEXIUM Raydium LaunchLab feed unavailable:", error?.message || error);
    return [];
  }
}

function normalizeHeliusAsset(asset) {
  if (!asset) return null;
  const content = asset.content || {};
  const metadata = content.metadata || {};
  const links = content.links || {};
  return {
    name: metadata.name || null,
    symbol: metadata.symbol || asset.token_info?.symbol || null,
    image_url: normalizeImageUri(links.image || content.files?.find(file => file?.mime?.startsWith("image/"))?.uri || metadata.image || null),
    metadata_uri: content.json_uri || asset.metadata?.uri || null,
    narrative: metadata.description || null
  };
}
async function fetchHeliusAssets(mints) {
  const rpcUrl = process.env.HELIUS_RPC_URL;
  const unique = [...new Set(mints.filter(Boolean))];
  if (!unique.length || !rpcUrl) return {};

  const now = Date.now();
  const mapped = {};
  const missing = [];
  for (const mint of unique) {
    const cached = heliusAssetCache.get(mint);
    if (cached && now - cached.at < cached.ttl) {
      if (cached.value) mapped[mint] = cached.value;
    } else {
      missing.push(mint);
    }
  }
  if (!missing.length || now < heliusRateLimitedUntil) return mapped;

  // Cache per mint, not per exact batch. Newly launched tokens can change the
  // batch key on every poll; per-mint caching avoids re-requesting older mints.
  const cacheKey = missing.slice().sort().join(",");
  if (heliusBatchInFlight.has(cacheKey)) {
    return { ...mapped, ...(await heliusBatchInFlight.get(cacheKey)) };
  }
  const request = (async () => {
    const fetched = {};
    try {
      const response = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: "kexium-token-metadata-batch", method: "getAssetBatch", params: { ids: missing } }),
        signal: AbortSignal.timeout(5000)
      });
      if (response.status === 429) {
        const retryAfter = Number(response.headers.get("retry-after"));
        heliusRateLimitedUntil = Date.now() + (Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 60000);
        console.warn("KEXIUM Helius metadata rate-limited; cooling down before the next batch");
      } else if (response.ok) {
        const payload = await response.json();
        const assets = Array.isArray(payload?.result) ? payload.result : Array.isArray(payload?.result?.items) ? payload.result.items : [];
        assets.forEach((asset, index) => {
          const mint = asset?.id || missing[index];
          const normalized = normalizeHeliusAsset(asset);
          if (mint && normalized) {
            fetched[mint] = normalized;
            heliusAssetCache.set(mint, { at: Date.now(), ttl: 5 * 60 * 1000, value: normalized });
          }
        });
        // Briefly cache absent assets too, so a partial provider response does
        // not cause the same missing metadata to be requested on every refresh.
        for (const mint of missing) {
          if (!heliusAssetCache.has(mint)) heliusAssetCache.set(mint, { at: Date.now(), ttl: 45000, value: null });
        }
        console.info("KEXIUM Helius metadata batch", { requested: missing.length, returned: assets.length, withImages: Object.values(fetched).filter(asset => asset.image_url).length });
      } else {
        console.warn("KEXIUM Helius metadata batch HTTP", response.status);
      }
    } catch (error) {
      console.warn("KEXIUM Helius metadata batch failed", error?.message || error);
    }
    return fetched;
  })();
  heliusBatchInFlight.set(cacheKey, request);
  try { return { ...mapped, ...(await request) }; }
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
      image_url: normalizeImageUri(image),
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
  if (!asset.narrative && asset.metadata_uri) asset.narrative = await fetchMetadataNarrative(asset.metadata_uri);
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
    const rows = rowsFromLaunchPayload(payload);
    const result = {};
    for (const row of rows) {
      const mint = row?.mint || row?.token_mint;
      if (mint) result[mint] = {
        market_cap_usd: row.market_cap_usd ?? row.mcap_usd ?? row.market_cap ?? null,
        price_usd: row.price_usd ?? row.price ?? null
      };
    }
    if (Array.isArray(payload?.prices) && Array.isArray(payload?.columns)) {
      payload.prices.forEach((values, index) => {
        const row = Array.isArray(values) ? Object.fromEntries(payload.columns.map((key, i) => [key, values[i]])) : values;
        const mint = row?.mint || mints[index];
        if (mint) result[mint] = {
          market_cap_usd: row.market_cap_usd ?? row.mcap_usd ?? row.market_cap ?? null,
          price_usd: row.price_usd ?? row.price ?? null
        };
      });
    }
    return result;
  } catch { return {}; }
}

const pumpCoinMetricsCache = new Map();
async function fetchPumpFunCoinMetrics(mints) {
  const unique = [...new Set(mints.filter(Boolean))].slice(0, 20);
  const results = {};
  const pending = unique.filter(mint => {
    const cached = pumpCoinMetricsCache.get(mint);
    if (cached && Date.now() - cached.at < (cached.ttl || 30000)) {
      results[mint] = cached.value;
      return false;
    }
    return true;
  });
  for (let offset = 0; offset < pending.length; offset += 5) {
    await Promise.all(pending.slice(offset, offset + 5).map(async mint => {
      let metrics = {};
      try {
        let response = await fetch("https://frontend-api-v3.pump.fun/coins-v2/" + encodeURIComponent(mint), {
          headers: { accept: "application/json", "user-agent": "Mozilla/5.0 KEXIUM/1.0" },
          signal: AbortSignal.timeout(4000)
        });
        // The legacy coin route is a fallback if Pump.fun's v2 detail route
        // temporarily rejects a newly created mint.
        if (!response.ok) {
          response = await fetch("https://frontend-api-v3.pump.fun/coins/" + encodeURIComponent(mint) + "?sync=true", {
            headers: { accept: "application/json", "user-agent": "Mozilla/5.0 KEXIUM/1.0" },
            signal: AbortSignal.timeout(4000)
          });
        }
        if (response.ok) {
          const coin = await response.json();
          const number = value => {
            if (value === null || value === undefined || value === "") return null;
            const parsed = Number(value);
            return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
          };
          const marketCap = number(coin.usd_market_cap ?? coin.market_cap_usd);
          const supplyRaw = number(coin.total_supply);
          const decimals = number(coin.decimals) ?? 6;
          const supplyTokens = supplyRaw === null ? null : supplyRaw / (10 ** decimals);
          const impliedPrice = marketCap !== null && supplyTokens > 0 ? marketCap / supplyTokens : null;
          metrics = {
            name: coin.name || null,
            symbol: coin.symbol || null,
            image_url: normalizeImageUri(coin.image_uri || coin.image || coin.logoURI || null),
            metadata_uri: coin.metadata_uri || coin.uri || null,
            narrative: coin.description || null,
            creator: coin.creator || null,
            price_usd: number(coin.price_usd) ?? impliedPrice,
            market_cap_usd: marketCap,
            fdv_usd: number(coin.fdv_usd) ?? (supplyTokens > 0 ? marketCap : null),
            liquidity_usd: number(coin.canonical_pool_liquidity_usd ?? coin.liquidity_usd),
            volume_24h_usd: number(coin.volume_24h_usd ?? coin.volume_24h)
          };
          Object.keys(metrics).forEach(key => { if (metrics[key] === null || metrics[key] === undefined || metrics[key] === "") delete metrics[key]; });
        }
      } catch {}
      pumpCoinMetricsCache.set(mint, { at: Date.now(), value: metrics, ttl: Object.keys(metrics).length ? 30000 : 8000 });
      results[mint] = metrics;
    }));
  }
  return results;
}

const geckoTokenMetricsCache = new Map();

async function fetchJupiterTokenData(mints) {
  const unique = [...new Set(mints.filter(Boolean))].slice(0, 100);
  if (!unique.length) return {};
  const batchKey = unique.slice().sort().join(",");
  if (Date.now() - jupiterBatchCache.at < 30000 && Object.keys(jupiterBatchCache.value || {}).length) return jupiterBatchCache.value;
  if (jupiterBatchInFlight && jupiterBatchInFlightKey === batchKey) return jupiterBatchInFlight;
  jupiterBatchInFlightKey = batchKey;
  jupiterBatchInFlight = (async () => {
    try {
      const headers = { accept: "application/json" };
      if (process.env.JUPITER_API_KEY) headers["x-api-key"] = process.env.JUPITER_API_KEY;
      const response = await fetch("https://api.jup.ag/tokens/v2/search?query=" + unique.map(encodeURIComponent).join(","), {
        headers, signal: AbortSignal.timeout(5000)
      });
      if (!response.ok) {
        console.warn("KEXIUM Jupiter token metadata unavailable:", response.status);
        return jupiterBatchCache.value || {};
      }
      const payload = await response.json();
      const mapped = {};
      const number = value => {
        if (value === null || value === undefined || value === "") return null;
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
      };
      for (const token of Array.isArray(payload) ? payload : []) {
        if (!token?.id) continue;
        const stats24h = token.stats24h || token.stats?.["24h"] || token.stats?.h24 || {};
        const buyVolume = number(stats24h.buyVolume ?? stats24h.buy_volume);
        const sellVolume = number(stats24h.sellVolume ?? stats24h.sell_volume);
        const combinedVolume = buyVolume !== null && sellVolume !== null ? buyVolume + sellVolume : null;
        mapped[token.id] = {
          name: token.name || null,
          symbol: token.symbol || null,
          image_url: normalizeImageUri(token.icon || token.logoURI || null),
          price_usd: number(token.usdPrice),
          market_cap_usd: number(token.mcap),
          fdv_usd: number(token.fdv),
          liquidity_usd: number(token.liquidity),
          volume_24h_usd: combinedVolume ?? number(stats24h.volume ?? stats24h.volumeUsd ?? stats24h.volume_usd ?? stats24h.totalVolume ?? stats24h.total_volume ?? token.volume24h ?? token.volume_24h ?? token.volume24hUsd),
          price_change_24h: number(stats24h.priceChange ?? stats24h.price_change)
        };
      }
      jupiterBatchCache = { at: Date.now(), value: mapped, key: batchKey };
      return mapped;
    } catch (error) {
      console.warn("KEXIUM Jupiter token metadata request failed:", error?.message || error);
      return jupiterBatchCache.value || {};
    }
  })();
  try { return await jupiterBatchInFlight; }
  finally { jupiterBatchInFlight = null; jupiterBatchInFlightKey = ""; }
}

async function fetchGeckoTerminalMetrics(mints) {
  const unique = [...new Set(mints.filter(Boolean))].slice(0, 20);
  const results = {};
  const pending = [];
  const now = Date.now();
  for (const mint of unique) {
    const cached = geckoTokenMetricsCache.get(mint);
    if (cached && now - cached.at < (cached.ttl || 30000)) results[mint] = cached.value;
    else pending.push(mint);
  }
  // Query the existing GeckoTerminal market-data source concurrently. This
  // replaces the slower DexScreener lookup and keeps the Trending feed intact.
  await Promise.all(pending.map(async mint => {
    let metrics = {};
    try {
      const response = await fetch("https://api.geckoterminal.com/api/v2/networks/solana/tokens/" +
        encodeURIComponent(mint) + "/pools?page=1", {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(3500)
      });
      if (response.ok) {
        const payload = await response.json();
        const pools = (Array.isArray(payload?.data) ? payload.data : [])
          .map(item => item?.attributes || {});
        const pool = pools.filter(item => item.reserve_in_usd != null)
          .sort((a, b) => Number(b.reserve_in_usd || 0) - Number(a.reserve_in_usd || 0))[0];
        const volumes = pools.map(item => Number(item.volume_usd?.h24 ?? item.volume_usd?.["24h"] ?? item.volume_usd?.["24_hour"]))
          .filter(value => Number.isFinite(value) && value >= 0);
        const totalVolume = volumes.length ? volumes.reduce((sum, value) => sum + value, 0) : null;
        if (pool) metrics = {
          price_usd: pool.base_token_price_usd ?? null,
          market_cap_usd: pool.market_cap_usd ?? null,
          fdv_usd: pool.fdv_usd ?? null,
          liquidity_usd: pool.reserve_in_usd ?? null,
          volume_24h_usd: totalVolume,
          price_change_24h: pool.price_change_percentage?.h24 ?? null
        };
      }
    } catch (error) {
      console.warn("KEXIUM GeckoTerminal launch metrics unavailable:", mint, error?.message || error);
    }
    geckoTokenMetricsCache.set(mint, { at: Date.now(), value: metrics, ttl: Object.keys(metrics).length ? 30000 : 8000 });
    results[mint] = metrics;
  }));
  return results;
}

function extractTransactions(body) {
  if (Array.isArray(body)) return body;
  if (Array.isArray(body?.transactions)) return body.transactions;
  return body ? [body] : [];
}

function rawAccountKey(value) {
  if (typeof value === "string") return value;
  return value?.pubkey || value?.toString?.() || null;
}
function instructionAccountKey(account, accountKeys) {
  if (typeof account === "number" && Number.isInteger(account)) return rawAccountKey(accountKeys[account]);
  return rawAccountKey(account);
}
function resolvedTransactionAccountKeys(transaction, tx, message) {
  const meta = transaction?.meta || transaction?.transaction?.meta || tx?.meta || {};
  const staticKeys = message?.accountKeys || tx?.accountKeys || [];
  const loaded = meta?.loadedAddresses || {};
  return [
    ...staticKeys,
    ...(Array.isArray(loaded.writable) ? loaded.writable : []),
    ...(Array.isArray(loaded.readonly) ? loaded.readonly : [])
  ];
}
function findRaydiumLaunchLabLaunches(transaction) {
  const tx = transaction?.transaction?.transaction || transaction?.transaction || transaction;
  const message = tx?.message || {};
  const accountKeys = resolvedTransactionAccountKeys(transaction, tx, message);
  const groups = [
    { instructions: message.instructions || tx?.instructions || [] },
    ...(transaction?.meta?.innerInstructions || transaction?.transaction?.meta?.innerInstructions || [])
  ];
  const found = new Map();
  for (const group of groups) {
    for (const ix of group?.instructions || []) {
      const programId = ix?.programId || instructionAccountKey(ix?.programIdIndex, accountKeys);
      if (programId !== RAYDIUM_LAUNCHLAB_PROGRAM_ID || typeof ix?.data !== "string") continue;
      let data;
      try { data = base58Decode(ix.data); } catch { continue; }
      if (data.length < 8) continue;
      const discriminator = data.subarray(0, 8).toString("hex");
      // The legacy initialize instruction is intentionally excluded: Raydium
      // documents it as disabled. Only current launch instructions are indexed.
      if (!RAYDIUM_LAUNCHLAB_INITIALIZE_DISCRIMINATORS.has(discriminator)) continue;
      const accounts = Array.isArray(ix.accounts) ? ix.accounts : [];
      const mint = instructionAccountKey(accounts[6], accountKeys);
      const creator = instructionAccountKey(accounts[1], accountKeys);
      if (!mint || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) continue;
      found.set(mint, { mint, creator, source: "raydium-launchlab" });
    }
  }
  return [...found.values()];
}

function findMeteoraDbcLaunches(transaction) {
  const tx = transaction?.transaction?.transaction || transaction?.transaction || transaction;
  const message = tx?.message || {};
  const accountKeys = resolvedTransactionAccountKeys(transaction, tx, message);
  const groups = [
    { instructions: message.instructions || tx?.instructions || [] },
    ...(transaction?.meta?.innerInstructions || transaction?.transaction?.meta?.innerInstructions || [])
  ];
  const found = new Map();
  for (const group of groups) {
    for (const ix of group?.instructions || []) {
      const programId = ix?.programId || instructionAccountKey(ix?.programIdIndex, accountKeys);
      if (programId !== METEORA_DBC_PROGRAM_ID || typeof ix?.data !== "string") continue;
      let data;
      try { data = base58Decode(ix.data); } catch { continue; }
      if (data.length < 8) continue;
      const discriminator = data.subarray(0, 8).toString("hex");
      if (!METEORA_DBC_INITIALIZE_DISCRIMINATORS.has(discriminator)) continue;
      const accounts = Array.isArray(ix.accounts) ? ix.accounts : [];
      const mint = instructionAccountKey(accounts[3], accountKeys);
      const creator = instructionAccountKey(accounts[2], accountKeys);
      if (!mint || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) continue;
      found.set(mint, { mint, creator });
    }
  }
  return [...found.values()];
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    res.setHeader("Cache-Control", "public, max-age=1, s-maxage=2, stale-while-revalidate=4");
    try {
      const limit = Math.min(100, Math.max(1, Number.parseInt(req.query?.limit || "50", 10) || 50));
      const requestedMint = String(req.query?.mint || "").trim();
      if (requestedMint && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(requestedMint)) {
        return res.status(400).json({ success: false, error: "Invalid Solana mint" });
      }
      const db = sql();
      let rows = requestedMint
        ? await db`SELECT mint, name, symbol, metadata_uri, creator, signature, created_at, discovered_at, image_url, metadata_checked_at, narrative, narrative_checked_at, market_cap_usd, fdv_usd, liquidity_usd, volume_24h_usd, price_usd, dex_id, pair_address, source, updated_at FROM pump_launches WHERE mint = ${requestedMint} LIMIT 1`
        : await db`SELECT mint, name, symbol, metadata_uri, creator, signature, created_at, discovered_at, image_url, metadata_checked_at, narrative, narrative_checked_at, market_cap_usd, fdv_usd, liquidity_usd, volume_24h_usd, price_usd, dex_id, pair_address, source FROM pump_launches ORDER BY created_at DESC NULLS LAST, discovered_at DESC LIMIT ${Math.max(limit * 5, 300)}`;
      if (!requestedMint) {
        // Keep launchpad sources independent: one provider failing must never
        // prevent another provider (or the database cache) from rendering.
        const [pumpResult, raydiumResult, jupiterRecentResult] = await Promise.allSettled([
          fetchPumpDataLaunches(),
          fetchRaydiumLaunchLabLaunches(),
          fetchJupiterRecentLaunches()
        ]);
        const merged = new Map();
        if (pumpResult.status === "fulfilled") {
          for (const row of pumpResult.value) merged.set(row.mint, row);
        } else {
          console.warn("KEXIUM PumpData launch backup unavailable:", pumpResult.reason?.message || pumpResult.reason);
        }
        // Database rows are authoritative for already-known Pump.fun records.
        for (const row of rows) {
          const combined = { ...(merged.get(row.mint) || {}) };
          for (const [key, value] of Object.entries(row)) {
            if (value !== null && value !== undefined && value !== "") combined[key] = value;
          }
          merged.set(row.mint, combined);
        }
        if (raydiumResult.status === "fulfilled") {
          for (const row of raydiumResult.value) {
            const existing = merged.get(row.mint);
            if (!existing) merged.set(row.mint, row);
            else {
              // Preserve known values while filling gaps from the launchpad API.
              for (const [key, value] of Object.entries(row)) {
                if ((existing[key] === null || existing[key] === undefined || existing[key] === "") &&
                    value !== null && value !== undefined && value !== "") existing[key] = value;
              }
              existing.launchpad = existing.launchpad || row.launchpad;
              existing.source = existing.source || row.source;
            }
          }
        } else {
          console.warn("KEXIUM Raydium LaunchLab feed unavailable:", raydiumResult.reason?.message || raydiumResult.reason);
        }
        if (jupiterRecentResult.status === "fulfilled") {
          for (const row of jupiterRecentResult.value) {
            const existing = merged.get(row.mint);
            if (!existing) merged.set(row.mint, row);
            else {
              for (const [key, value] of Object.entries(row)) {
                if ((existing[key] === null || existing[key] === undefined || existing[key] === "") &&
                    value !== null && value !== undefined && value !== "") existing[key] = value;
              }
              existing.launchpad = existing.launchpad || row.launchpad;
              existing.source = existing.source || row.source;
            }
          }
        } else {
          console.warn("KEXIUM Jupiter recent feed unavailable:", jupiterRecentResult.reason?.message || jupiterRecentResult.reason);
        }
        // A single high-volume launchpad must not crowd every other source
        // out of the visible first page. Keep each source internally newest-first,
        // then interleave sources so Bonk, Meteora and StonkFun remain discoverable.
        const bySource = new Map();
        for (const row of merged.values()) {
          if (!row?.mint || !row?.created_at) continue;
          const key = String(row.launchpad || row.source || "other").toLowerCase();
          if (!bySource.has(key)) bySource.set(key, []);
          bySource.get(key).push(row);
        }
        for (const group of bySource.values()) {
          group.sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0));
        }
        rows = [];
        const groups = [...bySource.values()];
        while (rows.length < limit && groups.some(group => group.length)) {
          for (const group of groups) {
            if (rows.length >= limit) break;
            if (group.length) rows.push(group.shift());
          }
        }
      }
      const isPumpLaunch = row => !row.source || row.source === "pumpfun" || row.source === "pumpdata-create-events";
      // Do not use updated_at to decide whether a brand-new launch needs its
      // first enrichment: webhook inserts set updated_at immediately, which
      // previously caused fresh tokens to skip metadata and market lookups.
      const pumpCandidates = rows.slice(0, 40).filter(row => isPumpLaunch(row) &&
        (!row.name || row.name === row.symbol || !row.image_url || !row.metadata_uri ||
        row.market_cap_usd == null || row.price_usd == null || row.liquidity_usd == null || row.volume_24h_usd == null));
      const launchpadCandidates = rows.slice(0, 40).filter(row => !isPumpLaunch(row) &&
        (!row.name || row.name === row.symbol || !row.image_url || !row.metadata_uri));
      const marketCandidates = rows.slice(0, 40).filter(row =>
        row.price_usd == null || row.market_cap_usd == null || row.fdv_usd == null ||
        row.liquidity_usd == null || row.volume_24h_usd == null);
      // Run independent launchpad enrichers together instead of serially.
      const [pumpPrices, pumpCoinMetrics, geckoMetrics, jupiterTokens, heliusAssets] = await Promise.all([
        fetchPumpDataPrices(rows.slice(0, 50).map(row => row.mint).filter(Boolean)),
        fetchPumpFunCoinMetrics(pumpCandidates.map(row => row.mint)),
        fetchGeckoTerminalMetrics(marketCandidates.map(row => row.mint)),
        fetchJupiterTokenData(rows.slice(0, 100).map(row => row.mint)),
        fetchHeliusAssets(launchpadCandidates.slice(0, 20).map(row => row.mint))
      ]);
      // Persist the last enrichment attempt only for rows actually queried;
      // otherwise frequent UI polling would keep resetting the retry timer.
      const enrichmentAttemptedMints = new Set([...pumpCandidates, ...launchpadCandidates, ...marketCandidates].map(row => row.mint));
      await Promise.all(launchpadCandidates.map(async row => {
        const coin = heliusAssets[row.mint];
        if (!coin) return;
        if (!row.name || row.name === row.symbol || /^unknown token$/i.test(row.name)) row.name = coin.name || row.name;
        if (!row.symbol || row.symbol === "TOKEN") row.symbol = coin.symbol || row.symbol;
        if (!row.image_url) row.image_url = coin.image_url;
        if (!row.metadata_uri) row.metadata_uri = coin.metadata_uri;
        if (!row.narrative) row.narrative = coin.narrative;
      }));
      // A metadata URI does not guarantee its JSON image is reachable. Always
      // inspect the Pump.fun token page for rows still missing an avatar.
      const pageCandidates = rows.filter(row => !row.image_url && (row.metadata_uri || isPumpLaunch(row))).slice(0, 30);
      await Promise.all(pageCandidates.map(async row => {
        // Pump.fun has a public coin-page fallback; other launchpads use their
        // on-chain metadata URI and the shared metadata resolver.
        if (isPumpLaunch(row)) {
          const coin = await fetchPumpFunPageCoin(row.mint);
          if (coin) {
            row.image_url = row.image_url || coin.image_url;
            row.metadata_uri = row.metadata_uri || coin.metadata_uri;
          }
        }
        if (!row.image_url && row.metadata_uri) row.image_url = await fetchMetadataImage(row.metadata_uri);
      }));
      for (const row of rows) {
        const price = pumpPrices[row.mint];
        const market = geckoMetrics[row.mint];
        if (price) {
          if (row.market_cap_usd == null) row.market_cap_usd = price.market_cap_usd;
          if (row.price_usd == null) row.price_usd = price.price_usd;
        }
        if (market) {
          if (row.price_usd == null) row.price_usd = market.price_usd;
          if (row.market_cap_usd == null) row.market_cap_usd = market.market_cap_usd;
          if (row.fdv_usd == null) row.fdv_usd = market.fdv_usd;
          if (row.liquidity_usd == null) row.liquidity_usd = market.liquidity_usd;
          if (row.volume_24h_usd == null) row.volume_24h_usd = market.volume_24h_usd;
          if (row.price_change_24h == null) row.price_change_24h = market.price_change_24h;
        }
        const jupiterToken = jupiterTokens[row.mint];
        if (jupiterToken) {
          if (!row.name || row.name === row.symbol || /^unknown token$/i.test(row.name)) row.name = jupiterToken.name || row.name;
          if (!row.symbol || row.symbol === "TOKEN") row.symbol = jupiterToken.symbol || row.symbol;
          if (!row.image_url) row.image_url = jupiterToken.image_url;
          if (row.price_usd == null) row.price_usd = jupiterToken.price_usd;
          if (row.market_cap_usd == null) row.market_cap_usd = jupiterToken.market_cap_usd;
          if (row.fdv_usd == null) row.fdv_usd = jupiterToken.fdv_usd;
          if (row.liquidity_usd == null) row.liquidity_usd = jupiterToken.liquidity_usd;
          if (row.volume_24h_usd == null) row.volume_24h_usd = jupiterToken.volume_24h_usd;
        }
        const pumpCoin = pumpCoinMetrics[row.mint];
        if (pumpCoin) {
          if (!row.name || row.name === row.symbol || /^unknown token$/i.test(row.name)) row.name = pumpCoin.name || row.name;
          if (!row.symbol || row.symbol === "TOKEN") row.symbol = pumpCoin.symbol || row.symbol;
          if (!row.image_url) row.image_url = pumpCoin.image_url;
          if (!row.metadata_uri) row.metadata_uri = pumpCoin.metadata_uri;
          if (!row.narrative) row.narrative = pumpCoin.narrative;
          if (!row.creator) row.creator = pumpCoin.creator;
          if (row.price_usd == null) row.price_usd = pumpCoin.price_usd;
          if (row.market_cap_usd == null) row.market_cap_usd = pumpCoin.market_cap_usd;
          if (row.fdv_usd == null) row.fdv_usd = pumpCoin.fdv_usd;
          if (row.liquidity_usd == null) row.liquidity_usd = pumpCoin.liquidity_usd;
          if (row.volume_24h_usd == null) row.volume_24h_usd = pumpCoin.volume_24h_usd;
        }
      }
      const imageRetryCandidates = rows.filter(row => {
        const checkedAt = row.metadata_checked_at ? new Date(row.metadata_checked_at).getTime() : 0;
        return !row.image_url && row.metadata_uri && Date.now() - checkedAt > 5 * 60 * 1000;
      }).sort((a, b) => {
        const aChecked = a.metadata_checked_at ? new Date(a.metadata_checked_at).getTime() : 0;
        const bChecked = b.metadata_checked_at ? new Date(b.metadata_checked_at).getTime() : 0;
        return aChecked - bChecked;
      }).slice(0, requestedMint ? 1 : 12);
      const imageRetryWork = Promise.all(imageRetryCandidates.map(async row => {
        const imageUrl = row.image_url || await fetchMetadataImage(row.metadata_uri) || await fetchPumpFunImage(row.mint);
        await db`UPDATE pump_launches SET image_url = ${imageUrl}, metadata_checked_at = NOW() WHERE mint = ${row.mint}`;
        row.image_url = imageUrl;
        row.metadata_checked_at = new Date().toISOString();
      }));
      const narrativeRetryCandidates = rows.filter(row => {
        const checkedAt = row.narrative_checked_at ? new Date(row.narrative_checked_at).getTime() : 0;
        return !row.narrative && row.metadata_uri && Date.now() - checkedAt > 5 * 60 * 1000;
      }).sort((a, b) => {
        const aChecked = a.narrative_checked_at ? new Date(a.narrative_checked_at).getTime() : 0;
        const bChecked = b.narrative_checked_at ? new Date(b.narrative_checked_at).getTime() : 0;
        return aChecked - bChecked;
      }).slice(0, requestedMint ? 1 : 3);
      const narrativeRetryWork = Promise.all(narrativeRetryCandidates.map(async row => {
        const narrative = await fetchMetadataNarrative(row.metadata_uri);
        await db`UPDATE pump_launches SET narrative = ${narrative}, narrative_checked_at = NOW() WHERE mint = ${row.mint}`;
        row.narrative = narrative;
        row.narrative_checked_at = new Date().toISOString();
      }));
      await Promise.all([imageRetryWork, narrativeRetryWork]);
      await Promise.all(rows.slice(0, 30).map(async row => {
        const hasValues = row.name || row.symbol || row.metadata_uri || row.image_url ||
          row.market_cap_usd != null || row.fdv_usd != null || row.liquidity_usd != null ||
          row.volume_24h_usd != null || row.price_usd != null || row.narrative;
        if (!hasValues) return;
        await db`UPDATE pump_launches SET
          name = COALESCE(NULLIF(${row.name || null}, ''), name),
          symbol = COALESCE(NULLIF(${row.symbol || null}, ''), symbol),
          metadata_uri = COALESCE(NULLIF(${row.metadata_uri || null}, ''), metadata_uri),
          image_url = COALESCE(NULLIF(${row.image_url || null}, ''), image_url),
          narrative = COALESCE(NULLIF(${row.narrative || null}, ''), narrative),
          market_cap_usd = COALESCE(${row.market_cap_usd ?? null}, market_cap_usd),
          fdv_usd = COALESCE(${row.fdv_usd ?? null}, fdv_usd),
          liquidity_usd = COALESCE(${row.liquidity_usd ?? null}, liquidity_usd),
          volume_24h_usd = COALESCE(${row.volume_24h_usd ?? null}, volume_24h_usd),
          price_usd = COALESCE(${row.price_usd ?? null}, price_usd),
          updated_at = CASE WHEN ${enrichmentAttemptedMints.has(row.mint)} THEN NOW() ELSE updated_at END
          WHERE mint = ${row.mint}`;
      }));
      const items = rows.map(row => ({
        ...row,
        launchpad: row.launchpad || (() => { const source = String(row.source || '').toLowerCase(); if (source.includes('meteora')) return 'Meteora DBC'; if (source.includes('stonk')) return 'StonkFun · Raydium LaunchLab'; if (source.includes('raydium')) return 'Raydium LaunchLab'; if (source.includes('bonk')) return 'Bonk'; if (source.includes('pump')) return 'Pump.fun'; if (source.includes('orca')) return 'Orca'; return 'Solana launchpad'; })(),
        image_url: row.image_url || null,
        market_cap_usd: row.market_cap_usd ?? null,
        fdv_usd: row.fdv_usd ?? null,
        liquidity_usd: row.liquidity_usd ?? null,
        volume_24h_usd: row.volume_24h_usd ?? null,
        price_usd: row.price_usd ?? null
      }));
      return res.status(200).json({ success: true, source: "pumpfun", items });
    } catch (error) {
      console.error("KEXIUM new launches read failed:", error);
      return res.status(500).json({ success: false, error: "Launch feed temporarily unavailable" });
    }
  }

  if (req.method === "POST") {
    const expected = process.env.HELIUS_WEBHOOK_SECRET || "";
    const supplied = String(req.headers.authorization || req.headers["x-helius-auth"] || "").replace(/^Bearer\s+/i, "");
    if (!expected || supplied !== expected) return res.status(401).json({ success: false });
    try {
      const db = sql();
      const transactions = extractTransactions(req.body);
      let processed = 0;
      for (const transaction of transactions) {
        const logs = transaction?.meta?.logMessages || transaction?.transaction?.meta?.logMessages || transaction?.logMessages || [];
        const signature = transaction?.signature || transaction?.transaction?.signatures?.[0] || transaction?.transaction?.transaction?.signatures?.[0] || null;
        const blockTime = transaction?.blockTime || transaction?.timestamp || null;
        const foundLaunches = new Map();
        const blockTimestamp = blockTime ? Number(blockTime) : null;
        for (const launch of findMeteoraDbcLaunches(transaction)) {
          foundLaunches.set(launch.mint, {
            ...launch,
            name: "Unknown token",
            symbol: "TOKEN",
            uri: null,
            timestamp: Number.isFinite(blockTimestamp) && blockTimestamp > 0 ? blockTimestamp : null,
            source: "meteora-dbc",
            launchpad: "Meteora DBC"
          });
        }
        for (const launch of findRaydiumLaunchLabLaunches(transaction)) {
          foundLaunches.set(launch.mint, {
            ...launch,
            name: "Unknown token",
            symbol: "TOKEN",
            uri: null,
            timestamp: Number.isFinite(blockTimestamp) && blockTimestamp > 0 ? blockTimestamp : null
          });
        }
        for (const line of logs) {
          const match = String(line).trim().match(/^Program data:\s*([A-Za-z0-9+/=]+)$/);
          if (!match) continue;
          const launch = decodeCreateEvent(match[1]);
          if (launch?.mint) foundLaunches.set(launch.mint, launch);
        }
        const innerGroups = transaction?.meta?.innerInstructions || transaction?.transaction?.meta?.innerInstructions || [];
        for (const group of innerGroups) {
          for (const instruction of group?.instructions || []) {
            if (typeof instruction?.data !== "string") continue;
            const launch = decodeCpiCreateEvent(instruction.data);
            if (launch?.mint) foundLaunches.set(launch.mint, launch);
          }
        }
        for (const launch of foundLaunches.values()) {
          const timestamp = launch.timestamp || (blockTime ? Number(blockTime) : null);
          const createdAt = timestamp ? new Date(timestamp * 1000) : new Date();
          const launchSource = launch.source === "meteora-dbc" ? "meteora-dbc" : launch.source === "raydium-launchlab" ? "raydium-launchlab" : "pumpfun";
          await db`INSERT INTO pump_launches (mint, name, symbol, metadata_uri, creator, signature, created_at, image_url, metadata_checked_at, source, updated_at)
            VALUES (${launch.mint}, ${launch.name}, ${launch.symbol}, ${launch.uri}, ${launch.creator}, ${signature}, ${createdAt.toISOString()}, NULL, NULL, ${launchSource}, NOW())
            ON CONFLICT (mint) DO UPDATE SET
              name = CASE WHEN pump_launches.name IS NULL OR pump_launches.name = '' OR pump_launches.name = 'Unknown token' THEN EXCLUDED.name ELSE pump_launches.name END,
              symbol = CASE WHEN pump_launches.symbol IS NULL OR pump_launches.symbol = '' OR pump_launches.symbol = 'TOKEN' THEN EXCLUDED.symbol ELSE pump_launches.symbol END,
              metadata_uri = COALESCE(NULLIF(EXCLUDED.metadata_uri, ''), pump_launches.metadata_uri),
              creator = COALESCE(EXCLUDED.creator, pump_launches.creator),
              signature = COALESCE(EXCLUDED.signature, pump_launches.signature),
              source = CASE WHEN EXCLUDED.source = 'meteora-dbc' THEN EXCLUDED.source ELSE pump_launches.source END,
              image_url = COALESCE(EXCLUDED.image_url, pump_launches.image_url),
              metadata_checked_at = COALESCE(EXCLUDED.metadata_checked_at, pump_launches.metadata_checked_at),
              updated_at = NOW()`;
          processed++;
        }
      }
      console.info("KEXIUM Helius webhook processed", { received: transactions.length, launchesProcessed: processed });
      return res.status(200).json({ success: true, received: transactions.length, launchesProcessed: processed, programs: [PUMP_PROGRAM_ID, METEORA_DBC_PROGRAM_ID, RAYDIUM_LAUNCHLAB_PROGRAM_ID] });
    } catch (error) {
      console.error("KEXIUM Helius webhook processing failed:", error);
      return res.status(500).json({ success: false, error: "Webhook processing failed" });
    }
  }

  res.setHeader("Allow", "GET, POST");
  return res.status(405).json({ success: false, error: "Method not allowed" });
}
