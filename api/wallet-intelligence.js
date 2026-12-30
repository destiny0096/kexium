import { neon } from "@neondatabase/serverless";
import { decodeWalletSwap, calculateFifoLedger, historicalCandlePriceAt, SOL_MINT, STABLE_MINTS, ownerAssetDeltas } from "./wallet-pnl-ledger.js";
import { fetchMultiProviderSignaturePage, compareSignatureHistory } from "./wallet-history.js";

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SIGNATURE_BASE58 = /^[1-9A-HJ-NP-Za-km-z]{80,90}$/;

const TOKEN_PROGRAMS = [
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
];

// Keep slow upstream providers from creating an unbounded burst of outbound
// requests on the small Render instance.
const RPC_TIMEOUT_MS = 12000;
// Rotate across public Solana RPC endpoints when one provider rate-limits.
const RPC_ENDPOINTS = [...new Set([
  // Prefer the private QuickNode endpoint when configured. Its dedicated
  // rate limit avoids depending on shared public RPC capacity for P&L details.
  process.env.QUICKNODE_SOLANA_RPC_URL,
  // Prefer OnFinality's public Solana endpoint. The configured Chainstack
  // endpoint previously returned HTTP 403, so do not keep retrying a blocked host.
  process.env.ONFINALITY_SOLANA_RPC_URL,
  "https://solana.api.onfinality.io/public",
  ...(process.env.SOLANA_RPC_URLS || "").split(",").map(value => value.trim()).filter(Boolean),
  process.env.SOLANA_RPC_URL,
  "https://public-solana-mainnet.rpcnode.dev",
  "https://solana-rpc.publicnode.com",
  "https://api.mainnet-beta.solana.com",
  "https://api.mainnet.solana.com"
].filter(Boolean))];
const rpcCooldownUntil = new Map();
const rpcResultCache = new Map();
const rpcInFlight = new Map();
const RPC_TRANSACTION_CACHE_TTL_MS = 15 * 60 * 1000;
// Keep the first screen fast: the summary endpoint only requests balance + signatures.
// Enrichment is deliberately bounded and runs after the summary is already visible.
const DETAIL_LIMIT = 5;
const DETAIL_CONCURRENCY = 2;
const PRICE_CONCURRENCY = 3;
const PRICE_FALLBACK_LIMIT = 50;
// Hold market quotes steady so repeated wallet visits do not create valuation jumps.
const PRICE_QUOTE_CACHE_TTL_MS = 5 * 60 * 1000;
const PRICE_MISS_CACHE_TTL_MS = 60 * 1000;
const priceQuoteCache = new Map();
const CACHE_TTL_MS = 60_000;
const SUMMARY_CACHE_TTL_MS = 10_000;
const CACHE_MAX_ENTRIES = 100;
const responseCache = new Map();
const inFlight = new Map();
const summaryCache = new Map();
const summaryInFlight = new Map();
const pnlCache = new Map();
const pnlSyncRequested = new Map();
const pnlSyncPendingUntil = new Map();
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

async function solscanRequest(path, params = {}) {
  const key = process.env.SOLSCAN_API_KEY;
  if (!key) throw new Error("Solscan API key is not configured.");
  const url = new URL("https://pro-api.solscan.io/v2.0/" + path);
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(name, String(value));
  }
  const response = await fetch(url, {
    headers: { accept: "application/json", token: key },
    signal: AbortSignal.timeout(12000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.success === false) {
    const message = payload?.errors?.message || payload?.message || ("Solscan HTTP " + response.status);
    throw new Error(message);
  }
  return payload.data;
}
async function solscanRpcFallback(method, params) {
  if (!process.env.SOLSCAN_API_KEY) throw new Error("Solscan fallback is not configured.");
  if (method === "getBalance") {
    const data = await solscanRequest("account/detail", { address: params[0] });
    if (!data || !Number.isFinite(Number(data.lamports))) throw new Error("Solscan did not return the wallet SOL balance.");
    return { context: { slot: null }, value: Number(data.lamports) };
  }
  if (method === "getSignaturesForAddress") {
    const config = params[1] || {};
    const data = await solscanRequest("account/transactions", {
      address: params[0], limit: Math.min(40, Math.max(10, Number(config.limit) || 40)),
      before: config.before || undefined
    });
    return (Array.isArray(data) ? data : []).map(row => ({
      signature: row.tx_hash, slot: row.slot, blockTime: row.block_time,
      err: String(row.status || "").toLowerCase() === "success" ? null : { err: "Transaction failed" },
      memo: null, confirmationStatus: "confirmed"
    })).filter(row => typeof row.signature === "string");
  }
  if (method === "getTransaction") {
    const signature = params[0];
    const data = await solscanRequest("transaction/detail", { tx: signature });
    if (!data || !Array.isArray(data.sol_bal_change)) throw new Error("Solscan returned no parsed transaction detail.");
    const addresses = [...new Set(data.sol_bal_change.map(row => row.address).filter(Boolean))];
    const preBalances = [], postBalances = [];
    for (const address of addresses) {
      const row = data.sol_bal_change.find(item => item.address === address);
      preBalances.push(Number(row?.pre_balance || 0));
      postBalances.push(Number(row?.post_balance || 0));
    }
    const tokenRows = Array.isArray(data.token_bal_change) ? data.token_bal_change : [];
    const owners = new Map();
    for (const row of tokenRows) {
      const key = row.token_address + ":" + (row.owner || row.address || "");
      const entry = owners.get(key) || { mint: row.token_address, owner: row.owner || null,
        decimals: Number(row.decimals || 0), pre: 0, post: 0 };
      entry.pre = Number(row.pre_balance || 0);
      entry.post = Number(row.post_balance || 0);
      owners.set(key, entry);
    }
    const balances = [...owners.values()].map(row => ({
      mint: row.mint, owner: row.owner,
      uiTokenAmount: {
        uiAmountString: String(row.pre / Math.pow(10, row.decimals)),
        decimals: row.decimals
      }
    }));
    const postTokenBalances = [...owners.values()].map(row => ({
      mint: row.mint, owner: row.owner,
      uiTokenAmount: {
        uiAmountString: String(row.post / Math.pow(10, row.decimals)),
        decimals: row.decimals
      }
    }));
    return {
      slot: data.block_id, blockTime: data.block_time,
      transaction: { message: { accountKeys: addresses } },
      meta: {
        err: Number(data.status) === 1 ? null : { err: "Transaction failed" },
        fee: Number(data.fee || 0), preBalances, postBalances,
        preTokenBalances: balances, postTokenBalances
      }
    };
  }
  if (method === "getTokenAccountsByOwner") {
    // Solscan indexes all SPL token accounts together; only query it for the
    // original SPL Token program to avoid duplicating Token-2022 balances.
    if (params[1]?.programId === TOKEN_PROGRAMS[1]) return { value: [] };
    const rows = await solscanRequest("account/token-accounts", {
      address: params[0], type: "token", page: 1, page_size: 40, hide_zero: true
    });
    const value = (Array.isArray(rows) ? rows : []).map(row => {
      const decimals = Number(row.token_decimals || 0);
      const amount = Number(row.amount_str ?? row.amount ?? 0);
      return { account: { data: { parsed: { info: {
        mint: row.token_address,
        tokenAmount: { uiAmountString: String(amount / Math.pow(10, decimals)), decimals }
      }}}}};
    });
    return { value };
  }
  throw new Error("No Solscan fallback is available for " + method + ".");
}
async function rpcUncached(method, params, allowCooldownRetry = true) {
  let lastError = null;
  const attempts = [];
  let earliestCooldownMs = Infinity;
  const now = Date.now();
  const ordered = [...RPC_ENDPOINTS].sort((a, b) =>
    (rpcCooldownUntil.get(a) || 0) - (rpcCooldownUntil.get(b) || 0));
  for (const endpoint of ordered) {
    const host = (() => { try { return new URL(endpoint).host; } catch { return "configured-rpc"; } })();
    const cooldownUntil = rpcCooldownUntil.get(endpoint) || 0;
    if (cooldownUntil > Date.now()) {
      const waitMs = cooldownUntil - Date.now();
      earliestCooldownMs = Math.min(earliestCooldownMs, waitMs);
      attempts.push({ host, outcome: "cooldown", waitMs });
      continue;
    }
    const startedAt = Date.now();
    try {
      const response = await fetch(endpoint, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(RPC_TIMEOUT_MS)
      });
      const elapsedMs = Date.now() - startedAt;
      if (!response.ok) {
        lastError = new Error("Solana RPC HTTP " + response.status);
        attempts.push({ host, outcome: "http_error", status: response.status, elapsedMs });
        const retryAfter = Number(response.headers.get("retry-after"));
        const cooldownMs = response.status === 429 ? Math.max(90000, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 0) : response.status === 403 || response.status === 401 ? 10 * 60 * 1000 : 15000;
        rpcCooldownUntil.set(endpoint, Date.now() + cooldownMs);
        continue;
      }
      const payload = await response.json();
      if (payload.error) {
        lastError = new Error(payload.error.message || "Solana RPC error");
        const rateLimited = /429|rate.?limit|too many requests/i.test(errorText(lastError));
        attempts.push({ host, outcome: "rpc_error", code: payload.error.code ?? null,
          message: errorText(lastError), elapsedMs });
        rpcCooldownUntil.set(endpoint, Date.now() + (rateLimited ? 90000 : 15000));
        continue;
      }
      rpcCooldownUntil.delete(endpoint);
      if (elapsedMs >= 2500) console.info("KEXIUM slow Solana RPC response:", JSON.stringify({ method, host, elapsedMs }));
      return payload.result;
    } catch (error) {
      lastError = error;
      const rateLimited = /429|rate.?limit|too many requests/i.test(errorText(error));
      attempts.push({ host, outcome: "request_error", error: errorText(error), elapsedMs: Date.now() - startedAt });
      rpcCooldownUntil.set(endpoint, Date.now() + (rateLimited ? 90000 : 15000));
      continue;
    }
  }
  if (allowCooldownRetry && earliestCooldownMs <= 20000) {
    console.info("KEXIUM waiting briefly for Solana RPC cooldown:", JSON.stringify({ method, waitMs:earliestCooldownMs }));
    await new Promise(resolve => setTimeout(resolve, earliestCooldownMs + 100));
    return rpcUncached(method, params, false);
  }
  // Solscan transaction/detail is not available on the configured key tier.
  // Do not spend another request on a known-unauthorized endpoint.
  if (method === "getTransaction") {
    console.warn("KEXIUM transaction detail unavailable from free RPC endpoints:", JSON.stringify({ method, attempts }));
    throw lastError || new Error("Transaction details are temporarily unavailable from free RPC providers.");
  }
  console.warn("KEXIUM Solana RPC providers exhausted; trying indexed Solscan fallback:", JSON.stringify({ method, attempts }));
  try {
    const fallback = await solscanRpcFallback(method, params);
    console.info("KEXIUM Solscan fallback succeeded:", method);
    return fallback;
  } catch (fallbackError) {
    console.warn("KEXIUM Solscan fallback failed:", method, errorText(fallbackError));
    throw lastError || fallbackError;
  }
}

async function rpc(method, params) {
  if (method !== "getTransaction") return rpcUncached(method, params);
  const signature = String(params?.[0] || "");
  if (!signature) return rpcUncached(method, params);
  const now = Date.now();
  const cached = rpcResultCache.get(signature);
  if (cached && cached.expiresAt > now) return cached.value;
  if (cached) rpcResultCache.delete(signature);
  if (rpcInFlight.has(signature)) return rpcInFlight.get(signature);
  const pending = rpcUncached(method, params).then(value => {
    rpcResultCache.set(signature, { value, expiresAt: Date.now() + RPC_TRANSACTION_CACHE_TTL_MS });
    while (rpcResultCache.size > 500) rpcResultCache.delete(rpcResultCache.keys().next().value);
    return value;
  }).finally(() => rpcInFlight.delete(signature));
  rpcInFlight.set(signature, pending);
  return pending;
}
function errorText(reason) {
  return String(reason?.message || reason || "Provider unavailable").slice(0, 180);
}
async function pricesFor(mints) {
  const output = new Map();
  const unique = [...new Set(mints)];
  const now = Date.now();
  const toFetch = [];
  for (const mint of unique) {
    const cached = priceQuoteCache.get(mint);
    if (cached && cached.expiresAt > now) {
      if (cached.quote) output.set(mint, cached.quote);
    } else toFetch.push(mint);
  }
  // Price and liquidity quotes stay fixed for five minutes. Balances still refresh from chain.
  // Jupiter Price API V3 provides a single batched lookup for up to 50 mints.
  // Keyless access is rate-limited; DexScreener remains the fallback.
  for (let offset = 0; offset < toFetch.length; offset += 50) {
    const batch = toFetch.slice(offset, offset + 50);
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
  for (let offset = 0; offset < toFetch.length; offset += 100) {
    const batch = toFetch.slice(offset, offset + 100);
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
  const missing = toFetch.filter(mint => !output.has(mint));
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
    } catch { /* Try the independent GeckoTerminal pool index next. */ }
  });
  // GeckoTerminal can expose pools for newer and thinly traded Solana tokens
  // that are not yet returned by Jupiter or DexScreener. Keep this fallback
  // tightly bounded so wallet refreshes do not create a burst of public API calls.
  const geckoFallbackMints = fallbackMints.filter(mint => !output.has(mint)).slice(0, 20);
  await mapLimit(geckoFallbackMints, 2, async mint => {
    try {
      const response = await fetch(
        "https://api.geckoterminal.com/api/v2/networks/solana/tokens/" + encodeURIComponent(mint) + "/pools?page=1",
        { headers: { accept: "application/json;version=20230302" }, signal: AbortSignal.timeout(7000) }
      );
      if (!response.ok) return;
      const payload = await response.json();
      const pools = Array.isArray(payload?.data) ? payload.data : [];
      const candidates = pools.map(pool => {
        const attrs = pool?.attributes || {};
        const relationships = pool?.relationships || {};
        const baseId = String(relationships.base_token?.data?.id || "");
        const isBase = baseId.endsWith("_" + mint) || baseId === mint;
        const priceUsd = Number(isBase ? attrs.base_token_price_usd : attrs.quote_token_price_usd);
        const liquidityUsd = Number(attrs.reserve_in_usd || 0);
        return { priceUsd, liquidityUsd, pairAddress: attrs.address || null };
      }).filter(pool => Number.isFinite(pool.priceUsd) && pool.priceUsd > 0 &&
        Number.isFinite(pool.liquidityUsd) && pool.liquidityUsd > 0)
        .sort((a, b) => b.liquidityUsd - a.liquidityUsd);
      const best = candidates[0];
      if (best) output.set(mint, {
        ...best, dexId: "GeckoTerminal", source: "GeckoTerminal",
        observedAt: new Date().toISOString()
      });
    } catch { /* Keep the token unpriced when no verifiable pool quote exists. */ }
  });
  for (const [mint, details] of metadata) {
    const existing = output.get(mint) || {};
    output.set(mint, { ...existing, ...details });
  }
  for (const mint of toFetch) {
    const quote = output.get(mint) || null;
    priceQuoteCache.set(mint, {
      quote,
      expiresAt: Date.now() + (quote ? PRICE_QUOTE_CACHE_TTL_MS : PRICE_MISS_CACHE_TTL_MS)
    });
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
    mint,
    preAmount: pre.get(mint) || 0,
    postAmount: post.get(mint) || 0,
    amountDelta: (post.get(mint) || 0) - (pre.get(mint) || 0)
  })).filter(x => Number.isFinite(x.amountDelta) && Math.abs(x.amountDelta) > 0);
}

async function fetchWalletTransactionDetails(address, signature, fallbackSlot = null, fallbackBlockTime = null) {
  const tx = await rpc("getTransaction", [signature, {
    commitment: "confirmed", encoding: "jsonParsed", maxSupportedTransactionVersion: 1
  }]);
  if (!tx?.meta) return null;
  const keys = tx.transaction?.message?.accountKeys || [];
  const ownerIndex = keys.findIndex(key =>
    (typeof key === "string" ? key : key?.pubkey) === address);
  // Do not return a transaction unless the requested wallet is actually involved.
  if (ownerIndex < 0) return null;
  const preLamports = Number(tx.meta.preBalances?.[ownerIndex] || 0);
  const postLamports = Number(tx.meta.postBalances?.[ownerIndex] || 0);
  const tokenDeltas = ownerTokenDeltas(tx, address);
  const incoming = tokenDeltas.some(delta => delta.amountDelta > 0);
  const outgoing = tokenDeltas.some(delta => delta.amountDelta < 0);
  const solDelta = (postLamports - preLamports + Number(tx.meta.fee || 0)) / 1e9;
  // A SOL/token swap has only one token-side delta; distinguish it from a
  // plain transfer by requiring meaningful SOL movement beyond ordinary fees.
  const solSwapOut = solDelta < -0.0001;
  const solSwapIn = solDelta > 0.0001;
  const type = tx.meta.err ? "failed" :
    (incoming && (outgoing || solSwapOut)) || (outgoing && (incoming || solSwapIn)) ? "swap" :
    incoming ? "received" : outgoing ? "sent" : solDelta > 0 ? "sol-received" :
    solDelta < 0 ? "sol-sent" : "program";
  return {
    signature, slot: fallbackSlot ?? tx.slot ?? null,
    blockTime: tx.blockTime ?? fallbackBlockTime ?? null,
    failed: !!tx.meta.err, type, solDelta,
    feeSol: Number(tx.meta.fee || 0) / 1e9, tokenDeltas
  };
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

async function buildWalletResponse(address, { includeTransactions = true, signatureLimit = 1000 } = {}) {
  const [balanceResult, signatureResult, ...tokenResults] = await Promise.all([
    rpc("getBalance", [address, { commitment: "confirmed" }]).then(value => ({ status: "ok", value }))
      .catch(error => ({ status: "error", error: errorText(error) })),
    rpc("getSignaturesForAddress", [address, { limit: signatureLimit, commitment: "confirmed" }]).then(value => ({ status: "ok", value }))
      .catch(error => ({ status: "error", error: errorText(error) })),
    ...TOKEN_PROGRAMS.map(programId => rpc("getTokenAccountsByOwner", [
      address, { programId }, { encoding: "jsonParsed", commitment: "confirmed" }
    ]).then(value => ({ status: "ok", value })).catch(error => ({ status: "error", error: errorText(error) })))
  ]);

  let signatures = signatureResult.status === "ok" && Array.isArray(signatureResult.value)
    ? signatureResult.value : [];
  // An individual public RPC can occasionally return an empty history page
  // while another provider has indexed transactions. Cross-check only on an
  // empty result to keep the normal Portfolio request lightweight.
  if (signatures.length === 0) {
    try {
      const alternateHistory = await fetchMultiProviderSignaturePage({
        endpoints: RPC_ENDPOINTS, address, limit: 100,
        timeoutMs: RPC_TIMEOUT_MS, cooldownUntil: rpcCooldownUntil
      });
      if (alternateHistory.signatures.length) {
        signatures = alternateHistory.signatures;
        console.info("KEXIUM Portfolio recovered recent signatures from alternate RPC providers:",
          JSON.stringify({ count: signatures.length, providers: alternateHistory.successfulProviders }));
      }
    } catch (error) {
      console.warn("KEXIUM Portfolio alternate recent-history lookup failed:", errorText(error));
    }
  }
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
      priceSource: quote?.source ?? null, priceObservedAt: quote?.observedAt ?? null,
      tokenName: quote?.name ?? null,
      tokenSymbol: quote?.symbol ?? null, tokenIcon: quote?.icon ?? null,
      tokenDecimals: quote?.decimals ?? null, isVerified: quote?.isVerified ?? false };
  }).sort((a,b) => (b.estimatedExitValueUsd || b.spotValueUsd || 0) -
    (a.estimatedExitValueUsd || a.spotValueUsd || 0));

  // Decode a small sample automatically. Additional rows are decoded only when requested.
  const detailSignatures = includeTransactions ? signatures.slice(0, DETAIL_LIMIT) : [];
  const transactions = (await mapLimit(detailSignatures, DETAIL_CONCURRENCY, async signature => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await fetchWalletTransactionDetails(address, signature.signature, signature.slot, signature.blockTime);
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
    valuationUpdatedAt: [...prices.values()].map(q => q?.observedAt).filter(Boolean).sort().at(-1) || new Date().toISOString(),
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




const historicalPnlCache = new Map();
const GECKO = "https://api.geckoterminal.com/api/v2";
let geckoRequestQueue = Promise.resolve();
let geckoLastRequestAt = 0;
let geckoCooldownUntil = 0;
async function geckoJsonRequest(path) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const wait = Math.max(0, geckoCooldownUntil - Date.now(),
      2100 - (Date.now() - geckoLastRequestAt));
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    geckoLastRequestAt = Date.now();
    const response = await fetch(GECKO + path, {
      headers: { accept: "application/json;version=20230302" },
      signal: AbortSignal.timeout(12000)
    });
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get("retry-after"));
      const cooldown = Math.max(10000, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 0);
      geckoCooldownUntil = Date.now() + cooldown;
      if (attempt === 0) continue;
      throw new Error("GeckoTerminal rate limit persists after cooldown");
    }
    if (!response.ok) throw new Error("GeckoTerminal HTTP " + response.status);
    return response.json();
  }
  throw new Error("GeckoTerminal rate limit persists");
}
function geckoJson(path) {
  const task = geckoRequestQueue.then(() => geckoJsonRequest(path));
  geckoRequestQueue = task.catch(() => null);
  return task;
}

async function historicalPoolSeries(mint, timeframe, startAt) {
  const cacheKey = mint + ":" + timeframe;
  const cached = historicalPoolSeriesCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  if (historicalPoolSeriesInFlight.has(cacheKey)) return historicalPoolSeriesInFlight.get(cacheKey);
  const pending = (async () => {
    const poolsPayload = await geckoJson("/networks/solana/tokens/" + encodeURIComponent(mint) + "/pools?page=1");
    const pools = Array.isArray(poolsPayload?.data) ? poolsPayload.data : [];
    const pool = pools.sort((a,b) =>
      Number(b?.attributes?.reserve_in_usd || 0) - Number(a?.attributes?.reserve_in_usd || 0))[0];
    const poolAddress = pool?.attributes?.address;
    if (!poolAddress) return null;
    const before = Math.floor(Date.now() / 1000);
    const path = "/networks/solana/pools/" + encodeURIComponent(poolAddress) +
      "/ohlcv/" + timeframe + "?aggregate=1&limit=1000&before_timestamp=" + before;
    const payload = await geckoJson(path);
    const rows = payload?.data?.attributes?.ohlcv_list;
    if (!Array.isArray(rows) || !rows.length) return null;
    const candles = rows.map(row => ({ time:Number(row[0]) * 1000, close:Number(row[4]) }))
      .filter(row => Number.isFinite(row.time) && Number.isFinite(row.close) && row.close > 0)
      .sort((a,b) => a.time - b.time);
    return candles.length ? candles : null;
  })();
  historicalPoolSeriesInFlight.set(cacheKey,pending);
  try {
    const value = await pending;
    historicalPoolSeriesCache.set(cacheKey,{value,expiresAt:Date.now()+(value?10*60*1000:60000)});
    return value;
  } finally { historicalPoolSeriesInFlight.delete(cacheKey); }
}

function priceAt(candles, timestamp) {
  if (!candles?.length) return null;
  let low = 0, high = candles.length - 1, found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (candles[mid].time <= timestamp) { found = mid; low = mid + 1; }
    else high = mid - 1;
  }
  if (found < 0) return null;
  const candle = candles[found];
  const maxAge = 36 * 60 * 60 * 1000;
  return timestamp - candle.time <= maxAge ? candle.close : null;
}
async function reconstructHistoricalWalletPnl(address, period) {
  const cacheKey = address + ":" + period;
  const cached = historicalPnlCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.data;
  const days = period === "24H" ? 1 : period === "7D" ? 7 : 30;
  const now = Date.now(), start = now - days * 86400000;
  const current = await buildWalletResponse(address, { includeTransactions: false });
  if (!current || current.sol == null || !Array.isArray(current.positions))
    return { ok:true, pnlStatus:"partial", source:"KEXIUM + GeckoTerminal", period, points:[],
      message:"Current wallet balances could not be verified, so historical P&L is unavailable." };

  // Walk the wallet's signatures backwards until the selected period begins.
  // A bounded history protects the free public RPC from unbounded requests.
  let signatures = [], before = null, historyComplete = false;
  for (let page = 0; page < 5; page++) {
    const pageRows = await rpc("getSignaturesForAddress", [address, {
      limit: 1000, ...(before ? { before } : {}), commitment: "confirmed"
    }]);
    const rows = Array.isArray(pageRows) ? pageRows : [];
    signatures.push(...rows);
    if (!rows.length || rows.length < 1000) { historyComplete = true; break; }
    const oldest = rows[rows.length - 1];
    before = oldest.signature;
    if (Number(oldest.blockTime || 0) * 1000 <= start) { historyComplete = true; break; }
  }
  const inRange = signatures.filter(row => row.err == null &&
    Number(row.blockTime || 0) * 1000 >= start && Number(row.blockTime || 0) * 1000 <= now)
    .sort((a,b) => Number(a.blockTime || 0) - Number(b.blockTime || 0));
  const currentHoldings = new Map(current.positions.map(p => [p.mint, Number(p.amount || 0)]));
  const deltasByMint = new Map(), events = [];
  let nativeDelta = 0, parsed = 0;
  // Public Solana RPCs throttle bursts; keep historical transaction reconstruction gentle.
  // Six concurrent getTransaction calls caused 429s and left the chart without enough points.
  await mapLimit(inRange, 2, async row => {
    try {
      const tx = await rpc("getTransaction", [row.signature, {
        commitment:"confirmed", encoding:"jsonParsed", maxSupportedTransactionVersion: 1
      }]);
      if (!tx?.meta || tx.meta.err) return;
      const tokenDeltas = ownerTokenDeltas(tx, address);
      const keys = (tx.transaction?.message?.accountKeys || []).map(k =>
        typeof k === "string" ? k : k?.pubkey);
      const ownerIndex = keys.indexOf(address);
      const preLamports = ownerIndex >= 0 ? Number(tx.meta.preBalances?.[ownerIndex] || 0) : 0;
      const postLamports = ownerIndex >= 0 ? Number(tx.meta.postBalances?.[ownerIndex] || 0) : 0;
      const solDelta = (postLamports - preLamports) / 1e9;
      nativeDelta += solDelta;
      for (const item of tokenDeltas)
        deltasByMint.set(item.mint, (deltasByMint.get(item.mint) || 0) + item.amountDelta);
      events.push({ time:Number(row.blockTime) * 1000, solDelta, tokenDeltas });
      parsed++;
    } catch { /* Keep the result explicitly partial when an RPC detail is missing. */ }
  });
  events.sort((a,b) => a.time - b.time);
  const startHoldings = new Map(currentHoldings);
  for (const [mint, delta] of deltasByMint)
    startHoldings.set(mint, Math.max(0, (startHoldings.get(mint) || 0) - delta));
  const startSol = Math.max(0, Number(current.sol) - nativeDelta);
  const WSOL = "So11111111111111111111111111111111111111112";
  const rankedMints = [...new Set([...currentHoldings.keys(), ...startHoldings.keys()])]
    .sort((a,b) => {
      const av = current.positions.find(p=>p.mint===a)?.spotValueUsd || 0;
      const bv = current.positions.find(p=>p.mint===b)?.spotValueUsd || 0;
      return bv-av;
    });
  // GeckoTerminal's free public tier is rate-limited. Price the four largest
  // token positions plus SOL; report reduced coverage rather than fabricating values.
  // Include more of the wallet's actually priced holdings so the curve can still
  // be reconstructed when one or two large tokens have no GeckoTerminal pool history.
  const selectedMints = rankedMints.filter(mint => {
    const position = current.positions.find(p => p.mint === mint);
    return Number(position?.spotValueUsd || 0) > 0;
  }).slice(0,8);
  const assets = [WSOL, ...selectedMints];
  const timeframe = period === "30D" ? "day" : "hour";
  const seriesResults = await mapLimit(assets, 2, async mint => {
    try { return [mint, await historicalPoolSeries(mint, timeframe, start)]; }
    catch (error) { return [mint, null]; }
  });
  const series = new Map(seriesResults);
  const points = [];
  const step = period === "24H" ? 60 * 60 * 1000 : period === "7D" ? 6 * 60 * 60 * 1000 : 86400000;
  const timeline = [];
  for (let t = start; t <= now; t += step) timeline.push(t);
  if (timeline[timeline.length - 1] !== now) timeline.push(now);
  let eventIndex = 0;
  const running = new Map(startHoldings), runningSol = { value:startSol };
  for (const timestamp of timeline) {
    while (eventIndex < events.length && events[eventIndex].time <= timestamp) {
      const event = events[eventIndex++];
      runningSol.value = Math.max(0, runningSol.value + event.solDelta);
      for (const delta of event.tokenDeltas)
        running.set(delta.mint, Math.max(0, (running.get(delta.mint) || 0) + delta.amountDelta));
    }
    const solPrice = priceAt(series.get(WSOL), timestamp);
    if (solPrice == null) continue;
    let value = runningSol.value * solPrice, pricedCount = 1;
    for (const mint of selectedMints) {
      const amount = running.get(mint) || 0;
      if (!amount) continue;
      const price = priceAt(series.get(mint), timestamp);
      if (price == null) continue;
      value += amount * price;
      pricedCount++;
    }
    if (pricedCount > 1 || selectedMints.length === 0)
      points.push({ date:new Date(timestamp).toISOString(), portfolioValue:value,
        profitLoss:0, profitLossPercent:0, pricedAssets:pricedCount });
  }
  if (points.length < 2) return {
    ok:true, pnlStatus:"partial", source:"KEXIUM + GeckoTerminal", period, points:[],
    cashFlowAdjusted:false, coverage:{ transactionsParsed:parsed, transactionsFound:inRange.length,
      assetsPriced:seriesResults.filter(x=>x[1]).length, assetsRequested:assets.length },
    message:"KEXIUM reconstructed the wallet transactions, but historical market candles were unavailable for enough assets to calculate a reliable chart."
  };
  const baseline = points[0].portfolioValue;
  for (const point of points) {
    point.profitLoss = point.portfolioValue - baseline;
    point.profitLossPercent = baseline > 0 ? point.profitLoss / baseline * 100 : null;
  }
  const data = { ok:true, pnlStatus:"ready", source:"KEXIUM + GeckoTerminal", period,
    cashFlowAdjusted:false, points, pointCount:points.length,
    coverage:{ transactionsParsed:parsed, transactionsFound:inRange.length,
      historyComplete, assetsPriced:seriesResults.filter(x=>x[1]).length,
      assetsRequested:assets.length, transactionCoverage:inRange.length ? parsed/inRange.length : 1 },
    message:"Estimated historical portfolio change reconstructed from on-chain balance movements and historical pool prices. External transfers are included; this is not cash-flow-adjusted trading profit." };
  historicalPnlCache.set(cacheKey, { data, expiresAt:Date.now()+5*60*1000 });
  return data;
}



const solscanPnlCache = new Map();
async function reconstructSolscan24hPnl(address) {
  const cacheKey = address + ":24H:solscan";
  const cached = solscanPnlCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.data;
  const apiKey = process.env.SOLSCAN_API_KEY;
  if (!apiKey) throw new Error("Solscan API key is not configured.");
  const now = Date.now(), start = now - 86400000;
  const current = await buildWalletResponse(address, { includeTransactions:false });
  if (current?.sol == null || !Array.isArray(current.positions))
    return { ok:true, pnlStatus:"partial", source:"Solscan + KEXIUM + GeckoTerminal",
      period:"24H", points:[], message:"Current wallet balances could not be verified." };

  let cursor = null, historyComplete = false, pages = 0;
  const transactions = [];
  for (; pages < 10; pages++) {
    const params = new URLSearchParams({ address, from_time:String(Math.floor(start/1000)),
      to_time:String(Math.floor(now/1000)), limit:"40", encoding:"jsonParsed" });
    if (cursor) params.set("cursor", cursor);
    const response = await fetch("https://pro-api.solscan.io/playground/account/transactions/enhanced?" + params.toString(), {
      headers:{ accept:"application/json", token:apiKey }, signal:AbortSignal.timeout(15000)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload?.success === false)
      throw new Error(String(payload?.errors?.message || payload?.message || "Solscan request failed (" + response.status + ").").slice(0,180));
    const data = payload?.data;
    const rows = Array.isArray(data?.transactions) ? data.transactions : Array.isArray(data) ? data : [];
    transactions.push(...rows);
    const nextCursor = data?.cursor || payload?.cursor || null;
    if (!nextCursor || !rows.length) { historyComplete = true; pages++; break; }
    if (nextCursor === cursor) throw new Error("Solscan repeated its pagination cursor.");
    cursor = nextCursor;
  }

  const events = [], deltasByMint = new Map();
  let nativeDelta = 0, parsed = 0;
  for (const entry of transactions) {
    const tx = entry?.meta ? entry : entry?.transactionData || entry;
    const keys = (tx?.transaction?.message?.accountKeys || []).map(k => typeof k === "string" ? k : k?.pubkey);
    const ownerIndex = keys.indexOf(address);
    if (!tx?.meta || ownerIndex < 0 || tx.meta.err) continue;
    const time = Number(tx.blockTime ?? entry?.blockTime ?? entry?.block_time ?? 0) * 1000;
    if (!Number.isFinite(time) || time < start || time > now) continue;
    const solDelta = (Number(tx.meta.postBalances?.[ownerIndex] || 0) -
      Number(tx.meta.preBalances?.[ownerIndex] || 0)) / 1e9;
    const tokenDeltas = ownerTokenDeltas(tx, address);
    nativeDelta += solDelta;
    for (const item of tokenDeltas) deltasByMint.set(item.mint,
      (deltasByMint.get(item.mint) || 0) + item.amountDelta);
    events.push({ time, solDelta, tokenDeltas });
    parsed++;
  }
  events.sort((a,b) => a.time - b.time);
  const currentHoldings = new Map(current.positions.map(p => [p.mint, Number(p.amount || 0)]));
  const startHoldings = new Map(currentHoldings);
  for (const [mint, delta] of deltasByMint)
    startHoldings.set(mint, Math.max(0, (startHoldings.get(mint) || 0) - delta));
  const startSol = Math.max(0, Number(current.sol) - nativeDelta);
  const WSOL = "So11111111111111111111111111111111111111112";
  const selectedMints = [...new Set([...currentHoldings.keys(), ...startHoldings.keys()])]
    .sort((a,b) => (current.positions.find(p=>p.mint===b)?.spotValueUsd || 0) -
      (current.positions.find(p=>p.mint===a)?.spotValueUsd || 0)).slice(0,4);
  const assets = [WSOL, ...selectedMints];
  const priceResults = await mapLimit(assets, 2, async mint => {
    try { return [mint, await historicalPoolSeries(mint, "hour", start)]; }
    catch { return [mint, null]; }
  });
  const prices = new Map(priceResults), points = [], timelineStep = 3600000;
  const running = new Map(startHoldings);
  let runningSol = startSol, eventIndex = 0;
  for (let time = start; time <= now; time += timelineStep) {
    while (eventIndex < events.length && events[eventIndex].time <= time) {
      const event = events[eventIndex++];
      runningSol = Math.max(0, runningSol + event.solDelta);
      for (const d of event.tokenDeltas) running.set(d.mint, Math.max(0, (running.get(d.mint) || 0) + d.amountDelta));
    }
    const solPrice = priceAt(prices.get(WSOL), time);
    if (solPrice == null) continue;
    let value = runningSol * solPrice, pricedAssets = 1;
    for (const mint of selectedMints) {
      const amount = running.get(mint) || 0, price = priceAt(prices.get(mint), time);
      if (amount > 0 && price != null) { value += amount * price; pricedAssets++; }
    }
    if (pricedAssets > 1 || selectedMints.length === 0)
      points.push({ date:new Date(time).toISOString(), portfolioValue:value,
        profitLoss:0, profitLossPercent:0, pricedAssets });
  }
  const coverage = { transactionsFetched:transactions.length, transactionsParsed:parsed,
    pagesFetched:pages, historyComplete, assetsPriced:priceResults.filter(x=>x[1]).length,
    assetsRequested:assets.length, transactionCoverage:transactions.length ? parsed/transactions.length : 1 };
  if (points.length < 2) return { ok:true, pnlStatus:"partial",
    source:"Solscan + KEXIUM + GeckoTerminal", period:"24H", points:[], cashFlowAdjusted:false,
    coverage, message:"Solscan history was retrieved, but historical prices were insufficient for a reliable 24-hour result." };
  const baseline = points[0].portfolioValue;
  for (const point of points) {
    point.profitLoss = point.portfolioValue - baseline;
    point.profitLossPercent = baseline > 0 ? point.profitLoss / baseline * 100 : null;
  }
  const complete = historyComplete && parsed === transactions.length && priceResults.every(x=>!!x[1]);
  const result = { ok:true, pnlStatus:complete ? "ready" : "partial",
    source:"Solscan + KEXIUM + GeckoTerminal", period:"24H", cashFlowAdjusted:false,
    points, pointCount:points.length, coverage,
    message:"Estimated 24-hour portfolio change. External transfers are included; this is not cash-flow-adjusted trading profit." };
  solscanPnlCache.set(cacheKey, { data:result, expiresAt:Date.now()+300000 });
  return result;
}



const totalInvestedCache = new Map();
const totalInvestedInFlight = new Map();
async function calculateTotalInvested(address) {
  const cached = totalInvestedCache.get(address);
  if (cached && cached.expiresAt > Date.now()) return cached.data;
  if (totalInvestedInFlight.has(address)) return totalInvestedInFlight.get(address);
  const pending = (async () => {
    // Cost basis is calculated only for tokens still held. Idle native SOL is
    // shown in portfolio value, but is not treated as invested capital.
    const current = await buildWalletResponse(address, { includeTransactions:false, signatureLimit:1000 });
    if (!current || !Array.isArray(current.positions) ||
        !current.sourceStatus?.signatures?.ok ||
        current.sourceStatus?.tokenAccounts?.successfulPrograms !== current.sourceStatus?.tokenAccounts?.totalPrograms) {
      return { ok:true, totalInvestedUsd:null, complete:false, reason:"Current wallet balances or full token-account coverage could not be verified." };
    }

    // With no current SPL-token positions, remaining token cost basis is
    // exactly zero. Do not block this valid result on unrelated old transaction
    // detail lookups; native SOL is portfolio value, not token cost basis.
    if (current.positions.length === 0) {
      const result = { ok:true, totalInvestedUsd:0, complete:true,
        transactionsChecked:0, currentTokenPositions:0,
        method:"No current token holdings; remaining token acquisition cost is zero." };
      totalInvestedCache.set(address, { data:result, expiresAt:Date.now()+300000 });
      return result;
    }

    const signatures = current.signatures;
    if (!Array.isArray(signatures) || current.history?.complete !== true) {
      return { ok:true, totalInvestedUsd:null, complete:false, reason:"The available transaction history reached its retrieval limit." };
    }

    let detailsFailed = 0;
    const decoded = await mapLimit(signatures.filter(row => row?.err == null), 2, async row => {
      try {
        let tx = null;
        try {
          tx = await rpc("getTransaction", [row.signature, {
            commitment:"confirmed", encoding:"jsonParsed", maxSupportedTransactionVersion:1
          }]);
        } catch (primaryError) {
          console.warn("KEXIUM parsed transaction lookup failed:", errorText(primaryError));
        }
        if (!tx?.meta) {
          // Some RPC nodes retain a raw transaction payload when their parsed
          // transaction decoder fails or returns null. Retry raw JSON before
          // counting a gap.
          try {
            tx = await rpc("getTransaction", [row.signature, {
              commitment:"confirmed", encoding:"json", maxSupportedTransactionVersion:1
            }]);
          } catch (fallbackError) {
            console.warn("KEXIUM total-invested transaction fallback failed:", errorText(fallbackError));
          }
        }
        if (!tx?.meta || tx.meta.err) { detailsFailed++; return null; }
        const keys = (tx.transaction?.message?.accountKeys || []).map(key =>
          typeof key === "string" ? key : key?.pubkey);
        const ownerIndex = keys.indexOf(address);
        if (ownerIndex < 0) { detailsFailed++; return null; }
        const feeSol = ownerIndex === 0 ? Number(tx.meta.fee || 0) / 1e9 : 0;
        const solDelta = (Number(tx.meta.postBalances?.[ownerIndex] || 0) -
          Number(tx.meta.preBalances?.[ownerIndex] || 0)) / 1e9;
        return { tx, event:decodeWalletSwap({ tx, owner:address,
          blockTime:Number(tx.blockTime || row.blockTime || 0), solDelta, feeSol }),
          blockTime:Number(tx.blockTime || row.blockTime || 0) };
      } catch (error) {
        detailsFailed++;
        console.warn("KEXIUM total-invested transaction decode failed:", errorText(error));
        return null;
      }
    });
    if (detailsFailed > 0) {
      return { ok:true, totalInvestedUsd:null, complete:false,
        reason:"Some transaction details could not be retrieved, so cost basis is incomplete." };
    }

    const events = decoded.filter(Boolean).sort((a,b) => a.blockTime-b.blockTime);
    const solBuys = events.map(row=>row.event).filter(event=>event?.side==="buy"&&event.quoteMint===SOL_MINT);
    let solCandles = null;
    if (solBuys.length) {
      try {
        solCandles = await historicalPoolSeries(SOL_MINT, "hour",
          Math.min(...solBuys.map(event=>event.blockTime*1000)));
      } catch { return { ok:true, totalInvestedUsd:null, complete:false,
        reason:"Historical SOL/USD prices could not be verified." }; }
      if (!solCandles) return { ok:true, totalInvestedUsd:null, complete:false,
        reason:"Historical SOL/USD prices could not be verified." };
    }

    const lots = new Map();
    let incomplete = false;
    const addLot = (mint, amount, unitCostUsd) => {
      if (!(amount > 0)) return;
      const queue = lots.get(mint) || [];
      queue.push({ amount, unitCostUsd });
      lots.set(mint, queue);
    };
    const removeLots = (mint, amount) => {
      const queue = lots.get(mint) || [];
      let remaining = amount;
      while (remaining > 1e-10 && queue.length) {
        const lot = queue[0], used = Math.min(remaining, lot.amount);
        lot.amount -= used;
        remaining -= used;
        if (lot.amount <= 1e-10) queue.shift();
      }
      // Any unmatched outflow may have consumed an opening balance that
      // predates the available history. Do not invent a residual lot; if this
      // leaves the reconstructed balance short, the final on-chain balance
      // reconciliation below will mark the result incomplete.
      if (queue.length) lots.set(mint, queue);
      else lots.delete(mint);
    };

    for (const row of events) {
      const event = row.event;
      if (event) {
        if (event.side === "buy") {
          let costUsd = null;
          if (STABLE_MINTS.has(event.quoteMint)) costUsd = event.quoteAmount;
          else if (event.quoteMint === SOL_MINT) {
            const solPrice = historicalCandlePriceAt(solCandles, event.blockTime*1000);
            if (solPrice != null) costUsd = event.quoteAmount*solPrice;
          }
          addLot(event.mint, event.tokenAmount,
            Number.isFinite(costUsd) && costUsd > 0 ? costUsd/event.tokenAmount : null);
        } else {
          removeLots(event.mint, event.tokenAmount);
        }
        continue;
      }

      // Non-swap token inflows have unknown acquisition cost (e.g. exchange
      // deposits, gifts, airdrops or transfers from another wallet). Preserve
      // an unknown lot instead of inventing a purchase price. Outflows reduce
      // existing lots without being misclassified as sales.
      for (const delta of ownerAssetDeltas(row.tx, address)) {
        if (STABLE_MINTS.has(delta.mint) || delta.mint === SOL_MINT) continue;
        if (delta.amount > 0) addLot(delta.mint, delta.amount, null);
        else if (delta.amount < 0) removeLots(delta.mint, Math.abs(delta.amount));
      }
    }

    const currentHoldings = new Map(current.positions.map(position =>
      [position.mint, Number(position.amount || 0)]));
    let total = 0;
    for (const [mint, amount] of currentHoldings) {
      const queue = lots.get(mint) || [];
      const trackedAmount = queue.reduce((sum,lot)=>sum+lot.amount,0);
      if (Math.abs(trackedAmount-amount) > Math.max(1e-7,amount*0.002)) incomplete = true;
      for (const lot of queue) {
        if (!Number.isFinite(lot.unitCostUsd) || lot.unitCostUsd < 0) incomplete = true;
        else total += lot.amount*lot.unitCostUsd;
      }
    }
    for (const [mint, queue] of lots) {
      if (!currentHoldings.has(mint) && queue.reduce((sum,lot)=>sum+lot.amount,0)>1e-7) incomplete = true;
    }

    if (incomplete || !Number.isFinite(total)) {
      return { ok:true, totalInvestedUsd:null, complete:false,
        reason:"Some current holdings have an unknown origin or unmatched transaction history." };
    }
    const result = { ok:true, totalInvestedUsd:total, complete:true,
      transactionsChecked:signatures.length,
      currentTokenPositions:current.positions.length,
      method:"FIFO remaining acquisition cost; transfers with unknown origin are excluded from a numeric result." };
    totalInvestedCache.set(address, { data:result, expiresAt:Date.now()+300000 });
    return result;
  })();
  totalInvestedInFlight.set(address, pending);
  try { return await pending; }
  finally { totalInvestedInFlight.delete(address); }
}

const onchainPnlCache = new Map();
const onchainPnlInFlight = new Map();
async function reconstructOnchain24hPnl(address) {
  if (onchainPnlInFlight.has(address)) return onchainPnlInFlight.get(address);
  const pending = reconstructOnchain24hPnlUncached(address);
  onchainPnlInFlight.set(address, pending);
  try { return await pending; }
  finally { onchainPnlInFlight.delete(address); }
}
async function reconstructOnchain24hPnlUncached(address) {
  const cached = onchainPnlCache.get(address);
  if (cached && cached.expiresAt > Date.now()) return cached.data;
  const now = Date.now(), start = now - 86400000;
  const current = await buildWalletResponse(address);
  if (current?.sol == null || !Array.isArray(current.positions))
    return { ok:true, pnlStatus:"partial", source:"KEXIUM on-chain trade ledger", period:"24H",
      points:[], message:"Current wallet balances could not be verified, so trading P&L is unavailable." };

  let signatures = [], before = null, historyComplete = false, pagesFetched = 0;
  const historyProviders = new Set(), failedHistoryProviders = new Set(), emptyHistoryProviders = new Set();
  const historyProviderResults = [];
  const maxPages = 5, maxPriorRows = 20;
  for (let page = 0; page < maxPages; page++) {
    const result = await fetchMultiProviderSignaturePage({
      endpoints: RPC_ENDPOINTS, address, before, limit:1000,
      timeoutMs:RPC_TIMEOUT_MS, cooldownUntil:rpcCooldownUntil
    });
    pagesFetched++;
    for (const provider of result.successfulProviders) historyProviders.add(provider);
    for (const provider of result.failedProviders) failedHistoryProviders.add(provider);
    for (const provider of result.emptyProviders) emptyHistoryProviders.add(provider);
    let pageRows = result.signatures;
    let indexerResult = { provider:"Solscan indexed history", ok:false, signatures:0, error:"Not queried" };
    // If RPC providers agree on an empty page, cross-check the indexed account
    // transaction feed as a third independent source before calling history empty.
    if (pageRows.length === 0) {
      try {
        const indexedRows = await solscanRpcFallback("getSignaturesForAddress", [
          address, { limit:40, ...(before ? { before } : {}) }
        ]);
        pageRows = Array.isArray(indexedRows) ? indexedRows : [];
        indexerResult = { provider:"Solscan indexed history", ok:true, signatures:pageRows.length };
      } catch (error) {
        indexerResult = { provider:"Solscan indexed history", ok:false,
          signatures:0, error:errorText(error) };
      }
    }
    historyProviderResults.push(...result.providerResults, indexerResult);
    // The two Solana Foundation public URLs are aliases operated by the same
    // public RPC service; do not count them as two independent providers.
    const independentRpcSources = new Set(result.successfulProviders.map(host =>
      host === "api.mainnet-beta.solana.com" || host === "api.mainnet.solana.com"
        ? "solana-foundation-public" : host
    ));
    const independentSources = independentRpcSources.size + (indexerResult.ok ? 1 : 0);
    signatures.push(...pageRows);
    // Require two independent successful sources before treating a short/empty
    // page as complete. RPC + indexed history is valid; two RPCs is also valid.
    if (independentSources < 2) break;
    if (!pageRows.length || pageRows.length < (indexerResult.ok ? 40 : 1000)) {
      historyComplete = true;
      break;
    }
    const oldest = pageRows[pageRows.length - 1];
    before = oldest.signature;
    const priorCount = signatures.filter(row => Number(row.blockTime || 0) * 1000 < start).length;
    if (priorCount >= maxPriorRows) break;
  }
  // Merge duplicate signatures across pages and keep the most complete metadata.
  signatures = [...new Map(signatures.filter(row => row?.signature).map(row => [row.signature, row])).values()]
    .sort((a,b) => Number(b.slot || 0) - Number(a.slot || 0) ||
      Number(b.blockTime || 0) - Number(a.blockTime || 0));
  // Compare the independent history scan with the signature list already used
  // by the Activity timeline. This is diagnostic only; Activity code is untouched.
  const historyComparison = compareSignatureHistory(current.signatures || [], signatures);
  const allInWindow = signatures.filter(row => Number(row.blockTime || 0) * 1000 >= start &&
    Number(row.blockTime || 0) * 1000 <= now);
  const inWindow = allInWindow.slice(0, 150);
  const prior = signatures.filter(row => Number(row.blockTime || 0) * 1000 < start)
    .slice(0, maxPriorRows);
  const scanRows = [...inWindow, ...prior].filter(row => row?.signature)
    .sort((a,b) => Number(a.blockTime || 0) - Number(b.blockTime || 0));
  let detailsFailed = Math.max(0, allInWindow.length - inWindow.length);
  const decoded = await mapLimit(scanRows, 3, async row => {
    try {
      const tx = await rpc("getTransaction", [row.signature, {
        commitment:"confirmed", encoding:"jsonParsed", maxSupportedTransactionVersion:1
      }]);
      if (!tx?.meta) { detailsFailed++; return null; }
      const keys = tx.transaction?.message?.accountKeys || [];
      const ownerIndex = keys.findIndex(key => (typeof key === "string" ? key : key?.pubkey) === address);
      if (ownerIndex < 0) { detailsFailed++; return null; }
      const feeSol = ownerIndex === 0 ? Number(tx.meta.fee || 0) / 1e9 : 0;
      const preLamports = Number(tx.meta.preBalances?.[ownerIndex] || 0);
      const postLamports = Number(tx.meta.postBalances?.[ownerIndex] || 0);
      const solDelta = (postLamports - preLamports) / 1e9;
      const blockTime = Number(tx.blockTime ?? row.blockTime ?? 0);
      return { row, tx, feeSol, solDelta, blockTime,
        tokenDeltas:ownerAssetDeltas(tx,address) };
    } catch (error) {
      detailsFailed++;
      console.warn("KEXIUM on-chain P&L transaction detail failed:", errorText(error));
      return null;
    }
  });
  const validDetails = decoded.filter(Boolean);
  const tradeEvents = [], networkFees = [];
  for (const detail of validDetails) {
    const event = decodeWalletSwap({ tx:detail.tx, owner:address, blockTime:detail.blockTime,
      solDelta:detail.solDelta, feeSol:detail.feeSol });
    if (event) {
      tradeEvents.push(event);
      if (detail.blockTime * 1000 >= start && detail.blockTime * 1000 <= now) {
        networkFees.push({ blockTime:detail.blockTime, feeSol:detail.feeSol, solPriceUsd:null });
      }
    }
  }
  if (!tradeEvents.length) {
    const result = { ok:true, pnlStatus:(detailsFailed || !historyComplete) ? "partial" : "no_trades", source:"KEXIUM on-chain trade ledger",
      period:"24H", points:[], summary:null,
      coverage:{ transactionsRead:validDetails.length, transactionsInWindow:allInWindow.length,
        transactionDetailsFailed:detailsFailed, tradesDetected:0, historyPages:pagesFetched,
        historyComplete, historyProviders:historyProviders.size, historyProviderFailures:failedHistoryProviders.size,
        emptyProviderResponses:emptyHistoryProviders.size, historyProviderResults, historyComparison },
      message:detailsFailed
        ? "KEXIUM could not decode every transaction, so it cannot confirm whether this wallet traded in the selected window. No P&L is reported."
        : !historyComplete
          ? "KEXIUM could not confirm transaction history with at least two independent RPC providers. No-trade status and P&L are withheld."
          : "KEXIUM checked the available transaction history across independent RPC providers but found no swaps it could verify against supported Solana trading programs. No $0 P&L has been assumed." };
    onchainPnlCache.set(address,{data:result,expiresAt:Date.now()+60000});
    return result;
  }

  const windowTradeMints = new Set(tradeEvents
    .filter(event => event.blockTime * 1000 >= start && event.blockTime * 1000 <= now)
    .map(event => event.mint));
  if (windowTradeMints.size === 0) {
    const result = {
      ok:true, pnlStatus:(detailsFailed || !historyComplete) ? "partial" : "no_trades",
      source:"KEXIUM on-chain trade ledger", period:"24H",
      points:[], summary:null,
      coverage:{ transactionsRead:validDetails.length, transactionsInWindow:allInWindow.length,
        transactionDetailsFailed:detailsFailed, tradesDetected:0, historyPages:pagesFetched,
        historyComplete, historyProviders:historyProviders.size, historyProviderFailures:failedHistoryProviders.size,
        emptyProviderResponses:emptyHistoryProviders.size },
      message:detailsFailed
        ? "KEXIUM could not verify every transaction, so it cannot confirm whether this wallet traded in the selected 24-hour window. No P&L is reported."
        : !historyComplete
          ? "KEXIUM could not confirm transaction history with at least two independent RPC providers. No-trade status and P&L are withheld."
          : "No verified swaps were detected in this 24-hour window. KEXIUM is not presenting zero as a calculated trading result."
    };
    onchainPnlCache.set(address,{data:result,expiresAt:Date.now()+60000});
    return result;
  }
  const ledgerEvents = tradeEvents.filter(event => windowTradeMints.has(event.mint));
  const currentHoldings = new Map(current.positions
    .filter(position => windowTradeMints.has(position.mint) && position.mint !== SOL_MINT && !STABLE_MINTS.has(position.mint))
    .map(position => [position.mint, Number(position.amount || 0)]));
  const currentPrices = new Map(current.positions
    .filter(position => windowTradeMints.has(position.mint) && position.mint !== SOL_MINT && !STABLE_MINTS.has(position.mint) && Number(position.priceUsd) > 0)
    .map(position => [position.mint, Number(position.priceUsd)]));
  const mints = [...new Set([SOL_MINT, ...windowTradeMints])];
  const candleRows = await mapLimit(mints, 2, async mint => {
    try { return [mint, await historicalPoolSeries(mint, "hour", start - 86400000)]; }
    catch (error) { console.warn("KEXIUM P&L historical price unavailable:", mint, errorText(error)); return [mint,null]; }
  });
  const historicalPrices = new Map(candleRows);
  const solCandles = historicalPrices.get(SOL_MINT);
  for (const event of ledgerEvents) {
    event.solPriceUsd = historicalCandlePriceAt(solCandles, event.blockTime * 1000);
  }
  for (const fee of networkFees) fee.solPriceUsd = historicalCandlePriceAt(solCandles, fee.blockTime * 1000);

  const ledger = calculateFifoLedger(ledgerEvents, {
    currentHoldings, currentPrices, historicalPrices, networkFees, startTime:start, endTime:now
  });
  const finitePoints = ledger.points.filter(point => Number.isFinite(point.profitLoss));
  const complete = historyComplete && !ledger.incomplete && detailsFailed === 0 && finitePoints.length >= 2 &&
    ledger.totalUsd != null && Number.isFinite(ledger.totalUsd);
  const result = {
    ok:true, pnlStatus:complete ? "ready" : "partial",
    source:"KEXIUM verified Solana swap ledger", provider:"KEXIUM on-chain",
    period:"24H", points:complete ? ledger.points : [],
    summary:complete ? {
      totalUsd:ledger.totalUsd,
      realizedUsd:ledger.realizedWindowUsd,
      unrealizedUsd:ledger.unrealizedWindowUsd,
      feesUsd:ledger.feesWindowUsd
    } : null,
    coverage:{
      transactionsRead:validDetails.length, transactionsInWindow:allInWindow.length,
      transactionDetailsFailed:detailsFailed, tradesDetected:ledgerEvents.filter(event => event.blockTime * 1000 >= start && event.blockTime * 1000 <= now).length,
      historyPages:pagesFetched, historyComplete, historyProviders:historyProviders.size,
      historyProviderFailures:failedHistoryProviders.size, emptyProviderResponses:emptyHistoryProviders.size,
      historyProviderResults, historyComparison,
      supportedPrograms:"Jupiter, Raydium, Pump.fun/PumpSwap, Meteora, Orca, Phoenix",
      assetsWithHistoricalPrices:candleRows.filter(([,series])=>Array.isArray(series)&&series.length).length,
      assetsRequested:mints.length, feeRecords:networkFees.length,
      holdingsMatched:ledger.positions.length, incomplete:ledger.incomplete
    },
    message:complete
      ? "24-hour trading P&L reconstructed from verified on-chain swaps using FIFO cost basis, historical market prices and Solana network fees."
      : "KEXIUM found on-chain swaps, but the available history or historical prices could not fully verify every cost basis and open position. The P&L is withheld rather than guessed."
  };
  console.info("KEXIUM verified 24H P&L ledger completed:", { address, status:result.pnlStatus, trades:ledgerEvents.length, transactions:validDetails.length, detailsFailed, holdingsMatched:ledger.positions.length, points:result.points.length });
  onchainPnlCache.set(address,{data:result,expiresAt:Date.now()+120000});
  return result;
}

const memecoinPnlCache = new Map();
async function memecoinPnlHandler(address, res) {
  const cached = memecoinPnlCache.get(address);
  if (cached && cached.expiresAt > Date.now()) return res ? res.status(200).json(cached.data) : cached.data;
  const apiKey = process.env.MEMECOIN_API_KEY;
  if (!apiKey) { const result = { ok:false, pnlStatus:"unconfigured",
    provider:"Memecoin API", error:"MEMECOIN_API_KEY is not configured." }; return res ? res.status(503).json(result) : result; }
  try {
    const response = await fetch("https://api.crypto2api.com/v1/crypto/wallet/" +
      encodeURIComponent(address) + "/pnl?chain=solana&days=1", {
      headers:{ accept:"application/json", authorization:"Bearer " + apiKey },
      signal:AbortSignal.timeout(20000)
    });
    const payload = await response.json().catch(() => ({}));
    const data = payload?.data;
    if (!response.ok || !data || !Number.isFinite(Number(data.total_usd))) {
      const failure = {
        ok:false, pnlStatus:"error", provider:"Memecoin API",
        providerStatus:response.status,
        error:payload?.error?.message || payload?.message || "Memecoin API did not return a valid 24-hour P&L result."
      }; return res ? res.status(response.status === 429 ? 429 : 502).json(failure) : failure;
    }
    const coverage = data.coverage || {};
    const complete = coverage.complete === true;
    const trades = Number(coverage.trades || 0);
    // A provider response with no identified swaps is not evidence of $0 P&L.
    // Do not turn a zero-trade aggregate into a successful zero-profit result.
    if (trades === 0) {
      // The provider has returned a valid 24H aggregate even when no swaps
      // were detected. Preserve its reported total instead of hiding the card.
      const noTradeResult = {
        ok:true, pnlStatus:"no_trades", period:"24H",
        provider:"Memecoin API", source:"Memecoin API",
        summary:{
          realizedUsd:Number(data.realized_usd ?? 0),
          unrealizedUsd:Number(data.unrealized_usd ?? 0),
          totalUsd:Number(data.total_usd)
        },
        points:[],
        coverage:{
          transactionsRead:Number(coverage.transactions_read || 0),
          transactionsInWindow:Number(coverage.transactions_in_window || 0),
          trades, complete, oldestReadAt:coverage.oldest_read_at || null
        },
        method:data.method || "Average cost",
        feesIncluded:false,
        message:"Memecoin API returned a valid 24-hour P&L aggregate with no completed swaps detected.",
        calculatedAt:new Date().toISOString(), cached:payload.cached === true
      };
      return res ? res.status(200).json(noTradeResult) : noTradeResult;
    }
    const result = {
      ok:true, pnlStatus:complete ? "ready" : "partial", period:"24H",
      provider:"Memecoin API", source:"Memecoin API",
      summary:{
        realizedUsd:Number(data.realized_usd ?? 0),
        unrealizedUsd:Number(data.unrealized_usd ?? 0),
        totalUsd:Number(data.total_usd)
      },
      coverage:{
        transactionsRead:Number(coverage.transactions_read || 0),
        transactionsInWindow:Number(coverage.transactions_in_window || 0),
        trades:Number(coverage.trades || 0),
        complete, oldestReadAt:coverage.oldest_read_at || null
      },
      method:data.method || "Average cost",
      note:data.note || null,
      feesIncluded:false,
      calculatedAt:new Date().toISOString(),
      requestId:payload.request_id || null,
      costUsd:payload.cost_usd ?? null,
      cached:payload.cached === true,
      message:complete
        ? "24-hour trading P&L from Memecoin API. Average-cost calculation; fees are excluded."
        : (data.note || "Memecoin API returned partial transaction coverage. Treat this P&L as an estimate.")
    };
    memecoinPnlCache.set(address,{data:result,expiresAt:Date.now()+5000});
    return res ? res.status(200).json(result) : result;
  } catch (error) {
    console.warn("KEXIUM Memecoin API 24H P&L failed:",errorText(error));
    const failure = {ok:false,pnlStatus:"error",provider:"Memecoin API",
      error:"Memecoin API is temporarily unavailable. " + errorText(error)};
    return res ? res.status(502).json(failure) : failure;
  }
}

async function coinStatsPnlHandler(address, period, res) {
    const config = { "24H": { range: "24h", interval: "hourly" } }[period];
    if (!process.env.COINSTATS_API_KEY) return res.status(503).json({ ok: false, pnlStatus: "unconfigured", error: "CoinStats API key is not configured on the test service." });

    const now = Date.now();
    const pendingUntil = pnlSyncPendingUntil.get(address) || 0;
    if (pendingUntil > now) {
      return res.status(200).json({ ok: true, pnlStatus: "syncing", period,
        message: "CoinStats is refreshing this wallet's transaction history." });
    }
    if (pendingUntil) pnlSyncPendingUntil.delete(address);

    const cacheKey = address + ":" + period, cached = pnlCache.get(cacheKey);
    if (cached && cached.expiresAt > now) return res.status(200).json(cached.data);

    try {
      const statusQuery = new URLSearchParams({ address, connectionId: "solana" });
      const status = await coinStatsRequest("/wallet/status?" + statusQuery.toString());
      if (status.response.status === 429) {
        try { return res.status(200).json(await reconstructSolscan24hPnl(address)); }
        catch (error) {
          console.warn("KEXIUM Solscan fallback after CoinStats limit failed:", errorText(error));
          return res.status(200).json({ ok:true, pnlStatus:"partial", period, points:[],
            source:"Solscan fallback", message:"CoinStats rate limit reached and Solscan reconstruction is currently unavailable." });
        }
      }
      if (status.response.status === 409) {
        const until = pnlSyncRequested.get(address) || 0;
        if (until <= Date.now()) {
          const sync = await coinStatsRequest("/wallet/transactions?" + statusQuery.toString(), { method: "PATCH" });
          if (!sync.response.ok && sync.response.status !== 409) {
            pnlSyncRequested.set(address, Date.now() + 15 * 60 * 1000);
            return res.status(502).json({ ok: false, pnlStatus: "error", error: sync.payload?.message || "CoinStats could not start wallet history indexing." });
          }
          pnlSyncRequested.set(address, Date.now() + 15 * 60 * 1000);
          pnlSyncPendingUntil.set(address, Date.now() + 45000);
        } else {
          pnlSyncPendingUntil.set(address, Math.min(until, Date.now() + 45000));
        }
        return res.status(200).json({ ok: true, pnlStatus: "syncing", period,
          message: "CoinStats is indexing this wallet's transaction history." });
      }
      if (!status.response.ok) {
        console.warn("KEXIUM CoinStats wallet status rejected:", status.response.status, errorText(status.payload?.message || status.payload?.error));
        return res.status(502).json({ ok: false, pnlStatus: "error", providerStatus: status.response.status, error: status.payload?.message || status.payload?.error || ("CoinStats status request failed (" + status.response.status + ").") });
      }
      if (status.payload?.status === "error") return res.status(200).json({ ok: true, pnlStatus: "error", period, error: status.payload?.message || "CoinStats could not index this wallet." });
      if (status.payload?.status !== "synced") {
        pnlSyncPendingUntil.set(address, Date.now() + 20000);
        return res.status(200).json({ ok: true, pnlStatus: "syncing", period, message: "CoinStats is still indexing this wallet's transaction history." });
      }

      const params = new URLSearchParams({ address, connectionId: "solana", interval: config.interval });
      params.set("range", config.range);
      const history = await coinStatsRequest("/wallet/pl/history?" + params.toString());
      if (history.response.status === 429) {
        try { return res.status(200).json(await reconstructSolscan24hPnl(address)); }
        catch (error) {
          console.warn("KEXIUM Solscan fallback after CoinStats history limit failed:", errorText(error));
          return res.status(200).json({ ok:true, pnlStatus:"partial", period, points:[],
            source:"Solscan fallback", message:"CoinStats rate limit reached and Solscan reconstruction is currently unavailable." });
        }
      }
      if (history.response.status === 409) {
        const until = pnlSyncRequested.get(address) || 0;
        if (until <= Date.now()) {
          const sync = await coinStatsRequest("/wallet/transactions?" + statusQuery.toString(), { method: "PATCH" });
          if (sync.response.ok || sync.response.status === 409) {
            pnlSyncRequested.set(address, Date.now() + 15 * 60 * 1000);
            pnlSyncPendingUntil.set(address, Date.now() + 45000);
          }
        } else {
          pnlSyncPendingUntil.set(address, Math.min(until, Date.now() + 45000));
        }
        return res.status(200).json({ ok: true, pnlStatus: "syncing", period, message: "CoinStats is indexing this wallet's transaction history." });
      }
      if (!history.response.ok) {
        console.warn("KEXIUM CoinStats P&L history rejected:", history.response.status, errorText(history.payload?.message || history.payload?.error));
        return res.status(502).json({ ok: false, pnlStatus: "error", providerStatus: history.response.status, error: history.payload?.message || history.payload?.error || ("CoinStats P&L request failed (" + history.response.status + ").") });
      }

      const meta = history.payload?.meta || null;
      const lastSyncedAt = meta?.lastSyncedAt || null;
      const lastSyncedMs = lastSyncedAt ? Date.parse(lastSyncedAt) : NaN;
      const syncAgeMs = Number.isFinite(lastSyncedMs) ? Date.now() - lastSyncedMs : null;
      const maxFreshAgeMs = 15 * 60 * 1000;
      const timestampVerified = Number.isFinite(syncAgeMs) && syncAgeMs >= -60000;
      const isFresh = timestampVerified && syncAgeMs <= maxFreshAgeMs;

      if (!isFresh) {
        const until = pnlSyncRequested.get(address) || 0;
        if (until <= Date.now()) {
          const sync = await coinStatsRequest("/wallet/transactions?" + statusQuery.toString(), { method: "PATCH" });
          if (sync.response.ok || sync.response.status === 409) {
            pnlSyncRequested.set(address, Date.now() + 15 * 60 * 1000);
            pnlSyncPendingUntil.set(address, Date.now() + 45000);
            console.info("KEXIUM CoinStats wallet sync requested for stale P&L:", {
              lastSyncedAt, syncAgeMs, providerStatus: sync.response.status
            });
            return res.status(200).json({ ok: true, pnlStatus: "syncing", period,
              lastSyncedAt, message: "CoinStats returned an old wallet snapshot. KEXIUM requested a refresh and is waiting for updated data." });
          }
          pnlSyncRequested.set(address, Date.now() + 15 * 60 * 1000);
          console.warn("KEXIUM CoinStats refresh request rejected:", sync.response.status,
            errorText(sync.payload?.message || sync.payload?.error));
        }
        return res.status(200).json({ ok: true, pnlStatus: "stale", period, points: [],
          lastSyncedAt, syncAgeMs,
          message: timestampVerified
            ? "CoinStats wallet data is older than 15 minutes. KEXIUM is hiding the stale P&L rather than presenting it as current."
            : "CoinStats did not provide a verifiable wallet sync timestamp. KEXIUM is hiding the P&L until freshness can be confirmed." });
      }

      const points = Array.isArray(history.payload?.result) ? history.payload.result : [];
      const data = { ok: true, pnlStatus: points.length ? "ready" : "empty", period, points, meta,
        providerStatus: history.response.status, pointCount: points.length,
        lastSyncedAt, syncAgeMs, freshness: "verified",
        message: points.length ? null : "CoinStats reports no historical P&L points for this wallet and selected period. The wallet may not have enough indexed history for this range." };
      console.info("KEXIUM CoinStats P&L history result:", { period, pointCount: points.length,
        providerStatus: history.response.status, lastSyncedAt, syncAgeMs });
      pnlCache.set(cacheKey, { data, expiresAt: Date.now() + 5 * 60 * 1000 });
      return res.status(200).json(data);
    } catch (error) {
      console.warn("KEXIUM CoinStats P&L request failed:", errorText(error));
      return res.status(502).json({ ok: false, pnlStatus: "error", error: errorText(error) });
    }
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


async function readWalletSnapshotCurve(address, period = "24H") {
  const db = getSnapshotDb();
  if (!db) return { ok:true, points:[], pointCount:0, coverageComplete:false,
    curveSource:"KEXIUM stored wallet snapshots",
    curveMessage:"Wallet snapshot storage is not configured on this test service." };
  const days = period === "24H" ? 1 : period === "7D" ? 7 : 30;
  const rows = await db`WITH cutoff AS (
      SELECT NOW() - (${days}::text || ' days')::interval AS at
    ), baseline AS (
      SELECT s.captured_at, s.portfolio_value_usd, s.priced_token_count,
        s.unpriced_token_count, s.valuation_status, s.pricing_source
      FROM wallet_pnl_snapshots s, cutoff c
      WHERE s.wallet_address = ${address} AND s.captured_at < c.at
      ORDER BY s.captured_at DESC LIMIT 1
    ), window_rows AS (
      SELECT s.captured_at, s.portfolio_value_usd, s.priced_token_count,
        s.unpriced_token_count, s.valuation_status, s.pricing_source
      FROM wallet_pnl_snapshots s, cutoff c
      WHERE s.wallet_address = ${address} AND s.captured_at >= c.at
      ORDER BY s.captured_at ASC LIMIT 299
    )
    SELECT * FROM (
      SELECT * FROM baseline
      UNION ALL
      SELECT * FROM window_rows
    ) history ORDER BY captured_at ASC LIMIT 300`;
  const usable = rows.filter(row => Number.isFinite(Number(row.portfolio_value_usd)) &&
    Number(row.portfolio_value_usd) >= 0);
  const now = Date.now(), cutoffMs = now - days * 24 * 60 * 60 * 1000;
  const first = usable[0] || null, latest = usable[usable.length - 1] || null;
  const firstAt = first ? new Date(first.captured_at).getTime() : null;
  const baselineNearWindow = firstAt != null && firstAt <= cutoffMs && cutoffMs - firstAt <= 30 * 60 * 1000;
  const windowPoints = usable.filter(row => new Date(row.captured_at).getTime() >= cutoffMs);
  const chartRows = baselineNearWindow && first ? [first, ...windowPoints] : windowPoints;
  const points = chartRows.map(row => ({
    date:new Date(row.captured_at).toISOString(),
    portfolioValue:Number(row.portfolio_value_usd),
    pricedAssets:Number(row.priced_token_count || 0) + 1,
    unpricedAssets:Number(row.unpriced_token_count || 0),
    valuationStatus:row.valuation_status || "partial"
  }));
  const allComplete = chartRows.length >= 2 && chartRows.every(row => row.valuation_status === "complete");
  const coverageComplete = baselineNearWindow && allComplete && !!latest;
  const baselineValue = coverageComplete ? Number(first.portfolio_value_usd) : null;
  const latestValue = coverageComplete ? Number(latest.portfolio_value_usd) : null;
  const periodChangeUsd = coverageComplete ? latestValue - baselineValue : null;
  const periodChangePercent = coverageComplete && baselineValue > 0 ? periodChangeUsd / baselineValue * 100 : null;
  let curveMessage;
  if (points.length < 2) curveMessage = points.length
    ? "KEXIUM has recorded the first portfolio snapshot. Keep Portfolio open or return later to collect another."
    : "KEXIUM is waiting for portfolio snapshots. A snapshot is recorded when you load Portfolio.";
  else if (!baselineNearWindow) curveMessage = "Historical snapshots are available, but there is not yet a snapshot close enough to the start of this period for a full-period comparison.";
  else if (!allComplete) curveMessage = "The chart includes recorded values, but some snapshots have incomplete token pricing. A reliable period comparison is withheld.";
  else curveMessage = "Verified portfolio value snapshots for the selected period.";
  return {
    ok:true, points, pointCount:points.length, coverageComplete,
    periodChangeUsd, periodChangePercent,
    curveSource:"KEXIUM stored portfolio snapshots",
    coverage:{
      snapshots:points.length, requiredSnapshots:2,
      baselineAt:baselineNearWindow ? first.captured_at : null,
      firstSnapshotAt:points[0]?.date || null,
      latestSnapshotAt:points[points.length-1]?.date || null,
      completeSnapshots:chartRows.filter(row => row.valuation_status === "complete").length,
      partialSnapshots:chartRows.filter(row => row.valuation_status !== "complete").length
    },
    curveMessage
  };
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

  if (req.query?.memecoinProbe === "1") {
    res.setHeader("Cache-Control", "no-store");
    const probeAddress = String(req.query?.address || "").trim();
    if (probeAddress !== "F2SuErm4MviWJ2HzKXk2nuzBC6xe883CFWUDCPz6cyWm")
      return res.status(403).json({ error: "This diagnostic is restricted to the selected test wallet." });
    const apiKey = process.env.MEMECOIN_API_KEY;
    if (!apiKey) return res.status(503).json({ ok: false, provider: "Memecoin API", error: "MEMECOIN_API_KEY is not configured" });
    try {
      const response = await fetch("https://api.crypto2api.com/v1/crypto/wallet/" +
        encodeURIComponent(probeAddress) + "/pnl?chain=solana&days=1", {
        headers: { accept: "application/json", authorization: "Bearer " + apiKey },
        signal: AbortSignal.timeout(20000)
      });
      const payload = await response.json().catch(() => ({}));
      const data = payload?.data || null;
      return res.status(200).json({
        ok: response.ok, provider: "Memecoin API", httpStatus: response.status,
        wallet: probeAddress, window: "24H", days: 1,
        realized_usd: data?.realized_usd ?? null,
        unrealized_usd: data?.unrealized_usd ?? null,
        total_usd: data?.total_usd ?? null,
        transactions_read: data?.coverage?.transactions_read ?? null,
        transactions_in_window: data?.coverage?.transactions_in_window ?? null,
        trades: data?.coverage?.trades ?? null,
        coverageComplete: data?.coverage?.complete ?? null,
        oldest_read_at: data?.coverage?.oldest_read_at ?? null,
        method: data?.method ?? null, note: data?.note ?? null,
        cost_usd: payload?.cost_usd ?? null, balance_usd: payload?.balance_usd ?? null,
        cached: payload?.cached ?? null, request_id: payload?.request_id ?? null,
        providerError: payload?.error || payload?.message || null
      });
    } catch (error) {
      console.warn("KEXIUM Memecoin API 24H P&L probe failed:", errorText(error));
      return res.status(502).json({ ok: false, provider: "Memecoin API", error: errorText(error) });
    }
  }

  if (req.query?.zerionProbe === "1") {
    res.setHeader("Cache-Control", "no-store");
    const probeAddress = String(req.query?.address || "").trim();
    if (probeAddress !== "F2SuErm4MviWJ2HzKXk2nuzBC6xe883CFWUDCPz6cyWm")
      return res.status(403).json({ error: "This diagnostic is restricted to the selected test wallet." });
    const apiKey = process.env.ZERION_API_KEY;
    if (!apiKey) return res.status(503).json({ ok: false, provider: "Zerion", error: "ZERION_API_KEY is not configured" });
    const till = Date.now();
    const since = till - 24 * 60 * 60 * 1000;
    try {
      const response = await fetch("https://api.zerion.io/v1/wallets/" + encodeURIComponent(probeAddress) +
        "/pnl?since=" + since + "&till=" + till + "&currency=usd", {
        headers: { accept: "application/json", authorization: "Basic " + btoa(apiKey + ":") },
        signal: AbortSignal.timeout(15000)
      });
      const payload = await response.json().catch(() => ({}));
      const attributes = payload?.data?.attributes || payload?.data || null;
      return res.status(200).json({
        ok: response.ok, provider: "Zerion", httpStatus: response.status,
        wallet: probeAddress, window: "24H", since, till,
        trackedWalletRequirement: "Zerion PnL endpoint only supports wallets it tracks",
        responseKeys: Object.keys(payload || {}).slice(0, 20),
        dataType: Array.isArray(payload?.data) ? "array" : typeof payload?.data,
        dataKeys: payload?.data && typeof payload.data === "object" ? Object.keys(payload.data).slice(0, 20) : [],
        attributes,
        providerError: payload?.errors || payload?.detail || payload?.message || null
      });
    } catch (error) {
      console.warn("KEXIUM Zerion 24H P&L probe failed:", errorText(error));
      return res.status(502).json({ ok: false, provider: "Zerion", error: errorText(error) });
    }
  }

  if (req.query?.solscanProbe === "1") {
    res.setHeader("Cache-Control", "no-store");
    const probeAddress = String(req.query?.address || "").trim();
    // Public, read-only test is restricted to the explicitly selected public test wallet.
    if (probeAddress !== "F2SuErm4MviWJ2HzKXk2nuzBC6xe883CFWUDCPz6cyWm")
      return res.status(403).json({ error: "This diagnostic is restricted to the selected test wallet." });
    const apiKey = process.env.SOLSCAN_API_KEY;
    if (!apiKey) return res.status(503).json({ ok: false, error: "Solscan API key is not configured" });
    const now = Math.floor(Date.now() / 1000);
    const params = new URLSearchParams({ address: probeAddress, from_time: String(now - 86400), to_time: String(now), limit: "10" });
    try {
      const response = await fetch("https://pro-api.solscan.io/playground/account/transactions/enhanced?" + params.toString(), {
        headers: { accept: "application/json", token: apiKey },
        signal: AbortSignal.timeout(12000)
      });
      const payload = await response.json().catch(() => ({}));
      const data = payload?.data;
      const rows = Array.isArray(payload) ? payload :
        Array.isArray(data) ? data :
        Array.isArray(data?.transactions) ? data.transactions :
        Array.isArray(payload?.transactions) ? payload.transactions : [];
      return res.status(200).json({
        ok: response.ok, provider: "Solscan", httpStatus: response.status,
        wallet: probeAddress, window: "24H", providerSuccess: payload?.success ?? null,
        topLevelKeys: Object.keys(payload || {}).slice(0, 12),
        dataType: Array.isArray(data) ? "array" : data === null ? "null" : typeof data,
        dataKeys: data && !Array.isArray(data) && typeof data === "object" ? Object.keys(data).slice(0, 12) : [],
        returnedTransactions: rows.length,
        hasCursor: !!(payload?.cursor || payload?.next || payload?.pagination?.cursor || data?.cursor),
        providerErrors: payload?.errors || null,
        providerMessage: response.ok ? null : (payload?.message || payload?.error || "Solscan rejected the request")
      });
    } catch (error) {
      console.warn("KEXIUM Solscan probe failed:", errorText(error));
      return res.status(502).json({ ok: false, provider: "Solscan", error: errorText(error) });
    }
  }

  const address = String(req.query?.address || "").trim();
  if (!BASE58.test(address)) return res.status(400).json({ error: "A valid Solana public address is required" });

  if (req.query?.investment === "1") {
    res.setHeader("Cache-Control", "private, no-store");
    try { return res.status(200).json(await calculateTotalInvested(address)); }
    catch (error) {
      console.warn("KEXIUM total-invested calculation failed:", errorText(error));
      return res.status(200).json({ ok:true, totalInvestedUsd:null, complete:false });
    }
  }

  if (req.query?.history === "1") {
    res.setHeader("Cache-Control", "private, no-store");
    const period = String(req.query?.period || "24H").toUpperCase();
    if (!["24H","7D","30D"].includes(period))
      return res.status(400).json({ ok:false, error:"Unsupported snapshot history period" });
    try {
      return res.status(200).json(await readWalletSnapshotCurve(address, period));
    } catch (error) {
      console.warn("KEXIUM portfolio snapshot history read failed:", errorText(error));
      return res.status(200).json({ ok:true, points:[], pointCount:0, coverageComplete:false,
        curveMessage:"Stored portfolio history is temporarily unavailable." });
    }
  }


  if (req.query?.pnl === "1") {
    res.setHeader("Cache-Control", "no-store");
    const period = String(req.query?.period || "7D").toUpperCase();
    if (!["24H","7D","30D"].includes(period))
      return res.status(400).json({ error: "Unsupported P&L period" });
    if (period === "24H") {
      const requestedProvider = String(req.query?.provider || "").toLowerCase();
      // Explicit provider probe: expose the existing CoinStats 24H history path
      // without changing the default on-chain ledger or its production behavior.
      if (requestedProvider === "coinstats") {
        return coinStatsPnlHandler(address, "24H", res);
      }
      // Restore the previously working 24H headline source: Memecoin API.
      // Its aggregate reports actual 24H trading P&L; fees are excluded.
      if (requestedProvider === "memecoin") {
        return memecoinPnlHandler(address, res);
      }
      if (requestedProvider === "solscan") {
        try { return res.status(200).json(await reconstructSolscan24hPnl(address)); }
        catch (error) {
          console.warn("KEXIUM Solscan 24H P&L reconstruction failed:", errorText(error));
          return res.status(200).json({ ok:true, pnlStatus:"partial", source:"Solscan + KEXIUM",
            period:"24H", points:[], error:errorText(error),
            message:"Solscan could not complete the independent 24-hour reconstruction." });
        }
      }
      try { return res.status(200).json(await reconstructOnchain24hPnl(address)); }
      catch (error) {
        console.warn("KEXIUM on-chain 24H P&L ledger failed:", errorText(error));
        return res.status(200).json({ ok:true, pnlStatus:"partial", source:"KEXIUM on-chain trade ledger",
          period:"24H", points:[], summary:null,
          message:"KEXIUM could not complete the verified on-chain trade reconstruction: " + errorText(error) });
      }
    }
    try {
      const data = await reconstructHistoricalWalletPnl(address, period);
      return res.status(200).json(data);
    } catch (error) {
      console.warn("KEXIUM historical wallet reconstruction failed:", errorText(error));
      return res.status(200).json({ ok:true, pnlStatus:"partial", source:"KEXIUM",
        period, points:[], message:"KEXIUM could not complete the historical reconstruction: " + errorText(error) });
    }
  }

  if (req.query?.transaction === "1") {
    res.setHeader("Cache-Control", "no-store");
    // Wallet DNA's isolated test service has no private RPC credentials.
    // Reuse the already-configured Wallet Tracker TEST API as a read-only
    // transaction-detail provider; this does not change that service or production.
    const upstreamBase = String(process.env.WALLET_DNA_UPSTREAM_URL || "").trim();
    if (upstreamBase) {
      try {
        const upstreamUrl = new URL("/api/wallet-intelligence", upstreamBase);
        upstreamUrl.searchParams.set("address", address);
        upstreamUrl.searchParams.set("transaction", "1");
        upstreamUrl.searchParams.set("signature", String(req.query?.signature || "").trim());
        const upstreamResponse = await fetch(upstreamUrl, {
          headers: { accept: "application/json" },
          cache: "no-store",
          signal: AbortSignal.timeout(60000)
        });
        const upstreamPayload = await upstreamResponse.json().catch(() => ({}));
        if (upstreamResponse.ok && upstreamPayload?.ok && upstreamPayload.transaction) {
          return res.status(200).json(upstreamPayload);
        }
        console.warn("KEXIUM Wallet DNA upstream transaction detail returned:", upstreamResponse.status);
      } catch (upstreamError) {
        console.warn("KEXIUM Wallet DNA upstream transaction detail failed:", errorText(upstreamError));
      }
    }
    const signature = String(req.query?.signature || "").trim();
    if (!SIGNATURE_BASE58.test(signature)) {
      return res.status(400).json({ ok: false, error: "A valid Solana transaction signature is required." });
    }
    try {
      const transaction = await fetchWalletTransactionDetails(address, signature);
      if (!transaction) {
        return res.status(404).json({ ok: false, error: "Transaction details are unavailable or this transaction does not involve the requested wallet." });
      }
      return res.status(200).json({ ok: true, address, transaction });
    } catch (error) {
      console.warn("KEXIUM on-demand wallet transaction detail failed:", errorText(error));
      return res.status(502).json({ ok: false, error: "The transaction provider is temporarily unavailable. Please retry." });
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

  const portfolioFast = req.query?.portfolio === "1";
  const cacheKey = portfolioFast ? "portfolio:" + address : address;
  const cached = responseCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    responseCache.delete(address);
    responseCache.set(address, cached);
    return res.status(200).json(cached.data);
  }
  if (inFlight.has(cacheKey)) {
    try { return res.status(200).json(await inFlight.get(cacheKey)); }
    catch (error) {
      return res.status(error.statusCode || 502).json(error.payload || { error: errorText(error) });
    }
  }

  const pending = buildWalletResponse(address, portfolioFast ? { includeTransactions: true, signatureLimit: 100 } : {});
  inFlight.set(cacheKey, pending);
  try {
    const data = await pending;
    await persistWalletSnapshot(data);
    responseCache.set(cacheKey, { data, expiresAt: Date.now() + CACHE_TTL_MS });
    while (responseCache.size > CACHE_MAX_ENTRIES) responseCache.delete(responseCache.keys().next().value);
    return res.status(200).json(data);
  } catch (error) {
    console.error("KEXIUM wallet intelligence provider failure:", error?.payload?.sourceStatus || errorText(error));
    return res.status(error.statusCode || 502).json(error.payload || {
      error: "Wallet data service encountered an internal error. Please retry.",
      detail: errorText(error)
    });
  } finally {
    inFlight.delete(cacheKey);
  }
}
