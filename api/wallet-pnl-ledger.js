const SWAP_PROGRAMS = new Map([
  ["JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4", "Jupiter"],
  ["675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8", "Raydium AMM v4"],
  ["CAMMCzo5YL8w4VFF8KVHrk22GGUsp5VTaW7grrKgrWqK", "Raydium CLMM"],
  ["CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C", "Raydium CPMM"],
  ["LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj", "Raydium LaunchLab"],
  ["pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA", "PumpSwap"],
  ["6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", "Pump.fun"],
  ["LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo", "Meteora DLMM"],
  ["cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG", "Meteora DAMM v2"],
  ["Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB", "Meteora Pools"],
  ["whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", "Orca Whirlpool"],
  ["PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY", "Phoenix"]
]);

export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const STABLE_MINTS = new Set([
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"
]);
export const QUOTE_MINTS = new Set([SOL_MINT, ...STABLE_MINTS]);

function keyOf(value) {
  if (typeof value === "string") return value;
  return value?.pubkey || value?.toBase58?.() || "";
}

export function transactionProgramIds(tx) {
  const ids = new Set();
  const instructions = tx?.transaction?.message?.instructions || [];
  for (const instruction of instructions) {
    const id = keyOf(instruction?.programId);
    if (id) ids.add(id);
  }
  for (const group of tx?.meta?.innerInstructions || []) {
    for (const instruction of group?.instructions || []) {
      const id = keyOf(instruction?.programId);
      if (id) ids.add(id);
    }
  }
  return [...ids];
}

export function ownerAssetDeltas(tx, owner) {
  const amounts = new Map();
  for (const row of tx?.meta?.preTokenBalances || []) {
    if (row.owner !== owner || !row.mint) continue;
    const amount = Number(row.uiTokenAmount?.uiAmountString ??
      (Number(row.uiTokenAmount?.amount || 0) / Math.pow(10, Number(row.uiTokenAmount?.decimals || 0))));
    if (Number.isFinite(amount)) amounts.set(row.mint, (amounts.get(row.mint) || 0) - amount);
  }
  for (const row of tx?.meta?.postTokenBalances || []) {
    if (row.owner !== owner || !row.mint) continue;
    const amount = Number(row.uiTokenAmount?.uiAmountString ??
      (Number(row.uiTokenAmount?.amount || 0) / Math.pow(10, Number(row.uiTokenAmount?.decimals || 0))));
    if (Number.isFinite(amount)) amounts.set(row.mint, (amounts.get(row.mint) || 0) + amount);
  }
  return [...amounts.entries()].map(([mint, amount]) => ({ mint, amount }))
    .filter(item => Number.isFinite(item.amount) && Math.abs(item.amount) > 1e-12);
}

function hasUnrelatedNativeTransfers(tx) {
  const instructions = [
    ...(tx?.transaction?.message?.instructions || []),
    ...(tx?.meta?.innerInstructions || []).flatMap(group => group?.instructions || [])
  ];
  return instructions.some(ix => {
    const program = ix?.program;
    const type = String(ix?.parsed?.type || "").toLowerCase();
    return program === "system" && (type.includes("transfer") || type.includes("createaccount"));
  });
}

/**
 * Strictly recognises swaps only when a known DEX/aggregator program executed,
 * the wallet has one non-quote asset delta, and exactly one quote asset delta.
 * Ambiguous multi-asset, transfer-mixed and failed transactions are excluded.
 */
export function decodeWalletSwap({ tx, owner, blockTime, solDelta = 0, feeSol = 0 }) {
  if (!tx?.meta || tx.meta.err) return null;
  const programIds = transactionProgramIds(tx);
  const venue = programIds.map(id => SWAP_PROGRAMS.get(id)).find(Boolean);
  if (!venue) return null;

  const deltas = ownerAssetDeltas(tx, owner);
  const nonQuote = deltas.filter(item => !QUOTE_MINTS.has(item.mint));
  if (nonQuote.length !== 1) return null;
  const token = nonQuote[0];
  if (token.amount === 0) return null;

  const quoteDeltas = deltas.filter(item => QUOTE_MINTS.has(item.mint) && Math.abs(item.amount) > 1e-12);
  let quoteMint = null, quoteAmount = 0;
  if (quoteDeltas.length === 1) {
    quoteMint = quoteDeltas[0].mint;
    quoteAmount = quoteDeltas[0].amount;
  } else if (quoteDeltas.length === 0 && Math.abs(solDelta + feeSol) > 1e-9 &&
      !hasUnrelatedNativeTransfers(tx)) {
    quoteMint = SOL_MINT;
    // Add back the network fee to isolate the swap's native SOL movement.
    quoteAmount = solDelta + feeSol;
  } else {
    return null;
  }

  if ((token.amount > 0 && quoteAmount >= 0) || (token.amount < 0 && quoteAmount <= 0)) return null;
  const side = token.amount > 0 ? "buy" : "sell";
  const quoteAmountAbs = Math.abs(quoteAmount);
  if (!Number.isFinite(quoteAmountAbs) || quoteAmountAbs <= 0) return null;
  return {
    venue, side, mint: token.mint, tokenAmount: Math.abs(token.amount),
    quoteMint, quoteAmount: quoteAmountAbs,
    blockTime: Number(blockTime || tx.blockTime || 0),
    feeSol: Math.max(0, Number(feeSol || 0))
  };
}

/**
 * FIFO ledger. Every buy must have a verifiable USD quote. A sell without
 * enough recorded inventory is explicitly incomplete rather than assigned
 * a fabricated zero cost basis.
 */
function candlePriceAt(candles, timestamp) {
  if (!Array.isArray(candles) || !candles.length) return null;
  let low = 0, high = candles.length - 1, found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (candles[mid].time <= timestamp) { found = mid; low = mid + 1; }
    else high = mid - 1;
  }
  if (found < 0 || timestamp - candles[found].time > 2 * 3600000) return null;
  return Number(candles[found].close) > 0 ? Number(candles[found].close) : null;
}

export function calculateFifoLedger(events, { currentHoldings = new Map(), currentPrices = new Map(),
  historicalPrices = new Map(), networkFees = [], startTime = 0, endTime = Date.now() } = {}) {
  const lots = new Map();
  let realizedUsd = 0, realizedInWindow = 0, feesUsd = 0, feesInWindow = 0, trades = 0, incomplete = false;\n  const feeRows = [...networkFees].sort((a,b) => a.blockTime - b.blockTime);\n  let feeIndex = 0;
  const sorted = [...events].sort((a,b) => a.blockTime - b.blockTime);
  const timeline = [];
  timeline.push(startTime);\n  for (let time = Math.ceil(startTime / 3600000) * 3600000; time <= endTime; time += 3600000) {\n    if (time > startTime) timeline.push(time);\n  }
  if (!timeline.length || timeline[timeline.length - 1] < endTime) timeline.push(endTime);
  const points = [];
  let eventIndex = 0, realizedInWindow = 0, feesInWindow = 0, openingUnrealized = null;

  function unrealizedAt(timestamp) {
    let value = 0;
    for (const [mint, queue] of lots.entries()) {
      const amount = queue.reduce((sum, lot) => sum + lot.amount, 0);
      if (amount <= 1e-10) continue;
      const price = candlePriceAt(historicalPrices.get(mint), timestamp);
      if (price == null) return null;
      const basis = queue.reduce((sum, lot) => sum + lot.amount * lot.unitCostUsd, 0);
      value += amount * price - basis;
    }
    return value;
  }

  for (const timestamp of timeline) {
    while (feeIndex < feeRows.length && feeRows[feeIndex].blockTime * 1000 <= timestamp) {\n      const fee = feeRows[feeIndex++];\n      const feeUsd = Number(fee.feeSol || 0) * Number(fee.solPriceUsd || 0);\n      if (!Number.isFinite(feeUsd) || (fee.feeSol > 0 && !fee.solPriceUsd)) incomplete = true;\n      else { feesUsd += feeUsd; if (fee.blockTime * 1000 >= startTime) feesInWindow += feeUsd; }\n    }\n    while (eventIndex < sorted.length && sorted[eventIndex].blockTime * 1000 <= timestamp) {
      const event = sorted[eventIndex++];
      const quoteUsd = event.quoteMint === SOL_MINT
        ? event.quoteAmount * Number(event.solPriceUsd || 0)
        : STABLE_MINTS.has(event.quoteMint) ? event.quoteAmount : null;
      if (!Number.isFinite(quoteUsd) || quoteUsd <= 0) { incomplete = true; continue; }
      const feeUsd = Number(event.feeSol || 0) * Number(event.solPriceUsd || 0);
      const queue = lots.get(event.mint) || [];
      if (event.side === "buy") {
        queue.push({ amount: event.tokenAmount, unitCostUsd: quoteUsd / event.tokenAmount });
        lots.set(event.mint, queue);
      } else {
        let remaining = event.tokenAmount, cost = 0;
        while (remaining > 1e-10 && queue.length) {
          const lot = queue[0], used = Math.min(remaining, lot.amount);
          cost += used * lot.unitCostUsd;
          lot.amount -= used;
          remaining -= used;
          if (lot.amount <= 1e-10) queue.shift();
        }
        if (remaining > 1e-8) incomplete = true;
        else {
          realizedUsd += quoteUsd - cost;
          if (event.blockTime * 1000 >= startTime) realizedInWindow += quoteUsd - cost;
        }
      }
      if (Number.isFinite(feeUsd)) {
        feesUsd += feeUsd;
        if (event.blockTime * 1000 >= startTime) feesInWindow += feeUsd;
      }
      trades++;
    }
    const unrealized = unrealizedAt(timestamp);
    if (timestamp === timeline[0]) openingUnrealized = unrealized;
    if (unrealized == null || openingUnrealized == null) {
      points.push({ date:new Date(timestamp).toISOString(), profitLoss:null, profitLossPercent:null });
      incomplete = true;
    } else {
      const profitLoss = realizedInWindow + unrealized - openingUnrealized - feesInWindow;
      points.push({ date:new Date(timestamp).toISOString(), profitLoss,
        profitLossPercent:null });
    }
  }

  let unrealizedUsd = 0;
  const positions = [];
  for (const [mint, rawAmount] of currentHoldings.entries()) {
    const amount = Number(rawAmount || 0);
    if (amount <= 0) continue;
    const queue = lots.get(mint) || [];
    const ledgerAmount = queue.reduce((sum, lot) => sum + lot.amount, 0);
    if (Math.abs(ledgerAmount - amount) > Math.max(1e-7, amount * 0.002)) {
      incomplete = true;
      continue;
    }
    const basis = queue.reduce((sum, lot) => sum + lot.amount * lot.unitCostUsd, 0);
    const price = Number(currentPrices.get(mint) || 0);
    if (!price || !Number.isFinite(price)) { incomplete = true; continue; }
    const value = amount * price;
    unrealizedUsd += value - basis;
    positions.push({ mint, amount, basisUsd:basis, valueUsd:value, unrealizedUsd:value-basis });
  }
  const latestPoint = [...points].reverse().find(point => Number.isFinite(point.profitLoss));
  return {
    realizedUsd: realizedUsd - feesUsd,
    realizedBeforeFeesUsd: realizedUsd,
    unrealizedUsd,
    totalUsd: realizedUsd + unrealizedUsd - feesUsd,
    windowTotalUsd: latestPoint?.profitLoss ?? null,
    feesUsd, trades, incomplete, positions, points
  };
}

export const supportedSwapProgramIds = () => [...SWAP_PROGRAMS.keys()];
