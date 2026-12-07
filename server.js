import express from "express";
import newLaunchesHandler from "./api/new-launches.js";
import tokenLifecycleHandler from "./api/token-lifecycle.js";
import setupHeliusWebhookHandler from "./api/setup-helius-webhook.js";

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "2mb" }));

// Keep the existing Vercel-style API handlers working behind Express.
app.all("/api/new-launches", (req, res) => newLaunchesHandler(req, res));
app.all("/api/token-lifecycle", (req, res) => tokenLifecycleHandler(req, res));
app.all("/api/setup-helius-webhook", (req, res) => setupHeliusWebhookHandler(req, res));

app.get("/healthz", (_req, res) => res.status(200).json({ ok: true, service: "kexium" }));

// Automatically keep the Helius raw-transaction webhook registered on Render.
// This is idempotent: an existing KEXIUM webhook is updated, not duplicated.
async function ensureHeliusLaunchWebhook(retryCount = 0) {
  const rpcUrl = process.env.HELIUS_RPC_URL || "";
  const authHeader = process.env.HELIUS_WEBHOOK_SECRET || "";
  let apiKey = null;
  try { apiKey = new URL(rpcUrl).searchParams.get("api-key"); } catch {}
  if (!apiKey || !authHeader) {
    console.warn("KEXIUM Helius webhook registration skipped: required Helius settings are missing");
    return;
  }

  const webhookURL = (process.env.RENDER_EXTERNAL_URL || "https://kexium.onrender.com").replace(/\/$/, "") + "/api/new-launches";
  const programs = [
    "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", // Pump.fun
    "dbcij3LWUppWqq96dh6gJWwBifmcgFLS5B5D4DuSMaqN", // Meteora DBC
    "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj" // Raydium LaunchLab
  ];
  const endpoint = "https://api-mainnet.helius-rpc.com/v0/webhooks";
  const heliusHeaders = { accept: "application/json", authorization: "Bearer " + apiKey };
  const config = {
    webhookURL,
    accountAddresses: programs,
    transactionTypes: ["ANY"],
    webhookType: "raw",
    authHeader
  };

  try {
    const listResponse = await fetch(endpoint, { headers: heliusHeaders, signal: AbortSignal.timeout(10000) });
    if (!listResponse.ok) {
      const detail = (await listResponse.text()).slice(0, 500);
      const error = new Error("Helius webhook list returned HTTP " + listResponse.status + (detail ? ": " + detail : ""));
      const retryAfterHeader = listResponse.headers.get("retry-after");
      const retryAfter = retryAfterHeader ? Number(retryAfterHeader) : NaN;
      if (Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfterMs = retryAfter * 1000;
      throw error;
    }
    const listed = await listResponse.json();
    const webhooks = Array.isArray(listed) ? listed : listed?.webhooks || [];
    const existing = webhooks.find(item => {
      try {
        const prior = new URL(item.webhookURL);
        return prior.pathname.replace(/\/$/, "") === "/api/new-launches" &&
          ["kexium.onrender.com", "kexium-nine.vercel.app"].includes(prior.hostname);
      } catch { return false; }
    });
    const method = existing ? "PUT" : "POST";
    const target = existing
      ? endpoint + "/" + encodeURIComponent(existing.webhookID || existing.id)
      : endpoint;
    const response = await fetch(target, {
      method,
      headers: { ...heliusHeaders, "content-type": "application/json" },
      body: JSON.stringify(config),
      signal: AbortSignal.timeout(15000)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error("Helius webhook " + method + " returned HTTP " + response.status);
    console.info("KEXIUM Helius launch webhook registered", {
      action: existing ? "updated" : "created",
      webhookID: result.webhookID || result.id || existing?.webhookID || existing?.id || "confirmed",
      programs: programs.length
    });
  } catch (error) {
    console.error("KEXIUM Helius webhook registration failed:", error?.message || error);
    // Helius can briefly rate-limit webhook management calls. Retry without
    // requiring a manual dashboard action or another Render deployment.
    const delay = error?.retryAfterMs || Math.min(3600000, 300000 * (2 ** Math.min(retryCount, 3)));
    console.info("KEXIUM will retry Helius webhook registration", { retryInMs: delay });
    setTimeout(() => { void ensureHeliusLaunchWebhook(retryCount + 1); }, delay).unref?.();
  }
}

// Serve the existing HTML application without changing its UI or trading code.
app.use(express.static(process.cwd(), { extensions: ["html"] }));

const port = Number(process.env.PORT) || 3000;
app.listen(port, "0.0.0.0", () => {
  console.log(`KEXIUM server listening on port ${port}`);
  void ensureHeliusLaunchWebhook();
});
