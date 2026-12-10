const BASE = "https://pumpdata.fun";
const timeout = 15000;

async function attempt(label, url) {
  try {
    const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeout) });
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { throw new Error("HTTP " + response.status + " non-JSON: " + text.slice(0, 250)); }
    if (!response.ok) throw new Error("HTTP " + response.status + ": " + JSON.stringify(body).slice(0, 500));
    console.log("PASS", label, "HTTP", response.status, JSON.stringify(body).slice(0, 1800));
    return { ok: true, body };
  } catch (error) {
    console.log("UNAVAILABLE", label, error.message);
    return { ok: false, error: error.message };
  }
}

const since = Math.floor(Date.now() / 1000) - 600;
const report = {};
const events = await attempt("PumpData live events feed", BASE + "/events/since.json?since=" + since);
if (!events.ok) throw new Error("PumpData live events feed failed.");
const eventRows = Array.isArray(events.body?.events) ? events.body.events : [];
const create = eventRows.find(row => row?.kind === "create" && row?.mint);
if (!create) throw new Error("Live events feed did not return a fresh create event.");
report.fresh_mint = create.mint;
report.fresh_name = create.name;
report.fresh_symbol = create.symbol;
report.events_count = eventRows.length;
report.create_events_count = eventRows.filter(row => row.kind === "create").length;
report.graduation_events_count = eventRows.filter(row => row.kind === "graduation").length;
report.migration_events_count = eventRows.filter(row => row.kind === "migration").length;

const launch = await attempt("PumpData free details for fresh launch", BASE + "/free/launch/" + encodeURIComponent(create.mint));
if (launch.ok) {
  report.launch_curve_progress = launch.body?.curve_progress ?? null;
  report.launch_migrated_at = launch.body?.migrated_at ?? null;
  report.launch_market_cap_usd_now = launch.body?.market_cap_usd_now ?? null;
  report.launch_note = launch.body?.note ?? null;
} else report.launch_error = launch.error;

const price = await attempt("PumpData public price for fresh launch", BASE + "/price.json?mints=" + encodeURIComponent(create.mint));
if (price.ok) {
  const item = price.body?.prices?.[0] || null;
  report.price_item = item;
} else report.price_error = price.error;

const now = await attempt("PumpData per-token now endpoint", BASE + "/now/" + encodeURIComponent(create.mint) + ".json");
if (now.ok) {
  report.now_keys = Object.keys(now.body || {});
  report.now_volume_fields = Object.fromEntries(Object.entries(now.body || {}).filter(([key]) => /volume|liquidity|reserve|flow|trade/i.test(key)));
}
const candles = await attempt("PumpData 24h candles for fresh launch", BASE + "/candles/" + encodeURIComponent(create.mint) + ".json?res=1h&limit=24");
if (candles.ok) {
  const bars = Array.isArray(candles.body?.candles) ? candles.body.candles :
    Array.isArray(candles.body?.data) ? candles.body.data : [];
  report.candle_count = bars.length;
  report.candle_sample = bars[0] || null;
  report.candle_keys = Object.keys(candles.body || {});
}
const candles5m = await attempt("PumpData 24h 5m candles for fresh launch", BASE + "/candles/" + encodeURIComponent(create.mint) + ".json?res=5m&limit=288");
if (candles5m.ok) {
  const bars = Array.isArray(candles5m.body?.candles) ? candles5m.body.candles : [];
  report.candle_5m_count = bars.length;
  report.candle_5m_volume_sample = bars[0]?.[6] ?? null;
}
const candles1m = await attempt("PumpData 1m candles for fresh launch", BASE + "/candles/" + encodeURIComponent(create.mint) + ".json?res=1m&limit=60");
if (candles1m.ok) {
  const bars = Array.isArray(candles1m.body?.candles) ? candles1m.body.candles : [];
  report.candle_1m_count = bars.length;
  report.candle_1m_volume_sample = bars[0]?.[6] ?? null;
}
const shrine = await attempt("Shrine public metadata for fresh launch", "https://sol.shrine.trade/metadata?mint=" + encodeURIComponent(create.mint));
if (shrine.ok) {
  report.shrine_metadata_keys = Object.keys(shrine.body || {});
  report.shrine_image = shrine.body?.image || null;
  report.shrine_uri = shrine.body?.uri || null;
  report.shrine_real_sol_reserves = shrine.body?.pumpfun?.real_sol_reserves ?? shrine.body?.real_sol_reserves ?? null;
  if (shrine.body?.uri) {
    const metadata = await attempt("Token metadata JSON from Shrine URI", shrine.body.uri);
    if (metadata.ok) {
      report.token_metadata_keys = Object.keys(metadata.body || {});
      report.token_metadata_image = metadata.body?.image || metadata.body?.image_url || null;
    } else {
      const path = shrine.body.uri.match(/\/ipfs\/(.+)$/)?.[1];
      if (path) {
        for (const gateway of ["https://gateway.pinata.cloud/ipfs/","https://dweb.link/ipfs/","https://nftstorage.link/ipfs/"]) {
          const fallback = await attempt("IPFS metadata fallback " + gateway, gateway + path);
          if (fallback.ok) {
            report.ipfs_fallback_image = fallback.body?.image || fallback.body?.image_url || null;
            report.ipfs_fallback_gateway = gateway;
            if (report.ipfs_fallback_image) break;
          }
        }
      }
    }
  }
}
for (const uri of [
  "https://j7m.io/metadata/9250d40a02124af4.json",
  "https://meta.uxento.io/data/701787f0-bb49-4038-a87e-52116e43898c",
  "https://turbo-gateway.com/raw/hTfODY2JSisw0x8exvQ8yoHDQaC2QVu34MrJKYbvOQQ"
]) {
  const metadata = await attempt("Existing token metadata " + uri, uri);
  if (metadata.ok) console.log("METADATA_IMAGE_FIELDS", JSON.stringify({
    uri,
    keys: Object.keys(metadata.body || {}),
    image: metadata.body?.image || metadata.body?.image_url || metadata.body?.image_uri ||
      metadata.body?.imageUrl || metadata.body?.properties?.image || metadata.body?.data?.image || null
  }));
}
const status = await attempt("PumpData status freshness", BASE + "/status.json");
if (status.ok) report.live_recorder = status.body?.components?.find(c => c.id === "live") || null;
console.log("\nSUMMARY", JSON.stringify(report, null, 2));
console.log("\nRESULT: PUMPDATA LIVE EVENTS, FRESH-LAUNCH DETAIL, PRICE AND FRESHNESS TEST FINISHED.");
