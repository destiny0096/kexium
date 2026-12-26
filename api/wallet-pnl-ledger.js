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
  for (const instruction of tx?.transaction?.message?.instructions || []) {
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

// Return owner-funded SOL outflows that are not part of the recognised DEX
// instruction. These include router tips/transfers and account-rent funding.
// They must be removed from the wallet's net SOL delta before using that delta
// as the swap quote; rejecting the whole transaction loses valid routed swaps.
function unrelatedNativeOutflowSol(tx, owner) {
  const allInstructions = [
    ...(tx?.transaction?.message?.instructions || []),
    ...(tx?.meta?.innerInstructions || []).flatMap(group => group?.instructions || [])
  ];
  const dexIds = new Set(transactionProgramIds(tx).filter(id => SWAP_PROGRAMS.has(id)));
  const dexAccounts = new Set();
  for (const instruction of allInstructions) {
    if (!dexIds.has(keyOf(instruction?.programId))) continue;
    for (const account of instruction?.accounts || []) {
      const key = keyOf(account);
      if (key) dexAccounts.add(key);
    }
  }

  let excludedLamports = 0;
  for (const instruction of allInstructions) {
    if (instruction?.program !== "system") continue;
    const type = String(instruction?.parsed?.type || "").toLowerCase();
    const info = instruction?.parsed?.info || {};
    const ownerFunded = info.source === owner || info.from === owner;
    if (!ownerFunded) continue;

    if (type.includes("createaccount")) {
      const lamports = Number(info.lamports);
      if (!Number.isFinite(lamports) || lamports < 0) return null;
      excludedLamports += lamports;
      continue;
    }
    if (type === "transfer") {
      const destination = info.destination;
      if (!destination || dexAccounts.has(destination)) continue;
      const lamports = Number(info.lamports);
      if (!Number.isFinite(lamports) || lamports < 0) return null;
      excludedLamports += lamports;
    }
  }
  return excludedLamports / 1e9;
}

export function decodeWalletSwap({ tx, owner, blockTime, solDelta = 0, feeSol = 0 }) {
  if (!tx?.meta || tx.meta.err) return null;
  const venue = transactionProgramIds(tx).map(id => SWAP_PROGRAMS.get(id)).find(Boolean);
  if (!venue) return null;

  const deltas = ownerAssetDeltas(tx, owner);
  const nonQuote = deltas.filter(item => !QUOTE_MINTS.has(item.mint));
  if (nonQuote.length !== 1) return null;
  const token = nonQuote[0];
  if (Math.abs(token.amount) <= 1e-12) return null;

  const quoteDeltas = deltas.filter(item => QUOTE_MINTS.has(item.mint) && Math.abs(item.amount) > 1e-12);
  let quoteMint = null, quoteAmount = 0;
  if (quoteDeltas.length === 1) {
    quoteMint = quoteDeltas[0].mint;
    quoteAmount = quoteDeltas[0].amount;
  } else if (quoteDeltas.length === 0 && Math.abs(solDelta + feeSol) > 1e-9) {
    const unrelatedOutflowSol = unrelatedNativeOutflowSol(tx, owner);
    if (unrelatedOutflowSol == null) return null;
    quoteMint = SOL_MINT;
    quoteAmount = solDelta + feeSol + unrelatedOutflowSol;
  } else return null;

  if ((token.amount > 0 && quoteAmount >= 0) || (token.amount < 0 && quoteAmount <= 0)) return null;
  const side = token.amount > 0 ? "buy" : "sell";
  const quoteAmountAbs = Math.abs(quoteAmount);
  if (!Number.isFinite(quoteAmountAbs) || quoteAmountAbs <= 0) return null;
  return {
    venue, side, mint:token.mint, tokenAmount:Math.abs(token.amount),
    quoteMint, quoteAmount:quoteAmountAbs,
    blockTime:Number(blockTime || tx.blockTime || 0)
  };
}

export function historicalCandlePriceAt(candles, timestamp) {
  if (!Array.isArray(candles) || !candles.length) return null;
  let low = 0, high = candles.length - 1, found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (candles[mid].time <= timestamp) { found = mid; low = mid + 1; }
    else high = mid - 1;
  }
  if (found < 0 || timestamp - candles[found].time > 2 * 3600000) return null;
  const price = Number(candles[found].close);
  return Number.isFinite(price) && price > 0 ? price : null;
}

export function calculateFifoLedger(events, {
  currentHoldings = new Map(), currentPrices = new Map(), historicalPrices = new Map(),
  networkFees = [], startTime = 0, endTime = Date.now()
} = {}) {
  const lots = new Map();
  let realizedInWindow = 0, feesInWindow = 0, trades = 0;
  let realizedIncomplete = false, openIncomplete = false, openingUnrealized = null;
  const feeRows = [...networkFees].sort((a,b) => a.blockTime - b.blockTime);
  const sorted = [...events].sort((a,b) => a.blockTime - b.blockTime);
  const timeline = [startTime];
  for (let time = Math.ceil(startTime / 3600000) * 3600000; time <= endTime; time += 3600000) {
    if (time > startTime) timeline.push(time);
  }
  if (timeline[timeline.length - 1] < endTime) timeline.push(endTime);
  const points = [];
  let eventIndex = 0, feeIndex = 0;

  function openPnlAt(timestamp) {
    let value = 0;
    for (const [mint, queue] of lots.entries()) {
      const amount = queue.reduce((sum, lot) => sum + lot.amount, 0);
      if (amount <= 1e-10) continue;
      const price = historicalCandlePriceAt(historicalPrices.get(mint), timestamp);
      if (price == null) return null;
      if (queue.some(lot => !Number.isFinite(lot.unitCostUsd))) return null;
      const basis = queue.reduce((sum, lot) => sum + lot.amount * lot.unitCostUsd, 0);
      value += amount * price - basis;
    }
    return value;
  }

  for (const timestamp of timeline) {
    while (eventIndex < sorted.length && sorted[eventIndex].blockTime * 1000 <= timestamp) {
      const event = sorted[eventIndex++];
      const quoteUsd = event.quoteMint === SOL_MINT
        ? event.quoteAmount * Number(event.solPriceUsd || 0)
        : STABLE_MINTS.has(event.quoteMint) ? event.quoteAmount : null;
      const quoteValid = Number.isFinite(quoteUsd) && quoteUsd > 0;
      const queue = lots.get(event.mint) || [];

      if (event.side === "buy") {
        queue.push({ amount:event.tokenAmount, unitCostUsd:quoteValid ? quoteUsd / event.tokenAmount : null });
        lots.set(event.mint, queue);
        if (!quoteValid) openIncomplete = true;
      } else if (event.side === "sell") {
        let remaining = event.tokenAmount, cost = 0, unknownCost = false;
        while (remaining > 1e-10 && queue.length) {
          const lot = queue[0], used = Math.min(remaining, lot.amount);
          if (Number.isFinite(lot.unitCostUsd)) cost += used * lot.unitCostUsd;
          else unknownCost = true;
          lot.amount -= used;
          remaining -= used;
          if (lot.amount <= 1e-10) queue.shift();
        }
        if (remaining > 1e-8 || unknownCost) {
          openIncomplete = true;
          if (event.blockTime * 1000 >= startTime) realizedIncomplete = true;
        }
        if (event.blockTime * 1000 >= startTime) {
          if (!quoteValid || remaining > 1e-8 || unknownCost) realizedIncomplete = true;
          else realizedInWindow += quoteUsd - cost;
        }
      }
      trades++;
    }

    while (feeIndex < feeRows.length && feeRows[feeIndex].blockTime * 1000 <= timestamp) {
      const fee = feeRows[feeIndex++];
      const feeUsd = Number(fee.feeSol || 0) * Number(fee.solPriceUsd || 0);
      if (!Number.isFinite(feeUsd) || (Number(fee.feeSol) > 0 && !fee.solPriceUsd)) realizedIncomplete = true;
      else feesInWindow += feeUsd;
    }

    const openPnl = openPnlAt(timestamp);
    if (timestamp === startTime) openingUnrealized = openPnl;
    const valid = openPnl != null && openingUnrealized != null && !openIncomplete;
    points.push({
      date:new Date(timestamp).toISOString(),
      profitLoss:valid ? realizedInWindow - feesInWindow + (openPnl - openingUnrealized) : null,
      profitLossPercent:null
    });
  }

  let currentUnrealized = 0;
  const positions = [];
  for (const [mint, rawAmount] of currentHoldings.entries()) {
    const amount = Number(rawAmount || 0);
    if (amount <= 0) continue;
    const queue = lots.get(mint) || [];
    const ledgerAmount = queue.reduce((sum, lot) => sum + lot.amount, 0);
    if (Math.abs(ledgerAmount - amount) > Math.max(1e-7, amount * 0.002)) {
      openIncomplete = true;
      continue;
    }
    if (queue.some(lot => !Number.isFinite(lot.unitCostUsd))) {
      openIncomplete = true;
      continue;
    }
    const basis = queue.reduce((sum, lot) => sum + lot.amount * lot.unitCostUsd, 0);
    const price = Number(currentPrices.get(mint) || 0);
    if (!price || !Number.isFinite(price)) { openIncomplete = true; continue; }
    const value = amount * price;
    currentUnrealized += value - basis;
    positions.push({ mint, amount, basisUsd:basis, valueUsd:value, unrealizedUsd:value-basis });
  }
  for (const [mint, queue] of lots.entries()) {
    const ledgerAmount = queue.reduce((sum, lot) => sum + lot.amount, 0);
    const currentAmount = Number(currentHoldings.get(mint) || 0);
    if (Math.abs(ledgerAmount - currentAmount) > Math.max(1e-7, currentAmount * 0.002)) openIncomplete = true;
  }

  const realizedWindowUsd = realizedInWindow - feesInWindow;
  const unrealizedWindowUsd = currentUnrealized - (openingUnrealized ?? 0);
  const realizedComplete = !realizedIncomplete;
  const openComplete = !openIncomplete && openingUnrealized != null;
  const complete = realizedComplete && openComplete && points.every(point => Number.isFinite(point.profitLoss));
  return {
    realizedWindowUsd,
    unrealizedWindowUsd:openComplete ? unrealizedWindowUsd : null,
    totalUsd:complete ? realizedWindowUsd + unrealizedWindowUsd : null,
    feesWindowUsd:feesInWindow, trades, realizedComplete, openComplete,
    incomplete:!complete, positions,
    points:complete ? points : []
  };
}

export const supportedSwapProgramIds = () => [...SWAP_PROGRAMS.keys()];
