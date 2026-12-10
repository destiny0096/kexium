const BASE = "https://pumpdata.fun";
const PUMP = "https://frontend-api-v3.pump.fun";
const SAMPLE_MINT = "8uGe7A4mDL9oMN8cyCxFEXXSwYmM7trZggCVDjS4";
const timeout = 15000;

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

const report = {};
const freePrice = await attempt("PumpData free price route", BASE + "/free/price.json?mints=" + encodeURIComponent(SAMPLE_MINT));
report.pumpdata_free_price = freePrice.ok ? "available" : freePrice.error;
const plainPrice = await attempt("PumpData public price route", BASE + "/price.json?mints=" + encodeURIComponent(SAMPLE_MINT));
report.pumpdata_plain_price = plainPrice.ok ? "available" : plainPrice.error;

const pumpCoin = await attempt("Pump.fun coin-v2 detail for known KEXIUM sample", PUMP + "/coins-v2/" + encodeURIComponent(SAMPLE_MINT));
if (pumpCoin.ok) {
  const coin = pumpCoin.body?.coin || pumpCoin.body?.data || pumpCoin.body;
  report.pumpfun_coin_fields = Object.keys(coin || {}).slice(0, 30);
  report.returned_mint = coin?.mint || null;
  report.has_name = Boolean(coin?.name);
  report.has_symbol = Boolean(coin?.symbol);
  report.has_image = Boolean(coin?.image_uri || coin?.image_url);
  report.complete = coin?.complete ?? null;
  report.usd_market_cap = coin?.usd_market_cap ?? null;
  report.real_token_reserves = coin?.real_token_reserves ?? null;
  report.virtual_token_reserves = coin?.virtual_token_reserves ?? null;
  report.total_supply = coin?.total_supply ?? null;
  if (coin?.real_token_reserves != null) {
    const decimals = Number(coin.decimals ?? 6);
    const realTokens = Number(coin.real_token_reserves) / Math.pow(10, Number.isFinite(decimals) ? decimals : 6);
    report.derived_curve_progress_percent = Math.max(0, Math.min(100, (1 - realTokens / 793100000) * 100));
  }
} else {
  report.pumpfun_coin_detail = pumpCoin.error;
}

console.log("\nVALIDATION REPORT");
console.log(JSON.stringify(report, null, 2));
if (!pumpCoin.ok) throw new Error("Pump.fun coin detail endpoint failed for sample mint.");
if (!report.has_name || !report.has_symbol) throw new Error("Pump.fun coin detail missing name/symbol.");
console.log("\nRESULT: PUMP.FUN COIN DETAIL PASS; PRICE ROUTES REPORTED SEPARATELY.");
