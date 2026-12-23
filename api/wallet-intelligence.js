import { neon } from "@neondatabase/serverless";

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const RPC = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
const TOKEN_PROGRAMS = [
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
];

// Keep slow upstream providers from creating an unbounded burst of outbound
// requests on the small Render instance.
const RPC_TIMEOUT_MS = 12000;
// Keep the first screen fast: the summary endpoint only requests balance + signatures.
// Enrichment is deliberately bounded and runs after the summary is already visible.
const DETAIL_LIMIT = 7;
const DETAIL_CONCURRENCY = 1;
const PRICE_CONCURRENCY = 3;
const PRICE_FALLBACK_LIMIT = 50;
const CACHE_TTL_MS = 60_000;
const SUMMARY_CACHE_TTL_MS = 10_000;
const CACHE_MAX_ENTRIES = 100;
const responseCache = new Map();
const inFlight = new Map();
const summaryCache = new Map();
const summaryInFlight = new Map();
const pnlCache = new Map();
const pnlSyncRequested = new Map();
let snapshotDb = null;
let snapshotCollectorRunning = false;
function getSnapshotDb() {
  if (!process.env.WALLET_SNAPSHOT_DATABASE_URL) return null;
  if (!snapshotDb) snapshotDb = neon(process.env.WALLET_SNAPSHOT_DATABASE_URL);
  return snapshotDb;
}
async function coinStatsRequest(path, options = {}) {
  const key = process.env.COINSTATS_API_KEY;
  if (!key) throw new Error("CoinStats API key is not configured on the test service.");
  const response = await fetch("https://api.coinstats.app/v1" + path, {
    ...options, headers: { accept: "application/json", "X-API-KEY": key, ...(options.headers || {}) },
    signal: AbortSignal.timeout(15000)
  });
  let payload = {};
  try { payload = await response.json(); } catch { payload = {}; }
  return { response, payload };
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function runWorker() {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runWorker));
  return results;
}

async function rpc(method, params) {
  const response = await fetch(RPC, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS)
  });
  if (!response.ok) throw new Error("Solana RPC HTTP " + response.status);
  const payload = await response.json();
  if (payload.error) throw new Error(payload.error.message || "Solana RPC error");
  return payload.result;
}
function errorText(reason) {
  return String(reason?.message || reason || "Provider unavailable").slice(0, 180);
}
async function pricesFor(mints) {
  const output = new Map();
  const unique = [...new Set(mints)];
  // Jupiter Price API V3 provides a single batched lookup for up to 50 mints.
  // Keyless access is rate-limited; DexScreener remains the fallback.
  for (let offset = 0; offset < unique.length; offset += 50) {
    const batch = unique.slice(offset, offset + 50);
    try {
      const response = await fetch("https://api.jup.ag/price/v3?ids=" + encodeURIComponent(batch.join(",")), {
        headers: { accept: "application/json" }, signal: AbortSignal.timeout(6000)
      });
      if (response.ok) {
        const payload = await response.json();
        for (const [mint, quote] of Object.entries(payload || {})) {
          const priceUsd = Number(quote?.usdPrice);
          if (Number.isFinite(priceUsd) && priceUsd > 0) {
            output.set(mint, { priceUsd, liquidityUsd: Number(quote?.liquidity || 0),
              source: "Jupiter", observedAt: new Date().toISOString() });
          }
        }
      }
    } catch { /* Try DexScreener for any token Jupiter does not price. */ }
  }
  // Enrich holdings with Jupiter token metadata and its independent market estimate.
  // Price V3 intentionally omits assets that fail its reliability heuristics; Tokens V2
  // can still provide a name, symbol, icon and (when available) a USD price.
  const metadata = new Map();
  for (let offset = 0; offset < unique.length; offset += 100) {
    const batch = unique.slice(offset, offset + 100);
    try {
      const response = await fetch("https://api.jup.ag/tokens/v2/search?query=" + encodeURIComponent(batch.join(",")), {
        headers: { accept: "application/json" }, signal: AbortSignal.timeout(6000)
      });
      if (response.ok) {
        const tokens = await response.json();
        for (const token of Array.isArray(tokens) ? tokens : []) {
          if (!token?.id) continue;
          metadata.set(token.id, { name: token.name || null, symbol: token.symbol || null,
            icon: token.icon || null, decimals: Number.isFinite(Number(token.decimals)) ? Number(token.decimals) : null,
            isVerified: token.isVerified === true });
          const priceUsd = Number(token.usdPrice);
          if (!output.has(token.id) && Number.isFinite(priceUsd) && priceUsd > 0) {
            output.set(token.id, { priceUsd, liquidityUsd: Number(token.liquidity || 0),
              source: "Jupiter Tokens", observedAt: new Date().toISOString() });
          }
        }
      }
    } catch { /* Metadata is supplementary; keep other quote providers available. */ }
  }
  const missing = unique.filter(mint => !output.has(mint));
  // Do not fan out hundreds/thousands of per-token DexScreener calls for large wallets.
  // Jupiter is queried in batches above; cap the secondary fallback to a small sample.
  const fallbackMints = missing.slice(0, PRICE_FALLBACK_LIMIT);
  await mapLimit(fallbackMints, PRICE_CONCURRENCY, async mint => {
    try {
      const response = await fetch("https://api.dexscreener.com/token-pairs/v1/solana/" + encodeURIComponent(mint), {
        headers: { accept: "application/json" }, signal: AbortSignal.timeout(6000)
      });
      if (!response.ok) return;
      const pairs = await response.json();
      if (!Array.isArray(pairs)) return;
      const pair = pairs.filter(p => p?.chainId === "solana" && Number(p?.priceUsd) > 0)
        .sort((a,b) => Number(b?.liquidity?.usd || 0) - Number(a?.liquidity?.usd || 0))[0];
      if (pair) output.set(mint, {
        priceUsd: Number(pair.priceUsd), liquidityUsd: Number(pair.liquidity?.usd || 0),
        pairAddress: pair.pairAddress || null, dexId: pair.dexId || null,
        source: "DexScreener", observedAt: new Date().toISOString()
      });
    } catch { /* Keep missing/illiquid assets unpriced. */ }
  });
  for (const [mint, details] of metadata) {
    const existing = output.get(mint) || {};
    output.set(mint, { ...existing, ...details });
  }
  return output;
}
function ownerTokenDeltas(tx, owner) {
  const pre = new Map(), post = new Map();
  for (const row of tx?.meta?.preTokenBalances || []) if (row.owner === owner)
    pre.set(row.mint, (pre.get(row.mint) || 0) + Number(row.uiTokenAmount?.uiAmountString || 0));
  for (const row of tx?.meta?.postTokenBalances || []) if (row.owner === owner)
    post.set(row.mint, (post.get(row.mint) || 0) + Number(row.uiTokenAmount?.uiAmountString || 0));
  return [...new Set([...pre.keys(), ...post.keys()])].map(mint => ({
    mint, amountDelta: (post.get(mint) || 0) - (pre.get(mint) || 0)
  })).filter(x => Number.isFinite(x.amountDelta) && Math.abs(x.amountDelta) > 0);
}

async function buildWalletSummary(address) {
  const [balanceResult, signatureResult] = await Promise.all([
    rpc("getBalance", [address, { commitment: "confirmed" }])
      .then(value => ({ status: "ok", value })).catch(error => ({ status: "error", error: errorText(error) })),
    rpc("getSignaturesForAddress", [address, { limit: 1000, commitment: "confirmed" }])
      .then(value => ({ status: "ok", value })).catch(error => ({ status: "error", error: errorText(error) }))
  ]);
  const signatures = signatureResult.status === "ok" && Array.isArray(signatureResult.value)
    ? signatureResult.value : [];
  if (balanceResult.status !== "ok" && signatureResult.status !== "ok") {
    const error = new Error("Wallet data providers are temporarily unavailable. Please retry.");
    error.statusCode = 502;
    error.payload = { error: error.message, sourceStatus: {
      balance: { ok: false, error: balanceResult.error || null },
      signatures: { ok: false, error: signatureResult.error || null }
    }};
    throw error;
  }
  return {
    ok: true, summaryOnly: true, address, network: "mainnet-beta", readOnly: true,
    sol: balanceResult.status === "ok" ? Number(balanceResult.value?.value || 0) / 1e9 : null,
    solPriceUsd: null, signatures, tokenAccountCount: null, positions: [], transactions: [],
    sourceStatus: {
      balance: { ok: balanceResult.status === "ok", error: balanceResult.error || null },
      signatures: { ok: signatureResult.status === "ok", error: signatureResult.error || null },
      tokenAccounts: { ok: false, pending: true },
      transactionDetails: { ok: false, pending: true, requested: 0, parsed: 0 },
      pricing: { ok: false, pending: true }
    },
    pricing: { historical: false, pending: true },
    history: { provider: "Solana JSON-RPC", signaturesLoaded: signatures.length,
      requested: 0, parsed: 0, detailCoverage: 0, complete: signatures.length < 1000 },
    generatedAt: new Date().toISOString()
  };
}

async function buildWalletResponse(address) {
  const [balanceResult, signatureResult, ...tokenResults] = await Promise.all([
    rpc("getBalance", [address, { commitment: "confirmed" }]).then(value => ({ status: "ok", value }))
      .catch(error => ({ status: "error", error: errorText(error) })),
    rpc("getSignaturesForAddress", [address, { limit: 1000, commitment: "confirmed" }]).then(value => ({ status: "ok", value }))
      .catch(error => ({ status: "error", error: errorText(error) })),
    ...TOKEN_PROGRAMS.map(programId => rpc("getTokenAccountsByOwner", [
      address, { programId }, { encoding: "jsonParsed", commitment: "confirmed" }
    ]).then(value => ({ status: "ok", value })).catch(error => ({ status: "error", error: errorText(error) })))
  ]);

  const signatures = signatureResult.status === "ok" && Array.isArray(signatureResult.value)
    ? signatureResult.value : [];
  const successfulTokenResults = tokenResults.filter(result => result.status === "ok");
  const tokenAccounts = successfulTokenResults.flatMap(result => result.value?.value || []);
  const holdings = new Map();
  for (const account of tokenAccounts) {
    const info = account?.account?.data?.parsed?.info;
    const mint = info?.mint, amount = Number(info?.tokenAmount?.uiAmountString || 0);
    if (!mint || !Number.isFinite(amount) || amount <= 0) continue;
    holdings.set(mint, (holdings.get(mint) || 0) + amount);
  }

  const WSOL = "So11111111111111111111111111111111111111112";
  const mints = [...holdings.keys()];
  const prices = await pricesFor([...mints, WSOL]);
  const positions = mints.map(mint => {
    const amount = holdings.get(mint), quote = prices.get(mint) || null;
    const spotValueUsd = quote?.priceUsd ? amount * quote.priceUsd : null;
    // A spot quote alone can exaggerate the value of a large or illiquid token
    // position. Keep it visible as a mark, but only include positions with
    // observed pool depth in the conservative portfolio estimate.
    const liquidityUsd = Number(quote?.liquidityUsd || 0);
    const estimatedExitValueUsd = spotValueUsd != null && liquidityUsd > 0
      ? Math.min(spotValueUsd, liquidityUsd * 0.25) : null;
    const valuationConfidence = liquidityUsd >= 100000 ? "high" :
      liquidityUsd >= 10000 ? "medium" : liquidityUsd > 0 ? "low" : "unverified";
    return { mint, amount, priceUsd: quote?.priceUsd ?? null,
      valueUsd: spotValueUsd, spotValueUsd, estimatedExitValueUsd,
      liquidityUsd: quote?.liquidityUsd ?? null, valuationConfidence,
      pairAddress: quote?.pairAddress ?? null, dexId: quote?.dexId ?? null,
      priceSource: quote?.source ?? null, tokenName: quote?.name ?? null,
      tokenSymbol: quote?.symbol ?? null, tokenIcon: quote?.icon ?? null,
      tokenDecimals: quote?.decimals ?? null, isVerified: quote?.isVerified ?? false };
  }).sort((a,b) => (b.estimatedExitValueUsd || b.spotValueUsd || 0) -
    (a.estimatedExitValueUsd || a.spotValueUsd || 0));

  // Parse a bounded sample of recent transaction details. Fetch sequentially
  // and retry rate limits with backoff to favour reliable coverage over bursts.
  const detailSignatures = signatures.slice(0, DETAIL_LIMIT);
  const transactions = (await mapLimit(detailSignatures, DETAIL_CONCURRENCY, async signature => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const tx = await rpc("getTransaction", [signature.signature, {
          commitment: "confirmed", encoding: "jsonParsed", maxSupportedTransactionVersion: 0
        }]);
        if (!tx?.meta) return null;
        const keys = tx.transaction?.message?.accountKeys || [];
        const ownerIndex = keys.findIndex(key => (typeof key === "string" ? key : key.pubkey) === address);
        const preLamports = ownerIndex >= 0 ? Number(tx.meta.preBalances?.[ownerIndex] || 0) : 0;
        const postLamports = ownerIndex >= 0 ? Number(tx.meta.postBalances?.[ownerIndex] || 0) : 0;
        const tokenDeltas = ownerTokenDeltas(tx, address);
        const incoming = tokenDeltas.some(delta => delta.amountDelta > 0);
        const outgoing = tokenDeltas.some(delta => delta.amountDelta < 0);
        const solDelta = (postLamports - preLamports + Number(tx.meta.fee || 0)) / 1e9;
        const type = tx.meta.err ? "failed" : incoming && outgoing ? "swap" :
          incoming ? "received" : outgoing ? "sent" : solDelta > 0 ? "sol-received" :
          solDelta < 0 ? "sol-sent" : "program";
        return { signature: signature.signature, slot: signature.slot,
          blockTime: tx.blockTime ?? signature.blockTime ?? null,
          failed: !!tx.meta.err, type, solDelta,
          feeSol: Number(tx.meta.fee || 0) / 1e9, tokenDeltas };
      } catch (error) {
        const message = errorText(error);
        if (/429|too many requests|rate limit/i.test(message) && attempt < 1) {
          await new Promise(resolve => setTimeout(resolve, 1200));
          continue;
        }
        console.warn("KEXIUM wallet transaction detail failed:", message);
        return null;
      }
    }
    return null;
  })).filter(tx => tx && typeof tx.signature === "string");
  const balanceOk = balanceResult.status === "ok";
  const signaturesOk = signatureResult.status === "ok";
  const tokenProgramsOk = successfulTokenResults.length > 0;
  const anyCoreSourceOk = balanceOk || signaturesOk || tokenProgramsOk;
  const sourceStatus = {
    balance: { ok: balanceOk, error: balanceResult.error || null },
    signatures: { ok: signaturesOk, error: signatureResult.error || null },
    tokenAccounts: { ok: tokenProgramsOk, successfulPrograms: successfulTokenResults.length,
      totalPrograms: TOKEN_PROGRAMS.length, errors: tokenResults.filter(x => x.status === "error").map(x => x.error) },
    transactionDetails: { ok: signaturesOk && transactions.length > 0, requested: detailSignatures.length, parsed: transactions.length },
    pricing: { ok: prices.size > 0, provider: "Jupiter Price API V3 + DexScreener fallback" }
  };
  if (!anyCoreSourceOk) {
    const error = new Error("Solana data providers are temporarily unavailable. Your wallet is saved; please retry.");
    error.statusCode = 502;
    error.payload = { error: error.message, sourceStatus };
    throw error;
  }
  return {
    ok: true, address, network: "mainnet-beta", readOnly: true,
    sol: balanceOk ? Number(balanceResult.value?.value || 0) / 1e9 : null,
    solPriceUsd: prices.get(WSOL)?.priceUsd ?? null,
    signatures, tokenAccountCount: tokenProgramsOk ? tokenAccounts.length : null,
    positions, transactions, sourceStatus,
    pricing: { provider: "Jupiter Price API V3 with DexScreener fallback",
      type: "current spot quotes plus observed pool depth", historical: false,
      unpricedMints: positions.filter(p => p.priceUsd == null).length,
      positionsWithoutLiquidityDepth: positions.filter(p => p.estimatedExitValueUsd == null).length },
    history: { provider: "Solana JSON-RPC", signaturesLoaded: signatures.length, requested: detailSignatures.length,
      parsed: transactions.length, detailCoverage: detailSignatures.length ? transactions.length / detailSignatures.length : 0,
      complete: signatures.length < 1000 },
    generatedAt: new Date().toISOString()
  };
}


async function persistWalletSnapshot(data) {
  const db = getSnapshotDb();
  if (!db || !data?.address) return;
  try {
    if (data.sol == null || data.solPriceUsd == null) return;
    const solBalance = Number(data.sol), solPrice = Number(data.solPriceUsd);
    if (!Number.isFinite(solBalance) || !Number.isFinite(solPrice) || solPrice <= 0) return;
    const positions = Array.isArray(data.positions) ? data.positions : [];
    const priced = positions.filter(p => p.estimatedExitValueUsd != null &&
      Number.isFinite(Number(p.estimatedExitValueUsd)));
    const complete = data.sourceStatus?.tokenAccounts?.ok === true &&
      data.sourceStatus?.tokenAccounts?.successfulPrograms === data.sourceStatus?.tokenAccounts?.totalPrograms &&
      priced.length === positions.length;
    const solValue = solBalance * solPrice;
    const tokenValue = priced.reduce((sum, p) => sum + Number(p.estimatedExitValueUsd || 0), 0);
    const portfolioValue = solValue + tokenValue;
    if (!Number.isFinite(portfolioValue) || portfolioValue < 0) return;
    await db`INSERT INTO wallet_snapshot_registry (wallet_address, first_seen_at, last_seen_at)
      VALUES (${data.address}, NOW(), NOW())
      ON CONFLICT (wallet_address) DO UPDATE SET last_seen_at = NOW()`;
    const latest = await db`SELECT captured_at FROM wallet_pnl_snapshots
      WHERE wallet_address = ${data.address} ORDER BY captured_at DESC LIMIT 1`;
    if (latest.length && Date.now() - new Date(latest[0].captured_at).getTime() < 15 * 60 * 1000) return;
    await db`INSERT INTO wallet_pnl_snapshots
      (wallet_address, captured_at, sol_balance, sol_price_usd, sol_value_usd,
       token_value_usd, portfolio_value_usd, priced_token_count, unpriced_token_count,
       pricing_source, valuation_status, source_metadata)
      VALUES (${data.address}, NOW(), ${solBalance}, ${solPrice}, ${solValue},
       ${tokenValue}, ${portfolioValue}, ${priced.length}, ${positions.length - priced.length},
       'Jupiter Price API V3 + DexScreener', ${complete ? "complete" : "partial"},
       ${JSON.stringify({ tokenAccountsOk: data.sourceStatus?.tokenAccounts?.ok === true,
         pricedPositions: priced.length, totalPositions: positions.length })}::jsonb)`;
    console.info("KEXIUM wallet snapshot recorded:", { address: data.address, portfolioValue,
      valuationStatus: complete ? "complete" : "partial" });
  } catch (error) {
    console.warn("KEXIUM wallet snapshot write failed:", errorText(error));
  }
}

export default async function walletIntelligence(req, res) {
  res.setHeader("Cache-Control", "private, max-age=10, stale-while-revalidate=20");
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
  if (req.query?.collector === "1") {
    const expected = process.env.WALLET_SNAPSHOT_CRON_TOKEN;
    const supplied = String(req.headers?.authorization || "").replace(/^Bearer\s+/i, "");
    if (!expected || supplied !== expected) return res.status(401).json({ error: "Unauthorized" });
    const db = getSnapshotDb();
    if (!db) return res.status(503).json({ error: "Wallet snapshot database is not configured" });
    if (snapshotCollectorRunning) return res.status(202).json({ ok: true, status: "already_running" });
    snapshotCollectorRunning = true;
    void (async () => {
      try {
        const wallets = await db`SELECT wallet_address FROM wallet_snapshot_registry
          ORDER BY last_seen_at ASC LIMIT 10`;
        let processed = 0, failed = 0;
        for (const row of wallets) {
          try {
            const data = await buildWalletResponse(row.wallet_address);
            await persistWalletSnapshot(data);
            processed++;
          } catch (error) {
            failed++;
            console.warn("KEXIUM scheduled wallet snapshot failed:", {
              wallet: row.wallet_address, error: errorText(error)
            });
          }
          await new Promise(resolve => setTimeout(resolve, 1200));
        }
        console.info("KEXIUM scheduled wallet snapshot batch completed:", {
          wallets: wallets.length, processed, failed
        });
      } catch (error) {
        console.warn("KEXIUM scheduled wallet snapshot collection failed:", errorText(error));
      } finally {
        snapshotCollectorRunning = false;
      }
    })();
    return res.status(202).json({ ok: true, status: "started" });
  }

  const address = String(req.query?.address || "").trim();
  if (!BASE58.test(address)) return res.status(400).json({ error: "A valid Solana public address is required" });


  if (req.query?.pnl === "1") {
    const period = String(req.query?.period || "7D").toUpperCase();
    // Use CoinStats' documented rolling presets for daily history. Custom
    // ISO windows were accepted with HTTP 200 but returned empty result sets
    // for these Solana wallets, while the 24h preset populated correctly.
    const config = { "24H": { range: "24h", interval: "hourly" }, "7D": { range: "1w", interval: "daily" }, "30D": { range: "1m", interval: "daily" } }[period];
    if (!config) return res.status(400).json({ error: "Unsupported P&L period" });
    if (period !== "24H" && process.env.WALLET_SNAPSHOT_DATABASE_URL) {
      try {
        const db = getSnapshotDb();
        const days = period === "7D" ? 7 : 30;
        const rows = await db`SELECT captured_at, portfolio_value_usd
          FROM wallet_pnl_snapshots
          WHERE wallet_address = ${address}
            AND valuation_status = 'complete'
            AND captured_at >= NOW() - (${days} * INTERVAL '1 day')
          ORDER BY captured_at ASC LIMIT 500`;
        if (rows.length >= 2) {
          const baseline = Number(rows[0].portfolio_value_usd);
          if (Number.isFinite(baseline) && baseline > 0) {
            const points = rows.map(row => {
              const value = Number(row.portfolio_value_usd);
              const change = value - baseline;
              return { date: new Date(row.captured_at).toISOString(),
                profitLoss: change, profitLossPercent: change / baseline * 100,
                portfolioValue: value };
            });
            const data = { ok: true, pnlStatus: "ready", period, source: "KEXIUM",
              cashFlowAdjusted: false, points, pointCount: points.length,
              message: "KEXIUM snapshot-based portfolio change since the first complete snapshot in this period. External deposits and withdrawals are not yet adjusted." };
            return res.status(200).json(data);
          }
        }
        return res.status(200).json({ ok: true, pnlStatus: "collecting", period,
          source: "KEXIUM", cashFlowAdjusted: false, points: [],
          message: "KEXIUM is collecting verified portfolio snapshots for this wallet. A second complete snapshot is needed. Keep the wallet open or refresh it again after 15 minutes. This history starts when KEXIUM begins tracking; earlier P&L cannot be reconstructed." });
      } catch (error) {
        console.warn("KEXIUM snapshot history unavailable; falling back to CoinStats:", errorText(error));
      }
    }
    if (!process.env.COINSTATS_API_KEY) return res.status(503).json({ ok: false, pnlStatus: "unconfigured", error: "CoinStats API key is missing on the test service." });
    const cacheKey = address + ":" + period, cached = pnlCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return res.status(200).json(cached.data);
    try {
      const statusQuery = new URLSearchParams({ address, connectionId: "solana" });
      const status = await coinStatsRequest("/wallet/status?" + statusQuery.toString());
      if (status.response.status === 409) {
        const until = pnlSyncRequested.get(address) || 0;
        if (until <= Date.now()) {
          const sync = await coinStatsRequest("/wallet/transactions?" + statusQuery.toString(), { method: "PATCH" });
          if (!sync.response.ok) return res.status(502).json({ ok: false, pnlStatus: "error", error: sync.payload?.message || "CoinStats could not start wallet history indexing." });
          pnlSyncRequested.set(address, Date.now() + 15 * 60 * 1000);
        }
        return res.status(200).json({ ok: true, pnlStatus: "syncing", period, message: "CoinStats is indexing this wallet's transaction history." });
      }
      if (!status.response.ok) {
        console.warn("KEXIUM CoinStats wallet status rejected:", status.response.status, errorText(status.payload?.message || status.payload?.error));
        return res.status(502).json({ ok: false, pnlStatus: "error", providerStatus: status.response.status, error: status.payload?.message || status.payload?.error || ("CoinStats status request failed (" + status.response.status + ").") });
      }
      if (status.payload?.status === "error") return res.status(200).json({ ok: true, pnlStatus: "error", period, error: status.payload?.message || "CoinStats could not index this wallet." });
      if (status.payload?.status !== "synced") return res.status(200).json({ ok: true, pnlStatus: "syncing", period, message: "CoinStats is still indexing this wallet's transaction history." });
      const params = new URLSearchParams({ address, connectionId: "solana", interval: config.interval });
      params.set("range", config.range);
      const history = await coinStatsRequest("/wallet/pl/history?" + params.toString());
      if (history.response.status === 409) {
        const until = pnlSyncRequested.get(address) || 0;
        if (until <= Date.now()) {
          const sync = await coinStatsRequest("/wallet/transactions?" + statusQuery.toString(), { method: "PATCH" });
          if (sync.response.ok) pnlSyncRequested.set(address, Date.now() + 15 * 60 * 1000);
        }
        return res.status(200).json({ ok: true, pnlStatus: "syncing", period, message: "CoinStats is indexing this wallet's transaction history." });
      }
      if (!history.response.ok) {
        console.warn("KEXIUM CoinStats P&L history rejected:", history.response.status, errorText(history.payload?.message || history.payload?.error));
        return res.status(502).json({ ok: false, pnlStatus: "error", providerStatus: history.response.status, error: history.payload?.message || history.payload?.error || ("CoinStats P&L request failed (" + history.response.status + ").") });
      }
      const points = Array.isArray(history.payload?.result) ? history.payload.result : [];
      const data = { ok: true, pnlStatus: points.length ? "ready" : "empty", period, points, meta: history.payload?.meta || null,
        providerStatus: history.response.status, pointCount: points.length,
        message: points.length ? null : "CoinStats reports no historical P&L points for this wallet and selected period. The wallet may not have enough indexed history for this range." };
      console.info("KEXIUM CoinStats P&L history result:", { period, pointCount: points.length, providerStatus: history.response.status, meta: history.payload?.meta || null });
      pnlCache.set(cacheKey, { data, expiresAt: Date.now() + 60000 });
      return res.status(200).json(data);
    } catch (error) {
      console.warn("KEXIUM CoinStats P&L request failed:", errorText(error));
      return res.status(502).json({ ok: false, pnlStatus: "error", error: errorText(error) });
    }
  }

  const before = String(req.query?.before || "").trim();
  if (before) {
    if (before.length > 100 || !/^[1-9A-HJ-NP-Za-km-z]+$/.test(before)) {
      return res.status(400).json({ error: "A valid older-history cursor is required" });
    }
    try {
      const requestedLimit = Number(req.query?.limit || 250);
      const pageLimit = Number.isInteger(requestedLimit) ? Math.max(50, Math.min(250, requestedLimit)) : 250;
      let signatures = null;
      let lastError = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          signatures = await rpc("getSignaturesForAddress", [address, {
            limit: pageLimit, before, commitment: "confirmed"
          }]);
          lastError = null;
          break;
        } catch (error) {
          lastError = error;
          const message = errorText(error);
          if (!/429|too many requests|rate limit/i.test(message) || attempt === 3) break;
          await new Promise(resolve => setTimeout(resolve, 1200 * (attempt + 1)));
        }
      }
      if (lastError) throw lastError;
      const rows = Array.isArray(signatures) ? signatures : [];
      console.info("KEXIUM older wallet history page returned", {
        address, count: rows.length, pageLimit, hasMore: rows.length === pageLimit
      });
      return res.status(200).json({
        ok: true, address, signatures: rows,
        history: { pageSize: rows.length, hasMore: rows.length === pageLimit,
          nextBefore: rows.length ? rows[rows.length - 1].signature : null }
      });
    } catch (error) {
      console.warn("KEXIUM older wallet history request failed:", errorText(error));
      return res.status(502).json({ error: errorText(error) });
    }
  }

  if (req.query?.summary === "1") {
    const cachedSummary = summaryCache.get(address);
    if (cachedSummary && cachedSummary.expiresAt > Date.now()) {
      return res.status(200).json(cachedSummary.data);
    }
    if (summaryInFlight.has(address)) {
      try { return res.status(200).json(await summaryInFlight.get(address)); }
      catch (error) {
        return res.status(error.statusCode || 502).json(error.payload || { error: errorText(error) });
      }
    }
    const pendingSummary = buildWalletSummary(address);
    summaryInFlight.set(address, pendingSummary);
    try {
      const data = await pendingSummary;
      summaryCache.set(address, { data, expiresAt: Date.now() + SUMMARY_CACHE_TTL_MS });
      return res.status(200).json(data);
    } catch (error) {
      return res.status(error.statusCode || 502).json(error.payload || { error: errorText(error) });
    } finally {
      summaryInFlight.delete(address);
    }
  }

  const cached = responseCache.get(address);
  if (cached && cached.expiresAt > Date.now()) {
    responseCache.delete(address);
    responseCache.set(address, cached);
    return res.status(200).json(cached.data);
  }
  if (inFlight.has(address)) {
    try { return res.status(200).json(await inFlight.get(address)); }
    catch (error) {
      return res.status(error.statusCode || 502).json(error.payload || { error: errorText(error) });
    }
  }

  const pending = buildWalletResponse(address);
  inFlight.set(address, pending);
  try {
    const data = await pending;
    await persistWalletSnapshot(data);
    responseCache.set(address, { data, expiresAt: Date.now() + CACHE_TTL_MS });
    while (responseCache.size > CACHE_MAX_ENTRIES) responseCache.delete(responseCache.keys().next().value);
    return res.status(200).json(data);
  } catch (error) {
    console.error("KEXIUM wallet intelligence provider failure:", error?.payload?.sourceStatus || errorText(error));
    return res.status(error.statusCode || 502).json(error.payload || {
      error: "Wallet data service encountered an internal error. Please retry.",
      detail: errorText(error)
    });
  } finally {
    inFlight.delete(address);
  }
}
