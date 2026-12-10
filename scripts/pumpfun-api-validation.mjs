const BASE = "https://pumpdata.fun";
const PUMP = "https://frontend-api-v3.pump.fun";
const timeout = 15000; // second pass after discovering PumpData free-route allowlist

async function getJson(label, url) {
  const response = await fetch(url, {
    headers: { accept: "application/json", origin: "https://pump.fun", referer: "https://pump.fun/" },
    signal: AbortSignal.timeout(timeout)
  });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(label + ": HTTP " + response.status + " returned non-JSON: " + text.slice(0, 180)); }
  if (!response.ok) throw new Error(label + ": HTTP " + response.status + " " + JSON.stringify(body).slice(0, 450));
  console.log("PASS", label, "HTTP", response.status);
  return body;
}
async function attempt(label, url) {
  try { return { ok: true, body: await getJson(label, url) }; }
  catch (error) {
    console.log("UNAVAILABLE", label, error.message);
    return { ok: false, error: error.message };
  }
}
function rowsFrom(payload) {
  const rows = payload?.launches || payload?.rows || payload?.prices || payload?.data || payload?.coins || [];
  if (!Array.isArray(rows)) return [];
  if (Array.isArray(payload.columns) && rows.length && Array.isArray(rows[0])) {
    return rows.map(row => Object.fromEntries(payload.columns.map((key, i) => [key, row[i]])));
  }
  return rows;
}

const report = {};
const since = Math.floor(Date.now() / 1000) - 600;
const pumpDataLaunches = await attempt("PumpData free launches", BASE + "/free/launches/since.json?t=" + since);
report.pumpdata_free_launches = pumpDataLaunches.ok ? "available" : pumpDataLaunches.error;
const launchRows = pumpDataLaunches.ok
  ? rowsFrom(pumpDataLaunches.body).filter(row => row && (row.mint || row.token_mint)) : [];
report.pumpdata_launch_count = launchRows.length;

const pumpDataPrices = await attempt("PumpData free price batch", BASE + "/free/price.json?mints=So11111111111111111111111111111111111111112");
report.pumpdata_free_price = pumpDataPrices.ok ? "available" : pumpDataPrices.error;
report.pumpdata_price_top_keys = pumpDataPrices.ok ? Object.keys(pumpDataPrices.body || {}).slice(0, 12) : [];

const listingResult = await attempt(
  "Pump.fun newest coin list",
  PUMP + "/coins?limit=10&offset=0&includeNsfw=false&sort=created_timestamp&order=DESC"
);
if (!listingResult.ok) throw new Error("Pump.fun feed test failed: " + listingResult.error);
const coins = rowsFrom(listingResult.body);
if (!coins.length) throw new Error("Pump.fun newest coin list returned no coin rows.");
const sample = coins.find(coin => coin?.mint) || coins[0];
if (!sample?.mint) throw new Error("Pump.fun listing did not include a mint.");
report.pumpfun_list_count = coins.length;
report.sample_mint = sample.mint;

const detailResult = await attempt("Pump.fun coin details", PUMP + "/coins-v2/" + encodeURIComponent(sample.mint));
if (!detailResult.ok) throw new Error("Pump.fun coin detail test failed: " + detailResult.error);
const coin = detailResult.body?.coin || detailResult.body?.data || detailResult.body;
report.pumpfun_detail_fields = Object.keys(coin || {}).slice(0, 30);
report.has_name = Boolean(coin?.name || sample?.name);
report.has_symbol = Boolean(coin?.symbol || sample?.symbol);
report.has_image = Boolean(coin?.image_uri || coin?.image_url || sample?.image_uri);
report.has_curve_state = ["complete", "real_token_reserves", "virtual_token_reserves", "bonding_curve"].some(key => coin?.[key] != null);
report.complete = coin?.complete ?? sample?.complete ?? null;
report.usd_market_cap = coin?.usd_market_cap ?? sample?.usd_market_cap ?? null;
report.image_uri = coin?.image_uri || sample?.image_uri || null;
if (coin?.real_token_reserves != null) {
  const decimals = Number(coin.decimals ?? 6);
  const realTokens = Number(coin.real_token_reserves) / Math.pow(10, Number.isFinite(decimals) ? decimals : 6);
  report.derived_curve_progress_percent = Math.max(0, Math.min(100, (1 - realTokens / 793100000) * 100));
}
console.log("\nVALIDATION REPORT");
console.log(JSON.stringify(report, null, 2));
if (!report.has_name || !report.has_symbol) throw new Error("Pump.fun metadata response is missing name/symbol.");
if (!report.has_curve_state) throw new Error("Pump.fun coin response did not expose any expected curve-state field.");
console.log("\nRESULT: PUMP.FUN PASS; PUMPDATA FREE ROUTES REPORTED SEPARATELY.");
