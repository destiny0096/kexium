import express from "express";
import { Connection, PublicKey } from "@solana/web3.js";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { io as createSocket } from "socket.io-client";
import { neon } from "@neondatabase/serverless";
import newLaunchesHandler from "./api/new-launches.js";
import tokenLifecycleHandler from "./api/token-lifecycle.js";
import setupHeliusWebhookHandler from "./api/setup-helius-webhook.js";
import narrativePostHandler from "./api/narrative-post.js";
import launchlabDevnetHandler from "./api/launchlab-devnet.js";
import launchlabDevnetPrepareHandler from "./api/launchlab-devnet-prepare.js";
import launchlabDevnetTradePrepareHandler from "./api/launchlab-devnet-trade-prepare.js";
import launchlabDevnetGraduationHandler from "./api/launchlab-devnet-graduation.js";
import cpmmDevnetTradePrepareHandler from "./api/cpmm-devnet-trade-prepare.js";
import launchlabDevnetPlatformPrepareHandler from "./api/launchlab-devnet-platform-prepare.js";
import tokenMetadataUploadHandler from "./api/token-metadata-upload.js";
import latestTokenMetadataHandler from "./api/token-metadata-latest.js";
import { startJ7Feed, getJ7FeedStatus } from "./api/j7-feed.js";

const app = express();
const curveEventClients = new Set();
const CFX_LAUNCH_POOL = new PublicKey("B58Tp7EhSZHV4ANubh5ZqgxtBsQauhu577D7R1SMpiB");
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(express.json({ limit: "8mb" }));

// Keep the existing Vercel-style API handlers working behind Express.
app.all("/api/new-launches", (req, res) => newLaunchesHandler(req, res));
app.all("/api/token-lifecycle", (req, res) => tokenLifecycleHandler(req, res));
app.all("/api/setup-helius-webhook", (req, res) => setupHeliusWebhookHandler(req, res));
app.all("/api/narrative-post", (req, res) => narrativePostHandler(req, res));
app.all("/api/launchlab-devnet", (req, res) => launchlabDevnetHandler(req, res));
app.all("/api/launchlab-devnet-prepare", (req, res) => launchlabDevnetPrepareHandler(req, res));
app.all("/api/launchlab-devnet-trade-prepare", (req, res) => launchlabDevnetTradePrepareHandler(req, res));
app.all("/api/launchlab-devnet-graduation", (req, res) => launchlabDevnetGraduationHandler(req, res));
app.all("/api/cpmm-devnet-trade-prepare", (req, res) => cpmmDevnetTradePrepareHandler(req, res));
app.all("/api/launchlab-devnet-platform-prepare", (req, res) => launchlabDevnetPlatformPrepareHandler(req, res));
app.all("/api/token-metadata-upload", (req, res) => tokenMetadataUploadHandler(req, res));
app.all("/api/token-metadata-latest", (req, res) => latestTokenMetadataHandler(req, res));
app.get("/api/j7-feed-status", (_req, res) => res.setHeader("Cache-Control", "no-store").status(200).json(getJ7FeedStatus()));
app.get("/api/launchlab-devnet-events", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();
  res.write("event: ready\\ndata: {}\\n\\n");
  curveEventClients.add(res);
  req.on("close", () => curveEventClients.delete(res));
});

// Proxy X-hosted post images through KEXIUM so mobile browsers do not lose
// the media to cross-site CDN delivery or transient hotlink failures.
app.get("/api/narrative-media", async (req, res) => {
  try {
    const source = new URL(String(req.query?.url || ""));
    if (source.protocol !== "https:" || source.hostname !== "pbs.twimg.com") {
      return res.status(400).json({ error: "Unsupported media host" });
    }
    const upstream = await fetch(source.href, {
      headers: { accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8", referer: "https://x.com/", "user-agent": "Mozilla/5.0 KEXIUM/1.0" },
      signal: AbortSignal.timeout(12000)
    });
    if (!upstream.ok) return res.status(502).json({ error: "Original post media unavailable" });
    const type = upstream.headers.get("content-type") || "application/octet-stream";
    if (!type.toLowerCase().startsWith("image/")) return res.status(415).json({ error: "Upstream response is not an image" });
    const bytes = Buffer.from(await upstream.arrayBuffer());
    res.setHeader("Content-Type", type);
    res.setHeader("Content-Length", String(bytes.length));
    res.setHeader("Cache-Control", "public, max-age=3600, stale-while-revalidate=86400");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.status(200).send(bytes);
  } catch (error) {
    console.warn("KEXIUM narrative media proxy failed:", error?.message || error);
    return res.status(502).json({ error: "Could not retrieve original post media" });
  }
});

// Proxy X-hosted videos with byte-range support so mobile browsers can seek and keep playback stable.
app.get("/api/narrative-video", async (req, res) => {
  try {
    const source = new URL(String(req.query?.url || ""));
    if (source.protocol !== "https:" || source.hostname !== "video.twimg.com" ||
        !/\.(mp4|m3u8)(?:$|[?#])/i.test(source.href)) {
      return res.status(400).json({ error: "Unsupported video host" });
    }
    const headers = {
      accept: "video/mp4,application/vnd.apple.mpegurl,*/*",
      referer: "https://x.com/",
      "user-agent": "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36 KEXIUM/1.0"
    };
    if (req.headers.range) headers.range = req.headers.range;
    const upstream = await fetch(source.href, { headers, signal: AbortSignal.timeout(20000) });
    if (!upstream.ok && upstream.status !== 206) {
      return res.status(502).json({ error: "Original X video could not be retrieved" });
    }
    const type = upstream.headers.get("content-type") || (source.pathname.toLowerCase().endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp4");
    res.status(upstream.status);
    res.setHeader("Content-Type", type);
    res.setHeader("Accept-Ranges", upstream.headers.get("accept-ranges") || "bytes");
    for (const header of ["content-length", "content-range"]) {
      const value = upstream.headers.get(header);
      if (value) res.setHeader(header, value);
    }
    res.setHeader("Cache-Control", "private, max-age=300");
    res.setHeader("X-Content-Type-Options", "nosniff");
    return res.send(Buffer.from(await upstream.arrayBuffer()));
  } catch (error) {
    console.warn("KEXIUM narrative video proxy failed:", error?.message || error);
    return res.status(502).json({ error: "Could not retrieve original X video" });
  }
});

app.get("/healthz", (_req, res) => res.status(200).json({ ok: true, service: "kexium" }));

// Shrine's free, keyless launch and migration streams provide a live fallback
// while Helius is halted. One Socket.IO connection is used for both event types.
function startShrineStreams() {
  if (!process.env.DATABASE_URL) {
    console.warn("KEXIUM Shrine stream not started: DATABASE_URL is missing");
    return;
  }
  const db = neon(process.env.DATABASE_URL);
  // Store the actual migration timestamp independently from metadata-check time.
  const schemaReady = Promise.all([
    db`ALTER TABLE pump_launches ADD COLUMN IF NOT EXISTS graduated_at TIMESTAMPTZ`,
    db`ALTER TABLE pump_launches ADD COLUMN IF NOT EXISTS launchpad_name TEXT`,
    db`ALTER TABLE pump_launches ADD COLUMN IF NOT EXISTS token_supply NUMERIC`,
    db`ALTER TABLE pump_launches ADD COLUMN IF NOT EXISTS token_decimals INTEGER`
  ]);
  const socket = createSocket("https://sol.shrine.trade", {
    transports: ["websocket"],
    reconnection: true,
    reconnectionDelay: 2000,
    reconnectionDelayMax: 30000,
    timeout: 15000
  });

  const launchpadFor = (protocol, hint = "") => {
    const value = String(protocol || "").toUpperCase();
    const brand = String(hint || "").toUpperCase();
    const named = value + " " + brand;
    if (named.includes("BAGS")) return { source: "bags", label: "Bags" };
    if (named.includes("BELIEVE")) return { source: "believe", label: "Believe" };
    if (named.includes("JUPITER")) return { source: "jupiter-studio", label: "Jupiter Studio" };
    if (named.includes("MOON")) return { source: "moonshot", label: "Moonshot" };
    if (named.includes("BOOP")) return { source: "boop", label: "Boop" };
    if (value.includes("METEORA")) {
      if (brand.includes("BAGS")) return { source: "bags", label: "Bags" };
      if (brand.includes("BELIEVE")) return { source: "believe", label: "Believe" };
      if (brand.includes("JUPITER")) return { source: "jupiter-studio", label: "Jupiter Studio" };
      if (brand.includes("MOON")) return { source: "moonshot", label: "Moonshot" };
      if (brand.includes("BOOP")) return { source: "boop", label: "Boop" };
      return { source: "meteora-dbc", label: "Meteora DBC" };
    }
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
  const subscribedLastChanceMints = new Set();
  const lastChancePoolToMint = new Map();
  const subscribeLastChanceMint = (mint, pool = null) => {
    // Shrine enforces a lower per-connection price-subscription quota than the
    // launch stream. Keep a small rolling window of newest tokens and rely on
    // the independent market-data providers for the rest.
    if (!mint || subscribedLastChanceMints.has(mint)) return;
    if (subscribedLastChanceMints.size >= 15) {
      const oldest = subscribedLastChanceMints.values().next().value;
      if (oldest) {
        subscribedLastChanceMints.delete(oldest);
        socket.emit("unsubscribe", { mint: oldest });
        for (const [address, subscribedMint] of lastChancePoolToMint.entries()) {
          if (subscribedMint === oldest) lastChancePoolToMint.delete(address);
        }
      }
    }
    subscribedLastChanceMints.add(mint);
    if (pool) lastChancePoolToMint.set(pool, mint);
    socket.emit("subscribe", { mint }, ack => {
      if (ack?.error) {
        console.warn("KEXIUM Last Chance price subscription rejected", { mint, error: ack.error });
        subscribedLastChanceMints.delete(mint);
      }
    });
  };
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
      await schemaReady;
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
          const rawProgress = metadata.graduation_progress ?? metadata.graduationProgress ??
            metadata.bonding_curve_progress ?? metadata.bondingCurveProgress ?? metadata.curve_progress ??
            metadata.curveProgress ?? metadata.progress ?? metadata.launchpad?.graduation_progress ??
            metadata.launchpad?.graduationProgress ?? metadata.launchpad?.bonding_curve_progress ??
            metadata.launchpad?.progress ?? metadata.meteora?.graduation_progress ?? metadata.meteora?.progress ??
            metadata.bonk?.graduation_progress ?? metadata.bonk?.progress ??
            metadata.stonkfun?.graduation_progress ?? metadata.stonkfun?.progress ??
            metadata.raydium?.graduation_progress ?? metadata.raydium?.progress ??
            metadata.bags?.graduation_progress ?? metadata.bags?.progress ??
            metadata.believe?.graduation_progress ?? metadata.believe?.progress ??
            metadata.moonshot?.graduation_progress ?? metadata.moonshot?.progress ??
            metadata.boop?.graduation_progress ?? metadata.boop?.progress ??
            metadata.jupiter?.graduation_progress ?? metadata.jupiter?.progress ??
            metadata.bonding_curve?.progress ?? metadata.curve?.progress ?? metadata.graduation?.progress;
          const parsedProgress = rawProgress == null || rawProgress === "" ? NaN : Number(rawProgress);
          const pumpRealTokens = metadata.pumpfun?.real_token_reserves == null ? NaN :
            Number(metadata.pumpfun.real_token_reserves) / Math.pow(10, Number(metadata.decimals || 6));
          const pumpProgress = Number.isFinite(pumpRealTokens) ? 100 * (1 - pumpRealTokens / 793100000) : null;
          const curveProgress = Number.isFinite(parsedProgress)
            ? Math.max(0, Math.min(100, parsedProgress <= 1 ? parsedProgress * 100 : parsedProgress))
            : (pumpProgress == null ? null : Math.max(0, Math.min(100, pumpProgress)));
          await db`UPDATE pump_launches SET
            name = CASE WHEN name IS NULL OR name = '' OR name = 'Unknown token' THEN NULLIF(${metadata.name || null}, '') ELSE name END,
            symbol = CASE WHEN symbol IS NULL OR symbol = '' OR symbol = 'TOKEN' THEN NULLIF(${metadata.symbol || null}, '') ELSE symbol END,
            metadata_uri = COALESCE(NULLIF(metadata_uri, ''), NULLIF(${metadata.uri || null}, '')),
            image_url = COALESCE(NULLIF(image_url, ''), NULLIF(${image || null}, '')),
            launchpad_name = CASE WHEN launchpad_name IS NULL OR launchpad_name = '' OR launchpad_name = 'Meteora DBC'
              THEN COALESCE(NULLIF(${metadata.launchpad || metadata.protocol || null}, ''), launchpad_name) ELSE launchpad_name END,
            token_supply = COALESCE(token_supply, ${Number.isFinite(Number(metadata.supply ?? metadata.total_supply ?? metadata.token_supply)) && Number(metadata.supply ?? metadata.total_supply ?? metadata.token_supply) > 0 ? Number(metadata.supply ?? metadata.total_supply ?? metadata.token_supply) : null}),
            token_decimals = COALESCE(token_decimals, ${Number.isFinite(Number(metadata.decimals)) ? Number(metadata.decimals) : null}),
            created_at = COALESCE(${created?.toISOString() || null}, created_at),
            creator = COALESCE(creator, ${metadata.creator || null}),
            pair_address = COALESCE(${metadata.graduated_pool || null}, pair_address),
            lifecycle_status = CASE WHEN ${Boolean(metadata.graduated || metadata.graduated_pool)} THEN 'graduated' ELSE lifecycle_status END,
            graduation_progress = CASE WHEN ${Boolean(metadata.graduated || metadata.graduated_pool)} THEN 100
              WHEN ${curveProgress != null} THEN ${curveProgress} ELSE graduation_progress END,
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
      await schemaReady;
      const rows = await db`SELECT mint FROM pump_launches
        WHERE source IN ('meteora-dbc','bonk','stonkfun','raydium-launchlab','bags','believe','jupiter-studio','moonshot','boop')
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
      protocols: ["PUMPFUN", "METEORA", "BONK", "STONKFUN", "RAYDIUM_LAUNCHLAB", "BAGS", "BELIEVE", "JUPITER", "MOONSHOT", "BOOP"]
    }, ack => console.info("KEXIUM Shrine new-token subscription", ack || { status: "sent" }));
    socket.emit("subscribe_migrations", { protocols: ["PUMPFUN", "METEORA", "BONK", "STONKFUN", "RAYDIUM_LAUNCHLAB", "BAGS", "BELIEVE", "JUPITER", "MOONSHOT", "BOOP"] },
      ack => console.info("KEXIUM Shrine migration subscription", ack || { status: "sent" }));
    void (async () => {
      try {
        await schemaReady;
        const active = await db`SELECT mint, pair_address FROM pump_launches
          WHERE graduated_at IS NULL AND lifecycle_status IS DISTINCT FROM 'graduated'
          AND source IN ('pumpfun','meteora-dbc','bonk','stonkfun','raydium-launchlab','bags','believe','jupiter-studio','moonshot','boop')
          ORDER BY created_at DESC NULLS LAST LIMIT 30`;
        active.forEach(row => subscribeLastChanceMint(row.mint, row.pair_address));
        console.info("KEXIUM Last Chance live price subscriptions", { count: subscribedLastChanceMints.size });
      } catch (error) {
        console.warn("KEXIUM Last Chance subscription seed failed:", error?.message || error);
      }
    })();
  });

  // Coalesce the bursty Shrine price stream into one Neon write per short window.
  // This avoids firing a separate HTTP database request for every token update.
  const pendingLastChanceWrites = new Map();
  let lastChanceWriteTimer = null;
  let lastChanceWriteInFlight = false;
  const scheduleLastChanceWriteFlush = (delay = 450) => {
    if (lastChanceWriteTimer) return;
    lastChanceWriteTimer = setTimeout(() => {
      lastChanceWriteTimer = null;
      void flushLastChanceWrites();
    }, delay);
  };
  const flushLastChanceWrites = async () => {
    if (lastChanceWriteInFlight || !pendingLastChanceWrites.size) return;
    lastChanceWriteInFlight = true;
    const batch = [...pendingLastChanceWrites.values()];
    pendingLastChanceWrites.clear();
    const payload = JSON.stringify(batch);
    try {
      let lastError = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await db`WITH incoming AS (
            SELECT * FROM jsonb_to_recordset(${payload}::jsonb) AS x(
              mint text, price_usd double precision, market_cap_usd double precision,
              fdv_usd double precision, liquidity_usd double precision, volume_24h_usd double precision
            )
          )
          UPDATE pump_launches AS p SET
            price_usd = COALESCE(incoming.price_usd, p.price_usd),
            market_cap_usd = COALESCE(incoming.market_cap_usd, p.market_cap_usd),
            fdv_usd = COALESCE(incoming.fdv_usd, p.fdv_usd),
            liquidity_usd = COALESCE(incoming.liquidity_usd, p.liquidity_usd),
            volume_24h_usd = COALESCE(incoming.volume_24h_usd, p.volume_24h_usd),
            updated_at = NOW()
          FROM incoming WHERE p.mint = incoming.mint`;
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
          if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
        }
      }
      if (lastError) {
        for (const row of batch) {
          const current = pendingLastChanceWrites.get(row.mint) || {};
          pendingLastChanceWrites.set(row.mint, { ...row, ...current });
        }
        console.warn("KEXIUM Last Chance batched price write deferred:", {
          tokens: batch.length, error: lastError?.message || lastError
        });
        scheduleLastChanceWriteFlush(5000);
      } else {
        console.info("KEXIUM Last Chance batched price write", { tokens: batch.length });
      }
    } finally {
      lastChanceWriteInFlight = false;
      if (pendingLastChanceWrites.size && !lastChanceWriteTimer) scheduleLastChanceWriteFlush(450);
    }
  };

  socket.on("token_update", update => {
    const mint = update?.mint || update?.tokenMint || update?.address || lastChancePoolToMint.get(update?.pool);
    if (!mint || !subscribedLastChanceMints.has(mint)) return;
    const numeric = value => value == null || value === "" || !Number.isFinite(Number(value)) ? null : Number(value);
    const values = {
      mint,
      price_usd: numeric(update.priceUSD ?? update.price_usd),
      market_cap_usd: numeric(update.marketCapUSD ?? update.market_cap_usd),
      fdv_usd: numeric(update.fdvUSD ?? update.fdv_usd),
      liquidity_usd: numeric(update.liquidityUSD ?? update.liquidity_usd),
      volume_24h_usd: numeric(update.volume24hUSD ?? update.volume_24h_usd)
    };
    if (Object.values(values).slice(1).every(value => value == null)) return;
    pendingLastChanceWrites.set(mint, {
      ...(pendingLastChanceWrites.get(mint) || {}),
      ...Object.fromEntries(Object.entries(values).filter(([, value]) => value != null))
    });
    scheduleLastChanceWriteFlush();
  });
  socket.on("connect_error", error => console.warn("KEXIUM Shrine connection error:", error?.message || error));
  socket.on("disconnect", reason => {
    subscribedLastChanceMints.clear();
    lastChancePoolToMint.clear();
    console.warn("KEXIUM Shrine disconnected:", reason);
  });
  socket.on("subscription_error", error => console.warn("KEXIUM Shrine subscription error:", error));

  socket.on("new_token", async event => {
    const mint = event?.mint || event?.tokenMint || event?.address;
    if (typeof mint !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) return;
    const protocol = String(event.protocol || event.launchpad || "").toUpperCase();
    const launchpadHint = String(event.launchpad || event.platform || event.source || "").trim();
    const raydiumLaunchLab = protocol.includes("RAYDIUM_LAUNCHLAB") ||
      (protocol.includes("RAYDIUM") && launchpadHint.toUpperCase().includes("LAUNCHLAB")) ||
      (protocol.includes("LAUNCHLAB") && !protocol.includes("METEORA"));
    // Shrine has emitted both canonical protocol IDs and short aliases
    // (for example METEORA as well as METEORA_DBC).
    const namedLaunchpad = ["BAGS", "BELIEVE", "JUPITER", "MOONSHOT", "BOOP"].some(name =>
      protocol.includes(name) || launchpadHint.includes(name)
    );
    if (!(protocol.includes("PUMP") || protocol.includes("BONK") || protocol.includes("STONK") ||
      protocol.includes("METEORA") || raydiumLaunchLab || namedLaunchpad)) return;
    const launchpad = launchpadFor(protocol, launchpadHint);
    const createdAt = toDate(event.time || event.timestamp || event.createdAt || event.created_at ||
      event.blockTime || event.block_time || event.blockTimestamp || event.block_timestamp);
    const name = event.name || event.tokenName || "Unknown token";
    const symbol = event.symbol || event.ticker || "TOKEN";
    const uri = event.uri || event.metadata_uri || event.metadataUri || null;
    const rawEventProgress = event.graduation_progress ?? event.graduationProgress ??
      event.bonding_curve_progress ?? event.bondingCurveProgress ?? event.curve_progress ??
      event.curveProgress ?? event.progress;
    const parsedEventProgress = rawEventProgress == null || rawEventProgress === "" ? NaN : Number(rawEventProgress);
    const eventProgress = Number.isFinite(parsedEventProgress)
      ? Math.max(0, Math.min(100, parsedEventProgress <= 1 ? parsedEventProgress * 100 : parsedEventProgress))
      : null;
    const creator = event.creator || event.deployer || null;
    const signature = event.tx || event.signature || event.tx_signature || null;
    const pool = event.pool || event.poolAddress || event.pool_address || null;
    try {
      await schemaReady;
      await db`INSERT INTO pump_launches
        (mint, name, symbol, metadata_uri, creator, signature, created_at, pair_address, source, launchpad_name, graduation_progress, token_supply, token_decimals, updated_at)
        VALUES (${mint}, ${name}, ${symbol}, ${uri}, ${creator}, ${signature},
          ${createdAt.toISOString()}, ${pool}, ${launchpad.source}, ${launchpad.label}, ${eventProgress},
          ${Number.isFinite(Number(event.supply)) && Number(event.supply) > 0 ? Number(event.supply) : null},
          ${Number.isFinite(Number(event.decimals)) ? Number(event.decimals) : null}, NOW())
        ON CONFLICT (mint) DO UPDATE SET
          name = CASE WHEN pump_launches.name IS NULL OR pump_launches.name = '' OR pump_launches.name = 'Unknown token' THEN EXCLUDED.name ELSE pump_launches.name END,
          symbol = CASE WHEN pump_launches.symbol IS NULL OR pump_launches.symbol = '' OR pump_launches.symbol = 'TOKEN' THEN EXCLUDED.symbol ELSE pump_launches.symbol END,
          metadata_uri = COALESCE(NULLIF(EXCLUDED.metadata_uri, ''), pump_launches.metadata_uri),
          creator = COALESCE(EXCLUDED.creator, pump_launches.creator),
          signature = COALESCE(EXCLUDED.signature, pump_launches.signature),
          pair_address = COALESCE(EXCLUDED.pair_address, pump_launches.pair_address),
          source = EXCLUDED.source,
          launchpad_name = COALESCE(EXCLUDED.launchpad_name, pump_launches.launchpad_name),
          token_supply = COALESCE(EXCLUDED.token_supply, pump_launches.token_supply),
          token_decimals = COALESCE(EXCLUDED.token_decimals, pump_launches.token_decimals),
          graduation_progress = COALESCE(EXCLUDED.graduation_progress, pump_launches.graduation_progress),
          updated_at = NOW()`;
      // The free Shrine metadata endpoint is limited to one request per second.
      // Put every fresh launch at the front so the newest visible cards are enriched first.
      subscribeLastChanceMint(mint, pool);
      // Pump.fun active-token metadata is handled by the paced Last Chance metadata worker.
      // Avoid two competing Shrine metadata queues against its 1 req/sec free limit.
      if (launchpad.source !== "pumpfun") enqueueShrineMetadata(mint, true);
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
      await schemaReady;
      await db`INSERT INTO pump_launches
        (mint, name, symbol, created_at, graduated_at, pair_address, source, lifecycle_status, graduation_progress, lifecycle_checked_at, updated_at)
        VALUES (${mint}, 'Unknown token', 'TOKEN', ${migratedAt.toISOString()}, ${migratedAt.toISOString()}, ${newPool}, ${launchpad.source}, 'graduated', 100, NOW(), NOW())
        ON CONFLICT (mint) DO UPDATE SET
          graduated_at = COALESCE(pump_launches.graduated_at, EXCLUDED.graduated_at),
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

// Helius webhook auto-registration is disabled. Shrine streams provide
// launch and migration events without consuming the exhausted Helius quota.

// Resolve static files relative to this server file, not the process working directory.
// This keeps standalone pages such as Create Token available on Render deployments.
const appRoot = path.dirname(fileURLToPath(import.meta.url));
app.get("/create-token.html", (_req, res) => {
  res.sendFile(path.join(appRoot, "create-token.html"));
});
app.use(express.static(appRoot, { extensions: ["html"] }));

const port = Number(process.env.PORT) || 3000;
app.listen(port, "0.0.0.0", () => {
  console.log(`KEXIUM server listening on port ${port}`);
  startShrineStreams();
  startJ7Feed();
  // One shared free Devnet account subscription for all connected KEXIUM users.
  // If the public WebSocket is unavailable, the browser's existing 5s poll remains active.
  try {
    const curveConnection = new Connection("https://api.devnet.solana.com", {
      commitment: "confirmed",
      wsEndpoint: "wss://api.devnet.solana.com/"
    });
    curveConnection.onAccountChange(CFX_LAUNCH_POOL, (accountInfo, context) => {
      const event = JSON.stringify({ slot: context.slot, lamports: accountInfo.lamports, changedAt: Date.now() });
      for (const client of curveEventClients) {
        try { client.write("event: pool-change\\ndata: " + event + "\\n\\n"); }
        catch { curveEventClients.delete(client); }
      }
    }, "confirmed").then(id => console.info("KEXIUM Devnet bonding-curve WebSocket subscribed", { subscriptionId: id }))
      .catch(error => console.warn("KEXIUM Devnet WebSocket unavailable; 5s refresh remains active:", error?.message || error));
  } catch (error) {
    console.warn("KEXIUM Devnet WebSocket setup skipped; 5s refresh remains active:", error?.message || error);
  }
});
