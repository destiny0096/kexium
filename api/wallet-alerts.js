import { neon } from "@neondatabase/serverless";
import webpush from "web-push";

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;
const db = process.env.WALLET_SNAPSHOT_DATABASE_URL ? neon(process.env.WALLET_SNAPSHOT_DATABASE_URL) : null;
let schemaPromise = null;

function ready() {
  if (!db) throw new Error("Wallet alert database is not configured.");
  if (!schemaPromise) schemaPromise = (async () => {
    await db`CREATE TABLE IF NOT EXISTS wallet_alert_subscriptions (
      client_id TEXT NOT NULL,
      wallet_address TEXT NOT NULL,
      wallet_name TEXT NOT NULL DEFAULT 'Tracked Wallet',
      alerts JSONB NOT NULL DEFAULT '[]'::jsonb,
      subscription JSONB NOT NULL,
      last_signature TEXT,
      last_activity_at BIGINT,
      inactivity_notified_at BIGINT,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (client_id, wallet_address)
    )`;
    await db`CREATE INDEX IF NOT EXISTS wallet_alert_subscriptions_enabled_idx
      ON wallet_alert_subscriptions (enabled, updated_at DESC)`;
  })();
  return schemaPromise;
}

function vapidReady() {
  const publicKey = process.env.WALLET_ALERTS_VAPID_PUBLIC_KEY;
  const privateKey = process.env.WALLET_ALERTS_VAPID_PRIVATE_KEY;
  if (!publicKey || !privateKey) throw new Error("Web Push VAPID keys are not configured.");
  webpush.setVapidDetails(
    process.env.WALLET_ALERTS_VAPID_SUBJECT || "mailto:alerts@kexium.app",
    publicKey,
    privateKey
  );
}

function json(res, status, payload) {
  res.setHeader("Cache-Control", "no-store");
  return res.status(status).json(payload);
}

function validClientId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9-]{20,80}$/.test(value);
}

function validateSubscription(value) {
  try {
    const endpoint = new URL(value?.endpoint);
    return endpoint.protocol === "https:" &&
      typeof value?.keys?.p256dh === "string" &&
      typeof value?.keys?.auth === "string" &&
      value.keys.p256dh.length <= 200 && value.keys.auth.length <= 100;
  } catch { return false; }
}

function walletNotificationUrl(address, signature, alertTitle) {
  const params = new URLSearchParams({ wallet: address });
  if (signature) params.set("signature", signature);
  if (alertTitle) params.set("alert", alertTitle);
  return "/wallet-tracker.html?" + params.toString() + "#activity";
}

async function sendPush(subscription, payload) {
  vapidReady();
  try {
    await webpush.sendNotification(subscription, JSON.stringify(payload), {
      TTL: 60 * 60,
      urgency: "high"
    });
    return true;
  } catch (error) {
    if (error?.statusCode === 404 || error?.statusCode === 410) return "expired";
    console.warn("KEXIUM wallet push delivery failed:", error?.statusCode || "", error?.message || error);
    return false;
  }
}

async function syncSubscriptions(body) {
  const clientId = body?.clientId;
  const subscription = body?.subscription;
  const wallets = Array.isArray(body?.wallets) ? body.wallets : [];
  if (!validClientId(clientId) || !validateSubscription(subscription) || wallets.length > 50)
    return { status: 400, data: { ok: false, error: "Invalid push subscription or wallet list." } };
  await ready();
  await db`UPDATE wallet_alert_subscriptions SET enabled = FALSE, updated_at = NOW()
    WHERE client_id = ${clientId}`;
  let saved = 0;
  for (const wallet of wallets) {
    const address = String(wallet?.address || "").trim();
    const alerts = [...new Set((Array.isArray(wallet?.alerts) ? wallet.alerts : [])
      .map(Number).filter(n => Number.isInteger(n) && n >= 0 && n <= 8))];
    if (!BASE58.test(address) || !alerts.length) continue;
    await db`INSERT INTO wallet_alert_subscriptions
      (client_id, wallet_address, wallet_name, alerts, subscription, enabled, updated_at)
      VALUES (${clientId}, ${address}, ${String(wallet.name || "Tracked Wallet").slice(0, 48)},
        ${JSON.stringify(alerts)}::jsonb, ${JSON.stringify(subscription)}::jsonb, TRUE, NOW())
      ON CONFLICT (client_id, wallet_address) DO UPDATE SET
        wallet_name = EXCLUDED.wallet_name,
        alerts = EXCLUDED.alerts,
        subscription = EXCLUDED.subscription,
        enabled = TRUE,
        updated_at = NOW()`;
    saved++;
  }
  return { status: 200, data: { ok: true, saved } };
}

async function fetchWalletData(base, address, suffix) {
  const response = await fetch(base + "/api/wallet-intelligence?address=" +
    encodeURIComponent(address) + suffix, {
      headers: { accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(18000)
    });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload?.ok) throw new Error(payload?.error || "Wallet data request failed.");
  return payload;
}

async function fetchWalletTransactionWithRetry(base, address, signature) {
  // A logsSubscribe notification can arrive just before the RPC transaction
  // index is ready. Retry the detail lookup instead of dropping that event.
  const delays = [500, 1000, 2000, 3500, 5000];
  let lastError = null;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      return await fetchWalletData(base, address,
        "&transaction=1&signature=" + encodeURIComponent(signature));
    } catch (error) {
      lastError = error;
      const message = String(error?.message || "");
      const retryable = /temporarily unavailable|transaction details are unavailable|transaction detail unavailable|HTTP 404|HTTP 502|rate limit|429/i.test(message);
      if (!retryable || attempt === delays.length) break;
      await new Promise(resolve => setTimeout(resolve, delays[attempt]));
    }
  }
  throw lastError || new Error("Transaction details could not be loaded after retries.");
}

async function isNewLaunch(mint) {
  try {
    const response = await fetch("https://api.dexscreener.com/token-pairs/v1/solana/" +
      encodeURIComponent(mint), { headers: { accept: "application/json" }, signal: AbortSignal.timeout(7000) });
    if (!response.ok) return false;
    const pairs = await response.json();
    return Array.isArray(pairs) && pairs.some(pair =>
      Number(pair?.pairCreatedAt) > 0 && Date.now() - Number(pair.pairCreatedAt) <= 86400000);
  } catch { return false; }
}

function eventList(row, tx) {
  const alerts = new Set(Array.isArray(row.alerts) ? row.alerts.map(Number) : []);
  const deltas = Array.isArray(tx.tokenDeltas) ? tx.tokenDeltas : [];
  const incoming = deltas.filter(item => Number(item.amountDelta) > 0);
  const outgoing = deltas.filter(item => Number(item.amountDelta) < 0);
  const sol = Number(tx.solDelta || 0);
  const buy = incoming.length > 0 && (outgoing.length > 0 || sol < -0.0001);
  const sell = outgoing.length > 0 && (incoming.length > 0 || sol > 0.0001);
  const events = [];
  const add = (index, title, body) => { if (alerts.has(index)) events.push({ title, body }); };
  if (buy) add(0, "Wallet bought a token", row.wallet_name + " bought " + incoming.length + " token asset(s).");
  if (sell) add(1, "Wallet sold a token", row.wallet_name + " sold " + outgoing.length + " token asset(s).");
  if (sell && outgoing.some(item => Number(item.postAmount) <= 1e-9))
    add(2, "Entire position sold", row.wallet_name + " appears to have closed a token position.");
  if (Math.abs(sol) >= 5)
    add(4, "Large transaction detected", "At least 5 SOL net movement was detected (" + sol.toFixed(3) + " SOL).");
  if (tx.type === "sol-received") add(5, "SOL received", row.wallet_name + " received " + sol.toFixed(4) + " SOL.");
  if (tx.type === "sol-sent") add(6, "SOL sent", row.wallet_name + " sent " + Math.abs(sol).toFixed(4) + " SOL.");
  if (!buy && !sell && (incoming.length || outgoing.length))
    add(7, "Token transfer detected", row.wallet_name + " received or sent token(s).");
  return { events, buy, incoming };
}

async function monitor() {
  await ready();
  vapidReady();
  const base = (process.env.KEXIUM_BASE_URL || "https://kexium-wallet-tracker-test.onrender.com").replace(/\/$/, "");
  const rows = await db`SELECT client_id, wallet_address, wallet_name, alerts, subscription,
      last_signature, last_activity_at, inactivity_notified_at
    FROM wallet_alert_subscriptions WHERE enabled = TRUE
    ORDER BY updated_at ASC LIMIT 100`;
  let wallets = 0, transactions = 0, notifications = 0, failed = 0;
  for (const row of rows) {
    wallets++;
    try {
      const summary = await fetchWalletData(base, row.wallet_address, "&summary=1");
      const signatures = Array.isArray(summary.signatures) ? summary.signatures.filter(item =>
        item && typeof item.signature === "string" && SIGNATURE.test(item.signature)) : [];
      if (!signatures.length) continue;
      const latest = signatures[0];
      if (!row.last_signature) {
        await db`UPDATE wallet_alert_subscriptions SET last_signature = ${latest.signature},
          last_activity_at = ${Number(latest.blockTime || 0)}, updated_at = NOW()
          WHERE client_id = ${row.client_id} AND wallet_address = ${row.wallet_address}`;
        continue;
      }
      const fresh = [];
      for (const signature of signatures) {
        if (signature.signature === row.last_signature) break;
        fresh.push(signature);
      }
      // Process oldest-first and advance the cursor only after a successful decode.
      for (const signature of fresh.slice(-12).reverse()) {
        if (signature.err) {
          await db`UPDATE wallet_alert_subscriptions SET last_signature = ${signature.signature},
            last_activity_at = GREATEST(COALESCE(last_activity_at, 0), ${Number(signature.blockTime || 0)}),
            updated_at = NOW() WHERE client_id = ${row.client_id} AND wallet_address = ${row.wallet_address}`;
          continue;
        }
        const detail = await fetchWalletData(base, row.wallet_address,
          "&transaction=1&signature=" + encodeURIComponent(signature.signature));
        const tx = detail.transaction;
        if (!tx || tx.failed) throw new Error("Transaction detail was unavailable; cursor held for retry.");
        const classified = eventList(row, tx);
        if (classified.buy && Number(row.alerts?.includes?.(3)) === 1) {
          for (const token of classified.incoming) {
            if (await isNewLaunch(token.mint)) {
              classified.events.push({ title: "New-launch purchase",
                body: row.wallet_name + " bought a token with a pool created in the last 24 hours." });
              break;
            }
          }
        }
        for (const event of classified.events) {
          const result = await sendPush(row.subscription, {
            title: "KEXIUM · " + event.title,
            body: event.body,
            url: walletNotificationUrl(row.wallet_address, signature.signature, event.title)
          });
          if (result === true) notifications++;
          if (result === "expired") {
            await db`UPDATE wallet_alert_subscriptions SET enabled = FALSE, updated_at = NOW()
              WHERE client_id = ${row.client_id} AND wallet_address = ${row.wallet_address}`;
          }
        }
        await db`UPDATE wallet_alert_subscriptions SET last_signature = ${signature.signature},
          last_activity_at = GREATEST(COALESCE(last_activity_at, 0), ${Number(signature.blockTime || 0)}),
          updated_at = NOW() WHERE client_id = ${row.client_id} AND wallet_address = ${row.wallet_address}`;
        transactions++;
      }
      const lastAt = Number(latest.blockTime || row.last_activity_at || 0);
      const now = Math.floor(Date.now() / 1000);
      if (Array.isArray(row.alerts) && row.alerts.includes(8) && lastAt > 0 &&
          now - lastAt >= 86400 &&
          (!row.inactivity_notified_at || now - Number(row.inactivity_notified_at) >= 86400)) {
        const result = await sendPush(row.subscription, {
          title: "KEXIUM · Wallet inactive",
          body: row.wallet_name + " has had no new transaction for at least 24 hours.",
          url: walletNotificationUrl(row.wallet_address)
        });
        if (result === true) notifications++;
        await db`UPDATE wallet_alert_subscriptions SET inactivity_notified_at = ${now},
          last_activity_at = ${lastAt}, updated_at = NOW()
          WHERE client_id = ${row.client_id} AND wallet_address = ${row.wallet_address}`;
      }
    } catch (error) {
      failed++;
      console.warn("KEXIUM wallet alert monitor failed:", row.wallet_address, error?.message || error);
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return { ok: true, wallets, transactions, notifications, failed };
}


// Real-time wallet alert stream. Uses the existing QuickNode HTTP RPC URL's
// matching WebSocket endpoint; no separate polling loop or new provider key.
export function startWalletAlertWebSocket() {
  const rpc = process.env.QUICKNODE_SOLANA_RPC_URL;
  if (!rpc || typeof WebSocket === "undefined") {
    console.warn("KEXIUM wallet WebSocket monitor not started: QuickNode RPC or WebSocket support is unavailable.");
    return;
  }
  const wsUrl = rpc.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
  let socket = null, reconnectTimer = null, refreshTimer = null;
  let requestId = 1, reconnectDelay = 2000, stopped = false;
  const pending = new Map(), subscriptions = new Map(), rowsByAddress = new Map();
  const processing = new Set();
  // Bound concurrent HTTP transaction lookups. Hot exchange wallets can emit
  // bursts of logs; firing every getTransaction request at once exhausts the
  // free RPC providers and makes wallet alerts appear to stop.
  const transactionQueue = [];
  let activeTransactionLookups = 0;
  const MAX_TRANSACTION_LOOKUPS = 2;
  const MAX_PENDING_TRANSACTION_LOOKUPS = 300;
  function scheduleTransactionLookup(task) {
    return new Promise((resolve, reject) => {
      if (transactionQueue.length >= MAX_PENDING_TRANSACTION_LOOKUPS) {
        reject(new Error("Wallet alert transaction queue is full; waiting for RPC capacity."));
        return;
      }
      transactionQueue.push({ task, resolve, reject });
      drainTransactionQueue();
    });
  }
  function drainTransactionQueue() {
    while (activeTransactionLookups < MAX_TRANSACTION_LOOKUPS && transactionQueue.length) {
      const item = transactionQueue.shift();
      activeTransactionLookups++;
      Promise.resolve().then(item.task).then(item.resolve, item.reject).finally(() => {
        activeTransactionLookups--;
        drainTransactionQueue();
      });
    }
  }

  const subscribe = (address) => {
    if (!socket || socket.readyState !== WebSocket.OPEN || subscriptions.has(address)) return;
    const id = requestId++;
    pending.set(id, address);
    socket.send(JSON.stringify({
      jsonrpc: "2.0", id, method: "logsSubscribe",
      params: [{ mentions: [address] }, { commitment: "confirmed" }]
    }));
  };

  async function handleSignature(address, signature, failed) {
    const key = address + ":" + signature;
    if (processing.has(key)) return;
    processing.add(key);
    try {
      const row = rowsByAddress.get(address);
      if (!row || !row.enabled || row.last_signature === signature) return;
      if (failed) {
        await db`UPDATE wallet_alert_subscriptions SET last_signature = ${signature},
          updated_at = NOW() WHERE client_id = ${row.client_id} AND wallet_address = ${address}`;
        row.last_signature = signature;
        return;
      }
      const detail = await scheduleTransactionLookup(() =>
        fetchWalletTransactionWithRetry(
          (process.env.KEXIUM_BASE_URL || "https://kexium-wallet-tracker-test.onrender.com").replace(/\/$/, ""),
          address, signature
        )
      );
      const tx = detail.transaction;
      if (!tx || tx.failed) throw new Error("Transaction detail unavailable; will retry on a later signature.");
      const classified = eventList(row, tx);
      if (classified.buy && Array.isArray(row.alerts) && row.alerts.includes(3)) {
        for (const token of classified.incoming) {
          if (await isNewLaunch(token.mint)) {
            classified.events.push({ title: "New-launch purchase",
              body: row.wallet_name + " bought a token with a pool created in the last 24 hours." });
            break;
          }
        }
      }
      for (const event of classified.events) {
        const sent = await sendPush(row.subscription, {
          title: "KEXIUM · " + event.title, body: event.body, url: walletNotificationUrl(address, signature, event.title)
        });
        if (sent === "expired") {
          await db`UPDATE wallet_alert_subscriptions SET enabled = FALSE, updated_at = NOW()
            WHERE client_id = ${row.client_id} AND wallet_address = ${address}`;
          row.enabled = false;
        }
      }
      await db`UPDATE wallet_alert_subscriptions SET last_signature = ${signature},
        last_activity_at = ${Math.floor(Date.now() / 1000)}, updated_at = NOW()
        WHERE client_id = ${row.client_id} AND wallet_address = ${address}`;
      row.last_signature = signature;
      row.last_activity_at = Math.floor(Date.now() / 1000);
    } catch (error) {
      console.warn("KEXIUM real-time wallet alert failed:", error?.message || error);
    } finally {
      processing.delete(key);
    }
  }

  async function refreshWalletSubscriptions() {
    try {
      await ready();
      const rows = await db`SELECT client_id, wallet_address, wallet_name, alerts, subscription,
        last_signature, last_activity_at, inactivity_notified_at, enabled
        FROM wallet_alert_subscriptions WHERE enabled = TRUE ORDER BY updated_at DESC LIMIT 100`;
      rowsByAddress.clear();
      for (const row of rows) {
        rowsByAddress.set(row.wallet_address, row);
        subscribe(row.wallet_address);
      }
    } catch (error) {
      console.warn("KEXIUM wallet WebSocket subscription refresh failed:", error?.message || error);
    }
  }

  function connect() {
    if (stopped) return;
    try {
      socket = new WebSocket(wsUrl);
      socket.addEventListener("open", () => {
        reconnectDelay = 2000;
        console.info("KEXIUM wallet WebSocket connected to Solana RPC.");
        subscriptions.clear();
        void refreshWalletSubscriptions();
      });
      socket.addEventListener("message", event => {
        try {
          const message = JSON.parse(String(event.data));
          if (message.id && pending.has(message.id)) {
            const address = pending.get(message.id);
            pending.delete(message.id);
            if (message.result != null) {
              subscriptions.set(address, message.result);
              console.info("KEXIUM wallet WebSocket subscribed", { wallet: address.slice(0, 6) + "…" });
            } else {
              console.warn("KEXIUM wallet WebSocket subscription rejected:", message.error?.message || "Unknown RPC error");
            }
            return;
          }
          if (message.method !== "logsNotification") return;
          const result = message.params?.result;
          const signature = result?.value?.signature;
          const subscriptionId = message.params?.subscription;
          const address = [...subscriptions.entries()].find(([, id]) => id === subscriptionId)?.[0];
          if (address && typeof signature === "string" && SIGNATURE.test(signature)) {
            void handleSignature(address, signature, Boolean(result?.value?.err));
          }
        } catch (error) {
          console.warn("KEXIUM wallet WebSocket message could not be parsed:", error?.message || error);
        }
      });
      socket.addEventListener("error", () => {
        try { socket?.close(); } catch {}
      });
      socket.addEventListener("close", () => {
        subscriptions.clear();
        pending.clear();
        if (stopped) return;
        clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(connect, reconnectDelay);
        reconnectDelay = Math.min(30000, reconnectDelay * 2);
      });
    } catch (error) {
      console.warn("KEXIUM wallet WebSocket connection failed:", error?.message || error);
      reconnectTimer = setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(30000, reconnectDelay * 2);
    }
  }

  void connect();
  refreshTimer = setInterval(() => { void refreshWalletSubscriptions(); }, 30000);
  refreshTimer.unref?.();
  return () => {
    stopped = true;
    clearTimeout(reconnectTimer);
    clearInterval(refreshTimer);
    try { socket?.close(); } catch {}
  };
}

export default async function walletAlerts(req, res) {
  try {
    if (req.method === "GET" && req.query?.vapid === "1") {
      const key = process.env.WALLET_ALERTS_VAPID_PUBLIC_KEY;
      if (!key) return json(res, 503, { ok: false, error: "Push delivery is not configured yet." });
      return json(res, 200, { ok: true, publicKey: key });
    }
    if (req.method === "POST") {
      const body = req.body || {};
      if (body.action === "sync") {
        const result = await syncSubscriptions(body);
        return json(res, result.status, result.data);
      }
      if (body.action === "test") {
        if (!validClientId(body.clientId)) return json(res, 400, { ok: false, error: "Invalid client ID." });
        await ready();
        const rows = await db`SELECT subscription FROM wallet_alert_subscriptions
          WHERE client_id = ${body.clientId} AND enabled = TRUE`;
        let sent = 0;
        for (const row of rows) if (await sendPush(row.subscription, {
          title: "KEXIUM · Test notification",
          body: "Push delivery is connected. You can receive wallet alerts while KEXIUM is closed.",
          url: "/wallet-tracker.html"
        }) === true) sent++;
        return json(res, 200, { ok: true, sent });
      }
      return json(res, 400, { ok: false, error: "Unknown wallet alert action." });
    }
    if (req.method === "GET" && req.query?.monitor === "1") {
      const expected = process.env.WALLET_SNAPSHOT_CRON_TOKEN;
      const supplied = String(req.headers?.authorization || "").replace(/^Bearer\s+/i, "");
      if (!expected || supplied !== expected) return json(res, 401, { ok: false, error: "Unauthorized." });
      const result = await monitor();
      return json(res, 200, result);
    }
    return json(res, 405, { ok: false, error: "Method not allowed." });
  } catch (error) {
    console.error("KEXIUM wallet alert service failed:", error?.stack || error?.message || error);
    return json(res, 500, { ok: false, error: String(error?.message || "Wallet alert service failed").slice(0, 180) });
  }
}
