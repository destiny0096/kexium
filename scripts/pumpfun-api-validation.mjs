const BASE = "https://pumpdata.fun";
const SAMPLE_MINT = "3j3fKH9Nw9cPZsZSPvE5qNgLWnxGk6tBHM9kX3qopump";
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
report.events_available = events.ok;
if (events.ok) report.event_keys = Object.keys(events.body || {});
const launch = await attempt("PumpData free single-token launch details", BASE + "/free/launch/" + encodeURIComponent(SAMPLE_MINT));
report.launch_available = launch.ok;
if (launch.ok) report.launch_keys = Object.keys(launch.body || {});
const price = await attempt("PumpData public live price", BASE + "/price.json?mints=" + encodeURIComponent(SAMPLE_MINT));
report.price_available = price.ok;
if (price.ok) {
  report.price_response_keys = Object.keys(price.body || {});
  report.price_sample = price.body;
}
const status = await attempt("PumpData status freshness", BASE + "/status.json");
report.status_available = status.ok;
if (status.ok) report.status = status.body;
console.log("\nSUMMARY", JSON.stringify(report, null, 2));
if (!price.ok) throw new Error("PumpData public price endpoint failed.");
console.log("\nRESULT: PUMPDATA PRICE ENDPOINT PASS; EVENT/LAUNCH/STATUS RESULTS ABOVE.");
