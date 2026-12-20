import { Connection, PublicKey, VersionedTransaction } from "@solana/web3.js";
import BN from "bn.js";
import {
  CurveCalculator, DEV_API_URLS, DEVNET_PROGRAM_ID, FeeOn, Raydium, TxVersion
} from "@raydium-io/raydium-sdk-v2";

const RPC = "https://api.devnet.solana.com";
const connection = new Connection(RPC, "confirmed");
const TEST_POOLS = new Map([
  ["C77hP7HRRnYwgYYi36mcia89ZWJCs4WsiuGtStG9kBdE", {
    launchLabPoolId: "B58Tp7EhSZHV4ANubh5ZqgxtBsQauhu577ZD7R1SMpiB", symbol: "CFX"
  }],
  ["ANY99Loyy6nv3PZJmfewJXzPrY6EgMyps1tLCkj1d6wN", {
    launchLabPoolId: "4UmrJgCA3Gxh85bA6uYiEsBB8mX7eiZsab3jTweDzN94", symbol: "KGT"
  }],
  ["AVa4vTzmMKGzLfK9CQiPWWNjCsYzTcsFMgaoMTaT7jBx", { launchLabPoolId: "EW5SETa4HdNRt52sFFtH5eFid38WgrrZbumi9A4B5LNb", symbol: "KGT2" }]
]);
const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
const CPMM_PROGRAM = DEVNET_PROGRAM_ID.CREATE_CPMM_POOL_PROGRAM;
const attempts = new Map();

function parseAmount(value, decimals) {
  const raw = String(value ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(raw)) throw new Error("Enter a valid positive amount.");
  const [whole, fraction = ""] = raw.split(".");
  if (fraction.length > decimals) throw new Error("Amount has too many decimal places.");
  const amount = new BN((whole + fraction.padEnd(decimals, "0")).replace(/^0+(?=\d)/, "") || "0");
  if (amount.lte(new BN(0))) throw new Error("Amount must be greater than zero.");
  return amount;
}

function formatUnits(value, decimals) {
  const amount = new BN(String(value));
  const scale = new BN(10).pow(new BN(decimals));
  const whole = amount.div(scale).toString(10);
  const fraction = amount.mod(scale).toString(10).padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? whole + "." + fraction : whole;
}

function allowRequest(req) {
  const key = String(req.ip || req.socket?.remoteAddress || "unknown").slice(0, 100);
  const now = Date.now(), prior = attempts.get(key);
  if (!prior || now - prior.at > 60_000) { attempts.set(key, { at: now, count: 1 }); return true; }
  if (prior.count >= 20) return false;
  prior.count += 1;
  return true;
}

async function loadRaydium(owner) {
  return Raydium.load({
    connection, owner, cluster: "devnet", disableFeatureCheck: true,
    disableLoadToken: true, blockhashCommitment: "confirmed", apiRequestTimeout: 10000,
    urlConfigs: {
      ...DEV_API_URLS,
      BASE_HOST: "https://api-v3-devnet.raydium.io",
      OWNER_BASE_HOST: "https://owner-v1-devnet.raydium.io",
      SWAP_HOST: "https://transaction-v1-devnet.raydium.io",
      CPMM_LOCK: "https://dynamic-ipfs-devnet.raydium.io/lock/cpmm/position"
    }
  });
}

export default async function cpmmDevnetTradePrepareHandler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });
  if (!allowRequest(req)) return res.status(429).json({ ok: false, error: "Too many trade preparations. Wait a minute and try again." });

  try {
    const walletText = String(req.body?.walletAddress || "").trim();
    const mintText = String(req.body?.mint || "").trim();
    const poolText = String(req.body?.poolId || "").trim();
    const side = String(req.body?.side || "").toLowerCase();
    const tokenConfig = TEST_POOLS.get(mintText);
    if (!tokenConfig) return res.status(400).json({ ok: false, error: "This Devnet CPMM route is restricted to verified KEXIUM test mints." });
    const MINT = new PublicKey(mintText);
    const LAUNCH_POOL = new PublicKey(tokenConfig.launchLabPoolId);
    if (![ "buy", "sell" ].includes(side)) return res.status(400).json({ ok: false, error: "Choose BUY or SELL." });

    let wallet;
    try { wallet = new PublicKey(walletText); }
    catch { return res.status(400).json({ ok: false, error: "Connect a valid Solana wallet." }); }
    if (!PublicKey.isOnCurve(wallet.toBytes())) return res.status(400).json({ ok: false, error: "The wallet address is not a valid signing wallet." });

    // Never build a CPMM transaction until the LaunchLab pool has left funding.
    const raydium = await loadRaydium(wallet);
    const launchPool = await raydium.launchpad.getRpcPoolInfo({ poolId: LAUNCH_POOL });
    if (!launchPool || !launchPool.mintA.equals(MINT) || !launchPool.mintB.equals(WSOL)) {
      throw new Error("The selected token LaunchLab pool could not be verified. No transaction was prepared.");
    }
    if (Number(launchPool.status) === 0) {
      return res.status(409).json({ ok: false, network: "devnet", transactionsSent: false, error: "The selected token is still in LaunchLab funding. CPMM trading is not active; no transaction was prepared." });
    }

    let poolId;
    try { poolId = new PublicKey(poolText); }
    catch { return res.status(400).json({ ok: false, error: "A verified CPMM pool ID is required." }); }
    const found = await raydium.cpmm.getPoolInfoFromRpc(poolId.toBase58());
    const poolInfo = found?.poolInfo;
    const poolKeys = found?.poolKeys;
    const rpcData = found?.rpcData;
    if (!poolInfo || !rpcData || !poolKeys) throw new Error("The proposed CPMM pool could not be read from Devnet.");
    if (poolInfo.programId !== CPMM_PROGRAM.toBase58()) throw new Error("The pool is not owned by Raydium's Devnet CPMM program.");
    const pair = [poolInfo.mintA.address, poolInfo.mintB.address];
    if (!pair.includes(MINT.toBase58()) || !pair.includes(WSOL.toBase58())) {
      throw new Error("The CPMM pool does not contain the verified " + tokenConfig.symbol + "/SOL pair.");
    }

    const inputMint = side === "buy" ? WSOL.toBase58() : MINT.toBase58();
    const baseIn = inputMint === poolInfo.mintA.address;
    const inputDecimals = side === "buy" ? 9 : Number(poolInfo.mintA.address === MINT.toBase58() ? poolInfo.mintA.decimals : poolInfo.mintB.decimals);
    const outputDecimals = side === "buy" ? Number(poolInfo.mintA.address === MINT.toBase58() ? poolInfo.mintA.decimals : poolInfo.mintB.decimals) : 9;
    if (![inputDecimals, outputDecimals].every(n => Number.isInteger(n) && n >= 0 && n <= 18)) {
      throw new Error("The CPMM token decimals could not be verified.");
    }
    const inputAmount = parseAmount(req.body?.amount, inputDecimals);
    const baseReserve = baseIn ? rpcData.baseReserve : rpcData.quoteReserve;
    const quoteReserve = baseIn ? rpcData.quoteReserve : rpcData.baseReserve;
    const config = rpcData.configInfo;
    if (!config) throw new Error("The CPMM fee configuration could not be verified.");
    const swapResult = CurveCalculator.swapBaseInput(
      inputAmount, baseReserve, quoteReserve,
      config.tradeFeeRate, config.creatorFeeRate, config.protocolFeeRate,
      config.fundFeeRate,
      rpcData.feeOn === FeeOn.BothToken || rpcData.feeOn === FeeOn.OnlyTokenB
    );
    const outputAmount = swapResult.outputAmount;
    if (!outputAmount || new BN(String(outputAmount)).lte(new BN(0))) {
      throw new Error("Raydium returned a zero CPMM output. No transaction was prepared.");
    }

    const built = await raydium.cpmm.swap({
      poolInfo, poolKeys, inputAmount, swapResult,
      slippage: 0.01, baseIn, txVersion: TxVersion.V0
    });
    if (!built?.transaction || !(built.transaction instanceof VersionedTransaction)) {
      throw new Error("Raydium did not return a versioned CPMM transaction. No transaction was prepared.");
    }
    const latest = await connection.getLatestBlockhash("confirmed");
    let estimatedNetworkFeeLamports = null;
    try {
      const fee = await connection.getFeeForMessage(built.transaction.message, "confirmed");
      if (fee?.value != null) estimatedNetworkFeeLamports = fee.value;
    } catch (feeError) {
      console.warn("Could not estimate CPMM Devnet network fee:", feeError?.message || feeError);
    }
    const common = {
      ok: true, network: "devnet", route: "Raydium CPMM",
      mint: MINT.toBase58(), symbol: tokenConfig.symbol, poolId: poolId.toBase58(),
      side, inputAmount: String(req.body?.amount ?? ""),
      inputRawAmount: inputAmount.toString(10),
      inputDecimals, expectedOutput: formatUnits(outputAmount, outputDecimals),
      rawOutput: outputAmount.toString(), outputDecimals,
      estimatedNetworkFeeLamports, transactionsSent: false
    };
    if (req.body?.preview === true) return res.status(200).json({ ...common, preview: true });
    return res.status(200).json({
      ...common,
      walletAddress: wallet.toBase58(),
      transaction: Buffer.from(built.transaction.serialize()).toString("base64"),
      blockhash: latest.blockhash,
      lastValidBlockHeight: latest.lastValidBlockHeight
    });
  } catch (error) {
    console.error("KEXIUM CPMM Devnet trade preparation failed:", error?.message || error);
    return res.status(400).json({
      ok: false, network: "devnet", transactionsSent: false,
      error: error?.message || "Could not prepare the CPMM Devnet trade."
    });
  }
}
