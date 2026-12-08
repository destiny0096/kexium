import express from "express";
import { io as createSocket } from "socket.io-client";
import { neon } from "@neondatabase/serverless";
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

// Shrine's free, keyless launch and migration streams provide a live fallback
// while Helius is halted. One Socket.IO connection is used for both event types.
function startShrineStreams() {
  if (!process.env.DATABASE_URL) {
    console.warn("KEXIUM Shrine stream not started: DATABASE_URL is missing");
    return;
  }
  const db = neon(process.env.DATABASE_URL);
  const socket = createSocket("https://sol.shrine.trade", {
    transports: ["websocket"],
    reconnection: true,
    reconnectionDelay: 2000,
    reconnectionDelayMax: 30000,
    timeout: 15000
  });

  const launchpadFor = protocol => {
    const value = String(protocol || "").toUpperCase();
    if (value.includes("METEORA")) return { source: "meteora-dbc", label: "Meteora DBC" };
    if (value.includes("STONK")) return { source: "stonkfun", label: "StonkFun · Raydium LaunchLab" };
    if (value.includes("RAYDIUM")) return { source: "raydium-launchlab", label: "Raydium LaunchLab" };
    if (value.includes("PUMP")) return { source: "pumpfun", label: "Pump.fun" };
    if (value.includes("BONK")) return { source: "bonk", label: "Bonk" };
    if (value.includes("ORCA")) return { source: "orca", label: "Orca" };
    return { source: "shrine-" + value.toLowerCase().replace(/[^a-z0-9]+/g, "-"), label: protocol || "Solana" };
  };
  const toDate = value => {
    if (value == null || value === "") return new Date();
    const number = Number(value);
    const date = Number.isFinite(number)
      ? new Date(number < 1e12 ? number * 1000 : number)
      : new Date(value);
    return Number.isNaN(date.getTime()) ? new Date() : date;
  };

  const shrineMetadataQueue = [];
  const shrineMetadataQueued = new Set();
  let shrineMetadataWorkerRunning = false;
  const enqueueShrineMetadata = (mint, priority = false) => {
    if (!mint || shrineMetadataQueued.has(mint) || shrineMetadataQueue.length >= 300) return;
    shrineMetadataQueued.add(mint);
    if (priority) shrineMetadataQueue.unshift(mint); else shrineMetadataQueue.push(mint);
    void drainShrineMetadataQueue();
  };
  async function drainShrineMetadataQueue() {
    if (shrineMetadataWorkerRunning) return;
    shrineMetadataWorkerRunning = true;
    try {
      while (shrineMetadataQueue.length) {
        const mint = shrineMetadataQueue.shift();
        try {
          const response = await fetch("https://sol.shrine.trade/metadata?mint=" + encodeURIComponent(mint), {
            headers: { accept: "application/json" },
            signal: AbortSignal.timeout(8000)
          });
          if (response.status === 429) {
            shrineMetadataQueue.unshift(mint);
            await new Promise(resolve => setTimeout(resolve, 5000));
            continue;
          }
          if (!response.ok) throw new Error("Shrine metadata returned HTTP " + response.status);
          const metadata = await response.json();
          const image = metadata.image || metadata.image_url || metadata.image_uri || null;
          const created = metadata.created_at ? toDate(metadata.created_at) : null;
          await db`UPDATE pump_launches SET
            name = CASE WHEN name IS NULL OR name = '' OR name = 'Unknown token' THEN NULLIF(${metadata.name || null}, '') ELSE name END,
            symbol = CASE WHEN symbol IS NULL OR symbol = '' OR symbol = 'TOKEN' THEN NULLIF(${metadata.symbol || null}, '') ELSE symbol END,
            metadata_uri = COALESCE(NULLIF(metadata_uri, ''), NULLIF(${metadata.uri || null}, '')),
            image_url = COALESCE(NULLIF(image_url, ''), NULLIF(${image || null}, '')),
            creator = COALESCE(creator, ${metadata.creator || null}),
            pair_address = COALESCE(${metadata.graduated_pool || null}, pair_address),
            lifecycle_status = CASE WHEN ${Boolean(metadata.graduated || metadata.graduated_pool)} THEN 'graduated' ELSE lifecycle_status END,
            graduation_progress = CASE WHEN ${Boolean(metadata.graduated || metadata.graduated_pool)} THEN 100 ELSE graduation_progress END,
            lifecycle_checked_at = NOW(),
            metadata_checked_at = NOW(),
            updated_at = NOW()
            WHERE mint = ${mint}`;
          if (metadata.metadata_fetched === false) {
            shrineMetadataQueue.push(mint);
            await new Promise(resolve => setTimeout(resolve, 5000));
          }
        } catch (error) {
          console.warn("KEXIUM Shrine metadata enrichment failed", { mint, error: error?.message || error });
        } finally {
          shrineMetadataQueued.delete(mint);
        }
        await new Promise(resolve => setTimeout(resolve, 1100));
      }
    } finally {
      shrineMetadataWorkerRunning = false;
      if (shrineMetadataQueue.length) void drainShrineMetadataQueue();
    }
  }

  // Backfill already-discovered non-Pump launches through the same paced
  // metadata worker. Shrine's metadata endpoint is limited to one request/sec.
  const seedGraduationChecks = async () => {
    try {
      const rows = await db`SELECT mint FROM pump_launches
        WHERE source IN ('meteora-dbc','bonk','stonkfun','raydium-launchlab')
        AND lifecycle_status IS DISTINCT FROM 'graduated'
        AND (lifecycle_checked_at IS NULL OR lifecycle_checked_at < NOW() - INTERVAL '10 minutes')
        ORDER BY lifecycle_checked_at ASC NULLS FIRST, created_at DESC LIMIT 250`;
      rows.forEach(row => enqueueShrineMetadata(row.mint));
      if (rows.length) console.info("KEXIUM queued launchpad graduation checks", { count: rows.length });
    } catch (error) {
      console.warn("KEXIUM graduation backfill query failed:", error?.message || error);
    }
  };
  void seedGraduationChecks();
  setInterval(() => { void seedGraduationChecks(); }, 5 * 60 * 1000).unref?.();

  socket.on("connect", () => {
    console.info("KEXIUM Shrine stream connected", { socketId: socket.id });
    // Keep this feed limited to actual launchpad launches. Plain AMM pool
    // creations (PumpSwap/Raydium/Orca) are not new token launches.
    socket.emit("subscribe_new_tokens", {
      protocols: ["PUMPFUN", "METEORA", "BONK", "STONKFUN"]
    }, ack => console.info("KEXIUM Shrine new-token subscription", ack || { status: "sent" }));
    socket.emit("subscribe_migrations", { protocols: ["PUMPFUN", "METEORA", "BONK", "STONKFUN", "RAYDIUM_LAUNCHLAB"] },
      ack => console.info("KEXIUM Shrine migration subscription", ack || { status: "sent" }));
  });
  socket.on("connect_error", error => console.warn("KEXIUM Shrine connection error:", error?.message || error));
  socket.on("disconnect", reason => console.warn("KEXIUM Shrine disconnected:", reason));
  socket.on("subscription_error", error => console.warn("KEXIUM Shrine subscription error:", error));

  socket.on("new_token", async event => {
    const mint = event?.mint || event?.tokenMint || event?.address;
    if (typeof mint !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) return;
    const protocol = String(event.protocol || event.launchpad || "").toUpperCase();
    if (!(protocol.includes("PUMPFUN") || protocol.includes("BONK") || protocol.includes("STONKFUN") || protocol.includes("METEORA_DBC"))) return;
    const launchpad = launchpadFor(protocol);
    const createdAt = toDate(event.time || event.timestamp || event.createdAt || event.created_at);
    const name = event.name || event.tokenName || "Unknown token";
    const symbol = event.symbol || event.ticker || "TOKEN";
    const uri = event.uri || event.metadata_uri || event.metadataUri || null;
    const creator = event.creator || event.deployer || null;
    const signature = event.tx || event.signature || event.tx_signature || null;
    const pool = event.pool || event.poolAddress || event.pool_address || null;
    try {
      await db`INSERT INTO pump_launches
        (mint, name, symbol, metadata_uri, creator, signature, created_at, pair_address, source, updated_at)
        VALUES (${mint}, ${name}, ${symbol}, ${uri}, ${creator}, ${signature},
          ${createdAt.toISOString()}, ${pool}, ${launchpad.source}, NOW())
        ON CONFLICT (mint) DO UPDATE SET
          name = CASE WHEN pump_launches.name IS NULL OR pump_launches.name = '' OR pump_launches.name = 'Unknown token' THEN EXCLUDED.name ELSE pump_launches.name END,
          symbol = CASE WHEN pump_launches.symbol IS NULL OR pump_launches.symbol = '' OR pump_launches.symbol = 'TOKEN' THEN EXCLUDED.symbol ELSE pump_launches.symbol END,
          metadata_uri = COALESCE(NULLIF(EXCLUDED.metadata_uri, ''), pump_launches.metadata_uri),
          creator = COALESCE(EXCLUDED.creator, pump_launches.creator),
          signature = COALESCE(EXCLUDED.signature, pump_launches.signature),
          pair_address = COALESCE(EXCLUDED.pair_address, pump_launches.pair_address),
          source = EXCLUDED.source,
          updated_at = NOW()`;
      // The free Shrine metadata endpoint is limited to one request per second.
      // Put every fresh launch at the front so the newest visible cards are enriched first.
      enqueueShrineMetadata(mint, true);
      console.info("KEXIUM Shrine new token stored", { mint, launchpad: launchpad.label });
    } catch (error) {
      console.error("KEXIUM Shrine new-token database write failed:", error?.message || error);
    }
  });

  socket.on("migration", async event => {
    const mint = event?.mint;
    if (typeof mint !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) return;
    const migratedAt = toDate(event.time || event.timestamp || event.createdAt);
    const newPool = event.new_pool || event.newPool || event.toPool || event.pool || event.pool_address || event.poolAddress || null;
    const protocol = String(event.protocol || event.launchpad || "").toUpperCase();
    const launchpad = launchpadFor(protocol);
    try {
      await db`INSERT INTO pump_launches
        (mint, name, symbol, created_at, pair_address, source, lifecycle_status, graduation_progress, lifecycle_checked_at, updated_at)
        VALUES (${mint}, 'Unknown token', 'TOKEN', ${migratedAt.toISOString()}, ${newPool}, ${launchpad.source}, 'graduated', 100, NOW(), NOW())
        ON CONFLICT (mint) DO UPDATE SET
          pair_address = COALESCE(EXCLUDED.pair_address, pump_launches.pair_address),
          source = CASE WHEN pump_launches.source IS NULL OR pump_launches.source = '' THEN EXCLUDED.source ELSE pump_launches.source END,
          lifecycle_status = 'graduated',
          graduation_progress = 100,
          lifecycle_checked_at = NOW(),
          updated_at = NOW()`;
      console.info("KEXIUM Shrine migration stored", { mint, pool: newPool, launchpad: launchpad.label });
      enqueueShrineMetadata(mint, true);
    } catch (error) {
      console.error("KEXIUM Shrine migration database write failed:", error?.message || error);
    }
  });
}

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
  startShrineStreams();
});
