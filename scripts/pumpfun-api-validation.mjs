const BASE = "https://pumpdata.fun";
const PUMP = "https://frontend-api-v3.pump.fun";
const timeout = 15000; // isolated live endpoint validation; no KEXIUM runtime imports

async function getJson(label, url) {
  const response = await fetch(url, {
    headers: { accept: "application/json", origin: "https://pump.fun", referer: "https://pump.fun/" },
    signal: AbortSignal.timeout(timeout)
  });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(label + ": HTTP " + response.status + " returned non-JSON: " + text.slice(0, 180)); }
  if (!response.ok) throw new Error(label + ": HTTP " + response.status + " " + JSON.stringify(body).slice(0, 300));
  console.log("PASS", label, "HTTP", response.status);
  return body;
}

function rowsFrom(payload) {
  const rows = payload?.launches || payload?.rows || payload?.prices || payload?.data || [];
  if (!Array.isArray(rows)) return [];
  if (Array.isArray(payload.columns) && rows.length && Array.isArray(rows[0])) {
    return rows.map(row => Object.fromEntries(payload.columns.map((key, i) => [key, row[i]])));
  }
  return rows;
}

const report = {};
const since = Math.floor(Date.now() / 1000) - 600;
const launches = await getJson(
  "PumpData free launches",
  BASE + "/free/launches/since.json?t=" + since
);
const launchRows = rowsFrom(launches).filter(row => row && (row.mint || row.token_mint));
report.pumpdata_launches = launchRows.length;
if (!launchRows.length) throw new Error("PumpData free launches returned no mint rows; inspect payload schema/freshness.");

const mints = [...new Set(launchRows.map(row => row.mint || row.token_mint))].slice(0, 5);
const prices = await getJson(
  "PumpData free price batch",
  BASE + "/free/price.json?mints=" + mints.map(encodeURIComponent).join(",")
);
const priceRows = rowsFrom(prices);
report.pumpdata_price_rows = priceRows.length;
report.pumpdata_price_top_keys = Object.keys(prices || {}).slice(0, 12);

const listing = await getJson(
  "Pump.fun newest coin list",
  PUMP + "/coins?limit=10&offset=0&includeNsfw=false&sort=created_timestamp&order=DESC"
);
const coins = Array.isArray(listing) ? listing : (listing?.coins || listing?.data || []);
if (!coins.length) throw new Error("Pump.fun newest coin list returned no coin rows.");
const sample = coins.find(coin => coin?.mint) || coins[0];
if (!sample?.mint) throw new Error("Pump.fun listing did not include a mint.");
report.pumpfun_list_count = coins.length;
report.sample_mint = sample.mint;

const detail = await getJson(
  "Pump.fun coin details",
  PUMP + "/coins-v2/" + encodeURIComponent(sample.mint)
);
const coin = detail?.coin || detail?.data || detail;
report.pumpfun_detail_fields = Object.keys(coin || {}).slice(0, 25);
report.has_name = Boolean(coin?.name || sample?.name);
report.has_symbol = Boolean(coin?.symbol || sample?.symbol);
report.has_image = Boolean(coin?.image_uri || coin?.image_url || sample?.image_uri);
report.has_curve_state = ["complete", "real_token_reserves", "virtual_token_reserves", "bonding_curve"].some(key => coin?.[key] != null);
report.complete = coin?.complete ?? sample?.complete ?? null;
report.usd_market_cap = coin?.usd_market_cap ?? sample?.usd_market_cap ?? null;
report.image_uri = coin?.image_uri || sample?.image_uri || null;

console.log("\nVALIDATION REPORT");
console.log(JSON.stringify(report, null, 2));
if (!report.has_name || !report.has_symbol) throw new Error("Pump.fun metadata response is missing name/symbol.");
if (!report.has_curve_state) throw new Error("Pump.fun coin response did not expose any expected curve-state field.");
console.log("\nRESULT: PASS — endpoints responded and expected Pump.fun identity/curve fields were present.");
