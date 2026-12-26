const base = (process.env.KEXIUM_BASE_URL || "").replace(/\/$/, "");
const token = process.env.WALLET_SNAPSHOT_CRON_TOKEN;
if (!base || !token) {
  console.error("KEXIUM_BASE_URL and WALLET_SNAPSHOT_CRON_TOKEN are required.");
  process.exit(1);
}
const response = await fetch(base + "/api/wallet-alerts?monitor=1", {
  headers: { authorization: "Bearer " + token, accept: "application/json" },
  signal: AbortSignal.timeout(120000)
});
const payload = await response.json().catch(() => ({}));
console.log(JSON.stringify({ httpStatus: response.status, ...payload }));
if (!response.ok || payload.ok !== true) process.exit(1);
