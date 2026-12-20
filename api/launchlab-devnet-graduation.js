import { Connection, PublicKey } from "@solana/web3.js";
import {
  CpmmPoolInfoLayout,
  DEVNET_PROGRAM_ID,
  DEV_API_URLS,
  Raydium
} from "@raydium-io/raydium-sdk-v2";
import { isVerifiedCpmmPair, resolveGraduationStage } from "./launchlab-devnet-route.js";

const RPC = "https://api.devnet.solana.com";
const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
const CPMM_PROGRAM = DEVNET_PROGRAM_ID.CREATE_CPMM_POOL_PROGRAM;
const connection = new Connection(RPC, "confirmed");
const TEST_POOLS = new Map([
  ["C77hP7HRRnYwgYYi36mcia89ZWJCs4WsiuGtStG9kBdE", {
    mint: "C77hP7HRRnYwgYYi36mcia89ZWJCs4WsiuGtStG9kBdE",
    launchLabPoolId: "B58Tp7EhSZHV4ANubh5ZqgxtBsQauhu577ZD7R1SMpiB",
    symbol: "CFX", name: "KEXIUM CFX"
  }],
  ["ANY99Loyy6nv3PZJmfewJXzPrY6EgMyps1tLCkj1d6wN", {
    mint: "ANY99Loyy6nv3PZJmfewJXzPrY6EgMyps1tLCkj1d6wN",
    launchLabPoolId: "4UmrJgCA3Gxh85bA6uYiEsBB8mX7eiZsab3jTweDzN94",
    symbol: "KGT", name: "KEXIUM Graduation Test",
    cpmmPoolId: "HMmxQJFczpWiW6zPekSjj1GsbVoUoNU8MzcSBhteDF8U"
  }],
  ["AVa4vTzmMKGzLfK9CQiPWWNjCsYzTcsFMgaoMTaT7jBx", { mint: "AVa4vTzmMKGzLfK9CQiPWWNjCsYzTcsFMgaoMTaT7jBx", launchLabPoolId: "EW5SETa4HdNRt52sFFtH5eFid38WgrrZbumi9A4B5LNb", symbol: "KGT2", name: "KEXIUM Graduation Test 2" }]
]);

function percent(numerator, denominator) {
  const n = BigInt(String(numerator ?? 0));
  const d = BigInt(String(denominator ?? 0));
  if (d <= 0n) return null;
  return Number((n * 10000n) / d) / 100;
}
function amount(value) {
  return String(value?.toString?.() ?? value ?? "0");
}
let sdkPromise = null;
async function loadRaydium() {
  if (!sdkPromise) {
    sdkPromise = Raydium.load({
      connection,
      owner: new PublicKey("HYKSfEPoDr3BbPpd8927t9Z8CCBV41evkuTJeKo1aXBM"),
      cluster: "devnet",
      disableFeatureCheck: true,
      disableLoadToken: true,
      blockhashCommitment: "confirmed",
      apiRequestTimeout: 10000,
      urlConfigs: {
        ...DEV_API_URLS,
        BASE_HOST: "https://api-v3-devnet.raydium.io",
        OWNER_BASE_HOST: "https://owner-v1-devnet.raydium.io",
        SWAP_HOST: "https://transaction-v1-devnet.raydium.io",
        CPMM_LOCK: "https://dynamic-ipfs-devnet.raydium.io/lock/cpmm/position"
      }
    }).catch(error => { sdkPromise = null; throw error; });
  }
  return sdkPromise;
}
const statusCache = new Map();
const STATUS_CACHE_MS = 15000;
const STATUS_ERROR_CACHE_MS = 20000;
async function findGraduatedCpmmPool(raydium, mint, knownPoolId) {
  // Prefer the already-verified pool ID for graduated test tokens. This avoids
  // expensive program-wide scans against the public Devnet RPC.
  if (knownPoolId) {
    const found = await raydium.cpmm.getPoolInfoFromRpc(knownPoolId);
    const pool = found?.poolInfo;
    if (!pool) throw new Error("Known CPMM pool could not be loaded");
    const pair = [pool.mintA.address, pool.mintB.address];
    if (!isVerifiedCpmmPair(pool, mint.toBase58(), WSOL.toBase58(), CPMM_PROGRAM.toBase58())) {
      throw new Error("Known CPMM pool program or mint pair did not match");
    }
    return { poolId: knownPoolId, programId: CPMM_PROGRAM.toBase58(), mintA: pair[0], mintB: pair[1], verified: true };
  }
  const offsetA = CpmmPoolInfoLayout.offsetOf("mintA");
  const offsetB = CpmmPoolInfoLayout.offsetOf("mintB");
  const [matchesA, matchesB] = await Promise.all([
    connection.getProgramAccounts(CPMM_PROGRAM, {
      filters: [{ dataSize: CpmmPoolInfoLayout.span }, { memcmp: { offset: offsetA, bytes: mint.toBase58() } }],
      dataSlice: { offset: 0, length: 0 }, commitment: "confirmed"
    }),
    connection.getProgramAccounts(CPMM_PROGRAM, {
      filters: [{ dataSize: CpmmPoolInfoLayout.span }, { memcmp: { offset: offsetB, bytes: mint.toBase58() } }],
      dataSlice: { offset: 0, length: 0 }, commitment: "confirmed"
    })
  ]);
  const ids = [...new Set([...matchesA, ...matchesB].map(item => item.pubkey.toBase58()))];
  for (const id of ids) {
    try {
      const found = await raydium.cpmm.getPoolInfoFromRpc(id);
      const pool = found?.poolInfo;
      if (!pool) continue;
      const pair = [pool.mintA.address, pool.mintB.address];
      if (isVerifiedCpmmPair(pool, mint.toBase58(), WSOL.toBase58(), CPMM_PROGRAM.toBase58())) {
        return { poolId: id, programId: CPMM_PROGRAM.toBase58(), mintA: pair[0], mintB: pair[1], verified: true };
      }
    } catch (error) {
      console.warn("KEXIUM CPMM candidate rejected:", id, error?.message || error);
    }
  }
  return null;
}

export default async function launchlabDevnetGraduationHandler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method not allowed" });
  const mintText = String(req.query?.mint || "C77hP7HRRnYwgYYi36mcia89ZWJCs4WsiuGtStG9kBdE").trim();
  const config = TEST_POOLS.get(mintText);
  if (!config) return res.status(400).json({ ok: false, network: "devnet", error: "This Devnet lifecycle route is not enabled for the requested mint." });
  const forceRefresh = req.query?.afterTrade === "1";
  const cached = statusCache.get(mintText);
  if (!forceRefresh && cached && Date.now() - cached.at < (cached.ttl || STATUS_CACHE_MS)) {
    return res.status(cached.httpStatus || 200).json(cached.payload);
  }

  try {
    const mint = new PublicKey(config.mint);
    const launchLabPoolId = new PublicKey(config.launchLabPoolId);
    const [raydium, launchAccount] = await Promise.all([
      loadRaydium(),
      connection.getAccountInfo(launchLabPoolId, "confirmed")
    ]);
    if (!launchAccount || !launchAccount.owner.equals(DEVNET_PROGRAM_ID.LAUNCHPAD_PROGRAM)) {
      return res.status(503).json({ ok: false, network: "devnet", error: "The saved LaunchLab pool could not be verified." });
    }
    const pool = await raydium.launchpad.getRpcPoolInfo({ poolId: launchLabPoolId });
    if (!pool || !pool.mintA.equals(mint) || !pool.mintB.equals(WSOL)) {
      return res.status(503).json({ ok: false, network: "devnet", error: "The saved LaunchLab mint and SOL pair could not be verified." });
    }

    const status = Number(pool.status);
    const cpmmPool = status !== 0 ? await findGraduatedCpmmPool(raydium, mint, config.cpmmPoolId) : null;
    const lifecycle = resolveGraduationStage(status, cpmmPool);
    const graduated = lifecycle.graduated;
    const quoteDecimals = Number(pool.mintDecimalsB ?? 9);
    const tokenDecimals = Number(pool.mintDecimalsA ?? 6);
    const payload = {
      ok: true,
      network: "devnet",
      mint: config.mint,
      symbol: config.symbol,
      name: config.name,
      launchLabPoolId: config.launchLabPoolId,
      quoteMint: WSOL.toBase58(),
      status,
      ...lifecycle,
      progress: {
        quoteRaisedRaw: amount(pool.realB),
        quoteTargetRaw: amount(pool.totalFundRaisingB),
        quoteDecimals,
        quoteRaisedPercent: percent(pool.realB, pool.totalFundRaisingB),
        curveTokensSoldRaw: amount(pool.realA),
        curveTokenTargetRaw: amount(pool.totalSellA),
        tokenDecimals,
        curveSoldPercent: percent(pool.realA, pool.totalSellA)
      },
      cpmmPool,
      checkedAt: new Date().toISOString()
    };
    statusCache.set(mintText, { at: Date.now(), payload });
    return res.status(200).json(payload);
  } catch (error) {
    const message = String(error?.message || error || "");
    const rateLimited = /429|too many requests|rate.?limit/i.test(message);
    const httpStatus = rateLimited ? 429 : 502;
    const payload = {
      ok: false,
      network: "devnet",
      retryable: true,
      error: rateLimited
        ? "Devnet RPC is temporarily rate-limiting graduation verification. Trading is paused; retry shortly."
        : "Could not verify the LaunchLab graduation status on Devnet."
    };
    // Cache transient failures too. This prevents repeated mobile polling and
    // quote requests from hammering the public RPC while it is rate-limiting.
    statusCache.set(mintText, { at: Date.now(), ttl: STATUS_ERROR_CACHE_MS, httpStatus, payload });
    console.error("KEXIUM LaunchLab graduation status read failed:", message);
    return res.status(httpStatus).json(payload);
  }
}
