import { Connection, PublicKey } from "@solana/web3.js";
import {
  CpmmPoolInfoLayout,
  DEVNET_PROGRAM_ID,
  DEV_API_URLS,
  Raydium
} from "@raydium-io/raydium-sdk-v2";

const RPC = "https://api.devnet.solana.com";
const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
const LAUNCHPAD_PROGRAM = DEVNET_PROGRAM_ID.LAUNCHPAD_PROGRAM;
const CPMM_PROGRAM = DEVNET_PROGRAM_ID.CREATE_CPMM_POOL_PROGRAM;
const connection = new Connection(RPC, "confirmed");

function percent(numerator, denominator) {
  const n = BigInt(String(numerator ?? 0));
  const d = BigInt(String(denominator ?? 0));
  if (d <= 0n) return null;
  return Number((n * 10000n) / d) / 100;
}
function amount(value) {
  return String(value?.toString?.() ?? value ?? "0");
}
function validAddress(value) {
  try { return new PublicKey(String(value)); } catch { return null; }
}

async function findGraduatedCpmmPool(raydium, mint) {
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
      if (pair.includes(mint.toBase58()) && pair.includes(WSOL.toBase58())) {
        return { poolId: id, programId: CPMM_PROGRAM.toBase58(), mintA: pair[0], mintB: pair[1], verified: true };
      }
    } catch (error) {
      console.warn("Graduation-test CPMM candidate rejected:", id, error?.message || error);
    }
  }
  return null;
}

export default async function launchlabGraduationTestStatusHandler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method not allowed" });

  const mint = validAddress(req.query?.mint);
  const poolId = validAddress(req.query?.poolId);
  if (!mint || !poolId) {
    return res.status(400).json({ ok: false, error: "Provide the test token mint and LaunchLab pool ID." });
  }

  try {
    const account = await connection.getAccountInfo(poolId, "confirmed");
    if (!account || !account.owner.equals(LAUNCHPAD_PROGRAM)) {
      return res.status(404).json({ ok: false, error: "The supplied pool is not a verified Raydium LaunchLab Devnet account." });
    }

    const raydium = await Raydium.load({
      connection,
      owner: PublicKey.default,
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
    });
    const pool = await raydium.launchpad.getRpcPoolInfo({ poolId });
    if (!pool || !pool.mintA.equals(mint) || !pool.mintB.equals(WSOL)) {
      return res.status(409).json({ ok: false, error: "The supplied mint does not match this LaunchLab SOL pool." });
    }

    const status = Number(pool.status);
    const graduated = status !== 0;
    const cpmmPool = graduated ? await findGraduatedCpmmPool(raydium, mint) : null;
    const payload = {
      ok: true,
      network: "devnet",
      testOnly: true,
      mint: mint.toBase58(),
      launchLabPoolId: poolId.toBase58(),
      status,
      stage: cpmmPool ? "graduated" : graduated ? "graduation_pending" : "funding",
      graduated: Boolean(cpmmPool),
      graduationPending: graduated && !cpmmPool,
      progress: {
        quoteRaisedRaw: amount(pool.realB),
        quoteTargetRaw: amount(pool.totalFundRaisingB),
        quoteRaisedSol: (Number(amount(pool.realB)) / 1e9).toFixed(9),
        quoteTargetSol: (Number(amount(pool.totalFundRaisingB)) / 1e9).toFixed(9),
        quoteRaisedPercent: percent(pool.realB, pool.totalFundRaisingB),
        curveTokensSoldRaw: amount(pool.realA),
        curveTokenTargetRaw: amount(pool.totalSellA),
        curveSoldPercent: percent(pool.realA, pool.totalSellA)
      },
      cpmmPool,
      checkedAt: new Date().toISOString()
    };
    return res.status(200).json(payload);
  } catch (error) {
    console.error("KEXIUM isolated graduation-test status read failed:", error?.message || error);
    return res.status(502).json({ ok: false, network: "devnet", testOnly: true, error: "Could not verify this test pool on Devnet." });
  }
}
