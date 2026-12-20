import { Connection, PublicKey } from "@solana/web3.js";
import {
  CpmmPoolInfoLayout,
  DEVNET_PROGRAM_ID,
  DEV_API_URLS,
  Raydium
} from "@raydium-io/raydium-sdk-v2";

const RPC = "https://api.devnet.solana.com";
const MINT = new PublicKey("C77hP7HRRnYwgYYi36mcia89ZWJCs4WsiuGtStG9kBdE");
const LAUNCH_POOL = new PublicKey("B58Tp7EhSZHV4ANubh5ZqgxtBsQauhu577ZD7R1SMpiB");
const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
const CPMM_PROGRAM = DEVNET_PROGRAM_ID.CREATE_CPMM_POOL_PROGRAM;
const connection = new Connection(RPC, "confirmed");

let sdkPromise;
function getSdk() {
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
    }).catch(error => {
      sdkPromise = null;
      throw error;
    });
  }
  return sdkPromise;
}

function percent(numerator, denominator) {
  const n = BigInt(String(numerator ?? 0));
  const d = BigInt(String(denominator ?? 0));
  if (d <= 0n) return null;
  const hundredths = (n * 10000n) / d;
  return Number(hundredths) / 100;
}

function amount(value) {
  return String(value?.toString?.() ?? value ?? "0");
}

async function findGraduatedCpmmPool(raydium) {
  const offsetA = CpmmPoolInfoLayout.offsetOf("mintA");
  const offsetB = CpmmPoolInfoLayout.offsetOf("mintB");
  const filtersA = [
    { dataSize: CpmmPoolInfoLayout.span },
    { memcmp: { offset: offsetA, bytes: MINT.toBase58() } }
  ];
  const filtersB = [
    { dataSize: CpmmPoolInfoLayout.span },
    { memcmp: { offset: offsetB, bytes: MINT.toBase58() } }
  ];
  const [matchesA, matchesB] = await Promise.all([
    connection.getProgramAccounts(CPMM_PROGRAM, { filters: filtersA, dataSlice: { offset: 0, length: 0 }, commitment: "confirmed" }),
    connection.getProgramAccounts(CPMM_PROGRAM, { filters: filtersB, dataSlice: { offset: 0, length: 0 }, commitment: "confirmed" })
  ]);
  const ids = [...new Set([...matchesA, ...matchesB].map(item => item.pubkey.toBase58()))];
  for (const id of ids) {
    try {
      const found = await raydium.cpmm.getPoolInfoFromRpc(id);
      const pool = found?.poolInfo;
      if (!pool) continue;
      const pair = [pool.mintA.address, pool.mintB.address];
      if (pair.includes(MINT.toBase58()) && pair.includes(WSOL.toBase58())) {
        return {
          poolId: id,
          programId: CPMM_PROGRAM.toBase58(),
          mintA: pair[0],
          mintB: pair[1],
          verified: true
        };
      }
    } catch (error) {
      console.warn("KEXIUM CPMM candidate rejected:", id, error?.message || error);
    }
  }
  return null;
}

let cachedStatus = null;
let cachedStatusAt = 0;
const STATUS_CACHE_MS = 3000;

export default async function launchlabDevnetGraduationHandler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method not allowed" });
  const forceAfterTrade = new URL(req.url, "http://localhost").searchParams.get("afterTrade") === "1";
  if (!forceAfterTrade && cachedStatus && Date.now() - cachedStatusAt < STATUS_CACHE_MS) {
    return res.status(200).json(cachedStatus);
  }

  try {
    const raydium = await getSdk();
    const pool = await raydium.launchpad.getRpcPoolInfo({ poolId: LAUNCH_POOL });
    if (!pool || !pool.mintA.equals(MINT) || !pool.mintB.equals(WSOL)) {
      return res.status(503).json({ ok: false, network: "devnet", error: "The saved CFX LaunchLab pool could not be verified." });
    }

    const status = Number(pool.status);
    const fundingProgress = percent(pool.realB, pool.totalFundRaisingB);
    const curveSoldProgress = percent(pool.realA, pool.totalSellA);
    let cpmmPool = null;
    if (status !== 0) cpmmPool = await findGraduatedCpmmPool(raydium);

    const graduated = Boolean(cpmmPool);
    const quoteDecimals = Number(pool.mintDecimalsB ?? 9);
    const tokenDecimals = Number(pool.mintDecimalsA ?? 6);
    const payload = {
      ok: true,
      network: "devnet",
      mint: MINT.toBase58(),
      launchLabPoolId: LAUNCH_POOL.toBase58(),
      quoteMint: WSOL.toBase58(),
      status,
      stage: graduated ? "graduated" : status === 0 ? "funding" : "graduation_pending",
      graduated,
      graduationPending: status !== 0 && !graduated,
      progress: {
        quoteRaisedRaw: amount(pool.realB),
        quoteTargetRaw: amount(pool.totalFundRaisingB),
        quoteDecimals,
        quoteRaisedPercent: fundingProgress,
        curveTokensSoldRaw: amount(pool.realA),
        curveTokenTargetRaw: amount(pool.totalSellA),
        tokenDecimals,
        curveSoldPercent: curveSoldProgress
      },
      cpmmPool,
      checkedAt: new Date().toISOString()
    };
    cachedStatus = payload;
    cachedStatusAt = Date.now();
    return res.status(200).json(payload);
  } catch (error) {
    console.error("KEXIUM LaunchLab graduation status read failed:", error?.message || error);
    return res.status(502).json({
      ok: false,
      network: "devnet",
      error: "Could not verify the CFX LaunchLab graduation status on Devnet."
    });
  }
}
