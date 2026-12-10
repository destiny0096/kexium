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

const status = await attempt("PumpData status freshness", BASE + "/status.json");
if (status.ok) report.live_recorder = status.body?.components?.find(c => c.id === "live") || null;
console.log("\nSUMMARY", JSON.stringify(report, null, 2));
console.log("\nRESULT: PUMPDATA LIVE EVENTS, FRESH-LAUNCH DETAIL, PRICE AND FRESHNESS TEST FINISHED.");
