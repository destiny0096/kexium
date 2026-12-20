import { Connection, PublicKey, VersionedTransaction } from "@solana/web3.js";
import BN from "bn.js";
import {
  CurveCalculator, DEV_API_URLS, DEVNET_PROGRAM_ID, FeeOn, Raydium, TxVersion
} from "@raydium-io/raydium-sdk-v2";

const RPC = "https://api.devnet.solana.com";
const connection = new Connection(RPC, "confirmed");
const MINT = new PublicKey("ANY99Loyy6nv3PZJmfewJXzPrY6EgMyps1tLCkj1d6wN");
const LAUNCH_POOL = new PublicKey("4UmrJgCA3Gxh85bA6uYiEsBB8mX7eiZsab3jTweDzN94");
const CPMM_POOL = new PublicKey("HMmxQJFczpWiW6zPekSjj1GsbVoUoNU8MzcSBhteDF8U");
const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
const CPMM_PROGRAM = DEVNET_PROGRAM_ID.CREATE_CPMM_POOL_PROGRAM;
const attempts = new Map();

function parseAmount(value, decimals) {
  const raw = String(value ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(raw)) throw new Error("Enter a valid positive amount.");
  const [whole, fraction = ""] = raw.split(".");
  if (fraction.length > decimals) throw new Error("Amount has too many decimal places.");
  const units = new BN((whole + fraction.padEnd(decimals, "0")).replace(/^0+(?=\d)/, "") || "0");
  if (units.lte(new BN(0))) throw new Error("Amount must be greater than zero.");
  return units;
}
function formatUnits(value, decimals) {
  const raw = new BN(String(value ?? "0"));
  const scale = new BN(10).pow(new BN(decimals));
  const whole = raw.div(scale).toString(10);
  const fraction = raw.mod(scale).toString(10).padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? whole + "." + fraction : whole;
}
function allowRequest(req) {
  const key = String(req.ip || req.socket?.remoteAddress || "unknown").slice(0, 100);
  const now = Date.now(), prior = attempts.get(key);
  if (!prior || now - prior.at > 60_000) { attempts.set(key, { at: now, count: 1 }); return true; }
  if (prior.count >= 8) return false;
  prior.count += 1;
  return true;
}

export default async function graduationTestCpmmPrepareHandler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });
  if (!allowRequest(req)) return res.status(429).json({ ok: false, error: "Too many CPMM test preparations. Wait one minute." });

  try {
    const walletText = String(req.body?.walletAddress || "").trim();
    const side = String(req.body?.side || "").toLowerCase();
    if (!["buy", "sell"].includes(side)) return res.status(400).json({ ok: false, error: "Choose BUY or SELL." });
    let wallet;
    try { wallet = new PublicKey(walletText); }
    catch { return res.status(400).json({ ok: false, error: "Connect a valid Solana wallet." }); }
    if (!PublicKey.isOnCurve(wallet.toBytes())) return res.status(400).json({ ok: false, error: "The connected address is not a signing wallet." });

    const raydium = await Raydium.load({
      connection, owner: wallet, cluster: "devnet", disableFeatureCheck: true,
      disableLoadToken: true, blockhashCommitment: "confirmed", apiRequestTimeout: 12000,
      urlConfigs: {
        ...DEV_API_URLS, BASE_HOST: "https://api-v3-devnet.raydium.io",
        OWNER_BASE_HOST: "https://owner-v1-devnet.raydium.io",
        SWAP_HOST: "https://transaction-v1-devnet.raydium.io",
        CPMM_LOCK: "https://dynamic-ipfs-devnet.raydium.io/lock/cpmm/position"
      }
    });

    // Require the exact LaunchLab pool to have graduated, then independently
    // verify the exact CPMM pool, program owner, and KGT/WSOL pair.
    const launchAccount = await connection.getAccountInfo(LAUNCH_POOL, "confirmed");
    if (!launchAccount || !launchAccount.owner.equals(DEVNET_PROGRAM_ID.LAUNCHPAD_PROGRAM)) {
      throw new Error("The KGT LaunchLab pool could not be verified. No trade was prepared.");
    }
    const launchInfo = await raydium.launchpad.getRpcPoolInfo({ poolId: LAUNCH_POOL });
    if (!launchInfo || !launchInfo.mintA.equals(MINT) || !launchInfo.mintB.equals(WSOL) || Number(launchInfo.status) === 0) {
      throw new Error("KGT has not been verified as graduated from its LaunchLab curve. No CPMM trade was prepared.");
    }

    const found = await raydium.cpmm.getPoolInfoFromRpc(CPMM_POOL.toBase58());
    const poolInfo = found?.poolInfo, poolKeys = found?.poolKeys, rpcData = found?.rpcData;
    if (!poolInfo || !poolKeys || !rpcData) throw new Error("The graduated CPMM pool could not be read from Devnet.");
    if (poolInfo.programId !== CPMM_PROGRAM.toBase58()) throw new Error("The pool is not owned by Raydium's Devnet CPMM program.");
    const pair = [poolInfo.mintA.address, poolInfo.mintB.address];
    if (!pair.includes(MINT.toBase58()) || !pair.includes(WSOL.toBase58())) {
      throw new Error("The CPMM pool does not contain the verified KGT/SOL pair.");
    }

    const inputMint = side === "buy" ? WSOL.toBase58() : MINT.toBase58();
    const baseIn = inputMint === poolInfo.mintA.address;
    const tokenDecimals = Number(poolInfo.mintA.address === MINT.toBase58() ? poolInfo.mintA.decimals : poolInfo.mintB.decimals);
    const inputDecimals = side === "buy" ? 9 : tokenDecimals;
    const outputDecimals = side === "buy" ? tokenDecimals : 9;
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
      throw new Error("Raydium returned a zero CPMM quote. No transaction was prepared.");
    }
    const built = await raydium.cpmm.swap({
      poolInfo, poolKeys, inputAmount, swapResult,
      slippage: 0.01, baseIn, txVersion: TxVersion.V0
    });
    if (!built?.transaction || !(built.transaction instanceof VersionedTransaction)) {
      throw new Error("Raydium did not return a valid CPMM transaction.");
    }
    const latest = await connection.getLatestBlockhash("confirmed");
    let estimatedNetworkFeeLamports = null;
    try {
      const fee = await connection.getFeeForMessage(built.transaction.message, "confirmed");
      if (fee?.value != null) estimatedNetworkFeeLamports = fee.value;
    } catch (error) {
      console.warn("KGT CPMM network-fee estimate unavailable:", error?.message || error);
    }
    return res.status(200).json({
      ok: true, network: "devnet", testOnly: true, route: "Raydium CPMM",
      mint: MINT.toBase58(), launchLabPoolId: LAUNCH_POOL.toBase58(),
      poolId: CPMM_POOL.toBase58(), programId: CPMM_PROGRAM.toBase58(),
      walletAddress: wallet.toBase58(), side, inputAmount: String(req.body?.amount ?? ""),
      inputRawAmount: inputAmount.toString(10), inputDecimals,
      expectedOutput: formatUnits(outputAmount, outputDecimals),
      rawOutput: outputAmount.toString(), outputDecimals, slippagePercent: 1,
      estimatedNetworkFeeLamports,
      transaction: Buffer.from(built.transaction.serialize()).toString("base64"),
      blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight,
      transactionsSent: false
    });
  } catch (error) {
    console.error("KEXIUM KGT graduated CPMM trade preparation failed:", error?.message || error);
    return res.status(400).json({
      ok: false, network: "devnet", testOnly: true, transactionsSent: false,
      error: error?.message || "Could not prepare the KGT graduated CPMM test trade."
    });
  }
}
