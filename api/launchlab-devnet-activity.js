import { Connection, PublicKey } from "@solana/web3.js";

const RPC = "https://api.devnet.solana.com";
const MINT = "C77hP7HRRnYwgYYi36mcia89ZWJCs4WsiuGtStG9kBdE";
const POOL = new PublicKey("B58Tp7EhSZHV4ANubh5ZqgxtBsQauhu577ZD7R1SMpiB");
const connection = new Connection(RPC, "confirmed");
const DECIMALS = 6;
const LIMIT = 12;
const RPC_CACHE_MS = 15000;
let cachedAt = 0;
let cachedEvents = [];
let inflight = null;

function tokenDeltaForFeePayer(transaction) {
  const feePayer = transaction?.transaction?.message?.accountKeys?.[0]?.pubkey?.toBase58?.()
    || String(transaction?.transaction?.message?.accountKeys?.[0]?.pubkey || "");
  if (!feePayer) return 0n;
  const totals = new Map();
  for (const balance of transaction?.meta?.preTokenBalances || []) {
    if (balance.mint !== MINT || balance.owner !== feePayer) continue;
    totals.set("pre", (totals.get("pre") || 0n) + BigInt(balance.uiTokenAmount?.amount || "0"));
  }
  for (const balance of transaction?.meta?.postTokenBalances || []) {
    if (balance.mint !== MINT || balance.owner !== feePayer) continue;
    totals.set("post", (totals.get("post") || 0n) + BigInt(balance.uiTokenAmount?.amount || "0"));
  }
  return (totals.get("post") || 0n) - (totals.get("pre") || 0n);
}

function formatTokenAmount(raw) {
  const value = raw < 0n ? -raw : raw;
  const scale = 10n ** BigInt(DECIMALS);
  const whole = value / scale;
  const fraction = (value % scale).toString().padStart(DECIMALS, "0").slice(0, 4).replace(/0+$/, "");
  return fraction ? whole.toString() + "." + fraction : whole.toString();
}

function parseActivity(signatureInfo, transaction) {
  if (!transaction?.meta || transaction.meta.err) return null;
  const delta = tokenDeltaForFeePayer(transaction);
  if (delta === 0n) return null;
  const logs = transaction.meta.logMessages || [];
  const instructionText = logs.join(" ");
  const instruction = instructionText.match(/Instruction:\s*(buy|sell)/i)?.[1]?.toLowerCase();
  const side = instruction || (delta > 0n ? "buy" : "sell");
  if ((side === "buy" && delta < 0n) || (side === "sell" && delta > 0n)) return null;
  const feePayer = transaction.transaction.message.accountKeys[0].pubkey.toBase58();
  return {
    signature: signatureInfo.signature,
    side,
    wallet: feePayer,
    tokenAmount: formatTokenAmount(delta),
    blockTime: signatureInfo.blockTime || transaction.blockTime || null,
    slot: signatureInfo.slot
  };
}

async function loadActivities() {
  const signatures = await connection.getSignaturesForAddress(POOL, { limit: 40 }, "confirmed");
  const candidates = signatures.filter(item => !item.err).slice(0, 12);
  if (!candidates.length) return [];
  const transactions = await connection.getParsedTransactions(
    candidates.map(item => item.signature),
    { commitment: "confirmed", maxSupportedTransactionVersion: 0 }
  );
  const events = [];
  const seenSignatures = new Set();
  for (let index = 0; index < candidates.length; index += 1) {
    const event = parseActivity(candidates[index], transactions[index]);
    if (!event || !event.signature || seenSignatures.has(event.signature)) continue;
    seenSignatures.add(event.signature);
    events.push(event);
    if (events.length >= LIMIT) break;
  }
  return events;
}

export default async function launchlabDevnetActivityHandler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method not allowed" });
  try {
    if (Date.now() - cachedAt < RPC_CACHE_MS) {
      return res.status(200).json({ ok: true, network: "devnet", mint: MINT, poolId: POOL.toBase58(), events: cachedEvents, checkedAt: new Date(cachedAt).toISOString() });
    }
    if (!inflight) {
      inflight = loadActivities().then(events => {
        if (events.length) cachedEvents = events;
        cachedAt = Date.now();
        return cachedEvents;
      }).finally(() => { inflight = null; });
    }
    const events = await inflight;
    return res.status(200).json({ ok: true, network: "devnet", mint: MINT, poolId: POOL.toBase58(), events, checkedAt: new Date(cachedAt).toISOString() });
  } catch (error) {
    console.error("KEXIUM LaunchLab activity read failed:", error?.message || error);
    // If Devnet RPC is throttling, serve the last known confirmed swaps instead of failing.
    if (cachedEvents.length) {
      cachedAt = Date.now();
      return res.status(200).json({ ok: true, network: "devnet", mint: MINT, poolId: POOL.toBase58(), events: cachedEvents, checkedAt: new Date(cachedAt).toISOString(), stale: true });
    }
    return res.status(502).json({ ok: false, network: "devnet", error: "Could not load confirmed CFX LaunchLab activity from Solana Devnet." });
  }
}
