import { Connection, PublicKey, VersionedTransaction } from "@solana/web3.js";
import BN from "bn.js";
import {
  DEV_API_URLS, DEVNET_PROGRAM_ID, Curve, PlatformConfig, Raydium, TxVersion,
  toTransferFeeConfig
} from "@raydium-io/raydium-sdk-v2";

const RPC = "https://api.devnet.solana.com";
const connection = new Connection(RPC, "confirmed");
const MINT = new PublicKey("C77hP7HRRnYwgYYi36mcia89ZWJCs4WsiuGtStG9kBdE");
const POOL = new PublicKey("B58Tp7EhSZHV4ANubh5ZqgxtBsQauhu577ZD7R1SMpiB");
const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
const PROGRAM = DEVNET_PROGRAM_ID.LAUNCHPAD_PROGRAM;
const attempts = new Map();

function formatBaseUnits(value, decimals) {
  const raw = new BN(String(value ?? "0"));
  const scale = new BN(10).pow(new BN(decimals));
  const whole = raw.div(scale).toString(10);
  const fraction = raw.mod(scale).toString(10).padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? whole + "." + fraction : whole;
}

function parseAmount(value, decimals) {
  const raw = String(value ?? "").trim();
  if (!/^\d+(\.\d+)?$/.test(raw)) throw new Error("Enter a valid positive amount.");
  const [whole, fraction = ""] = raw.split(".");
  if (fraction.length > decimals) throw new Error("Amount has too many decimal places.");
  const units = new BN((whole + fraction.padEnd(decimals, "0")).replace(/^0+(?=\d)/, "") || "0");
  if (units.lte(new BN(0))) throw new Error("Amount must be greater than zero.");
  return units;
}

function allowRequest(req) {
  const key = String(req.ip || req.socket?.remoteAddress || "unknown").slice(0, 100);
  const now = Date.now(), prior = attempts.get(key);
  if (!prior || now - prior.at > 60_000) { attempts.set(key, { at: now, count: 1 }); return true; }
  if (prior.count >= 20) return false;
  prior.count += 1; return true;
}


let previewContextCache = null;
async function getPreviewContext() {
  if (previewContextCache && previewContextCache.expiresAt > Date.now()) return previewContextCache.promise;
  const promise = (async () => {
    const raydium = await Raydium.load({
      connection, owner: new PublicKey("HYKSfEPoDr3BbPpd8927t9Z8CCBV41evkuTJeKo1aXBM"),
      cluster: "devnet", disableFeatureCheck: true, disableLoadToken: true,
      blockhashCommitment: "confirmed", apiRequestTimeout: 8000,
      urlConfigs: {
        ...DEV_API_URLS, BASE_HOST: "https://api-v3-devnet.raydium.io",
        OWNER_BASE_HOST: "https://owner-v1-devnet.raydium.io",
        SWAP_HOST: "https://transaction-v1-devnet.raydium.io",
        CPMM_LOCK: "https://dynamic-ipfs-devnet.raydium.io/lock/cpmm/position"
      }
    });
    const [poolInfo, mintInfo, quoteInfo, epochInfo] = await Promise.all([
      raydium.launchpad.getRpcPoolInfo({ poolId: POOL }),
      raydium.token.getTokenInfo(MINT),
      raydium.token.getTokenInfo(WSOL),
      connection.getEpochInfo()
    ]);
    if (!poolInfo || !poolInfo.mintA.equals(MINT) || !poolInfo.mintB.equals(WSOL)) {
      throw new Error("The saved CFX LaunchLab pool could not be verified.");
    }
    const platformAccount = await connection.getAccountInfo(poolInfo.platformId, "confirmed");
    if (!platformAccount || !platformAccount.owner.equals(PROGRAM)) throw new Error("The pool's PlatformConfig could not be verified.");
    return { raydium, poolInfo, mintInfo, quoteInfo, epochInfo, platformInfo: PlatformConfig.decode(platformAccount.data) };
  })();
  previewContextCache = { promise, expiresAt: Date.now() + 2500 };
  try { return await promise; }
  catch (error) { previewContextCache = null; throw error; }
}

export default async function launchlabDevnetTradePrepareHandler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method === "GET") {
    try {
      const isPreview = req.body?.preview === true;
    let raydium, poolInfo, platformInfo, mintInfo, quoteInfo, epochInfo;
    if (isPreview) {
      ({ raydium, poolInfo, platformInfo, mintInfo, quoteInfo, epochInfo } = await getPreviewContext());
    } else {
      raydium = await Raydium.load({
        connection, owner: wallet, cluster: "devnet", disableFeatureCheck: true,
        disableLoadToken: true, blockhashCommitment: "confirmed", apiRequestTimeout: 15000,
        urlConfigs: {
          ...DEV_API_URLS, BASE_HOST: "https://api-v3-devnet.raydium.io",
          OWNER_BASE_HOST: "https://owner-v1-devnet.raydium.io",
          SWAP_HOST: "https://transaction-v1-devnet.raydium.io",
          CPMM_LOCK: "https://dynamic-ipfs-devnet.raydium.io/lock/cpmm/position"
        }
      });
      poolInfo = await raydium.launchpad.getRpcPoolInfo({ poolId: POOL });
      if (!poolInfo || !poolInfo.mintA.equals(MINT) || !poolInfo.mintB.equals(WSOL)) {
        throw new Error("The on-chain pool mint pair does not match the saved CFX/SOL launch.");
      }
      const platformAccount = await connection.getAccountInfo(poolInfo.platformId, "confirmed");
      if (!platformAccount || !platformAccount.owner.equals(PROGRAM)) throw new Error("The pool's PlatformConfig could not be verified.");
      platformInfo = PlatformConfig.decode(platformAccount.data);
      [mintInfo, quoteInfo, epochInfo] = await Promise.all([
        raydium.token.getTokenInfo(MINT), raydium.token.getTokenInfo(WSOL), connection.getEpochInfo()
      ]);
    }
    if (Number(poolInfo.status) !== 0) {
      throw new Error("The LaunchLab curve is not in the active funding stage. No transaction was prepared.");
    }
    const amount = parseAmount(req.body?.amount, side === "buy" ? 9 : Number(poolInfo.mintDecimalsA));
    const common = {
      programId: PROGRAM, mintA: MINT, mintAProgram: new PublicKey(mintInfo.programId),
      mintB: WSOL, mintBProgram: new PublicKey(quoteInfo.programId),
      poolInfo, configInfo: poolInfo.configInfo, platformFeeRate: platformInfo.feeRate,
      slippage: new BN(100), txVersion: TxVersion.V0
    };
    if (quoteInfo.extensions?.feeConfig) common.transferFeeConfigB = toTransferFeeConfig(quoteInfo, epochInfo.epoch);
    let built;
    let sellCurveQuote = null;
    if (side === "buy") {
      built = await raydium.launchpad.buyToken({ ...common, buyAmount: amount });
    } else {
      // Use Raydium's dedicated bonding-curve quote calculation for the
      // indicative SELL amount; the transaction builder's outAmount is a
      // slippage-bound value and is not the display quote.
      const slot = await connection.getSlot("confirmed");
      const transferFeeConfigA = mintInfo.extensions?.feeConfig
        ? toTransferFeeConfig(mintInfo, epochInfo.epoch) : undefined;
      const transferFeeConfigB = quoteInfo.extensions?.feeConfig
        ? toTransferFeeConfig(quoteInfo, epochInfo.epoch) : undefined;
      sellCurveQuote = Curve.sellExactIn({
        poolInfo,
        amountA: amount,
        protocolFeeRate: poolInfo.configInfo.tradeFeeRate,
        platformFeeRate: platformInfo.feeRate,
        creatorFeeRate: platformInfo.creatorFeeRate,
        curveType: poolInfo.configInfo.curveType,
        shareFeeRate: new BN(0),
        transferFeeConfigA,
        transferFeeConfigB,
        slot
      });
      if (!isPreview) built = await raydium.launchpad.sellToken({ ...common, sellAmount: amount });
    }
    if (!isPreview && (!built?.transaction || !(built.transaction instanceof VersionedTransaction))) {
      throw new Error("Raydium did not return a versioned transaction. No transaction was submitted.");
    }
    const outputValue = side === "sell"
      ? sellCurveQuote?.amountB
      : built.extInfo?.decimalOutAmount;
    const outputText = outputValue == null ? "" : String(outputValue);
    const outputDecimals = side === "buy" ? Number(poolInfo.mintDecimalsA) : 9;
    if (!/^\d+(\.\d+)?$/.test(outputText)) {
      console.error("Raydium LaunchLab quote output missing or malformed:", {
        extInfoKeys: Object.keys(built.extInfo || {}),
        outputType: typeof outputValue,
        outputText
      });
      throw new Error("Raydium did not return a usable output amount. No transaction was prepared.");
    }
    const outputIsBaseUnits = /^\d+$/.test(outputText);
    const rawOutput = outputIsBaseUnits ? outputText : parseAmount(outputText, outputDecimals).toString(10);
    const expectedOutput = outputIsBaseUnits ? formatBaseUnits(rawOutput, outputDecimals) : outputText;
    if (new BN(rawOutput).lte(new BN(0))) {
      throw new Error("Raydium returned a zero output amount. No transaction was prepared.");
    }
    if (side === "buy") {
      const availableRaw = new BN(String(poolInfo.realA ?? "0"));
      if (availableRaw.lte(new BN(0)) || new BN(rawOutput).gt(availableRaw)) {
        throw new Error("The quote exceeds the pool's verified real CFX reserve. No transaction was prepared. Try a smaller BUY amount.");
      }
    }
    if (req.body?.preview === true) {
      console.info("KEXIUM LaunchLab quote preview:", {
        side,
        inputAmount: String(req.body?.amount ?? ""),
        inputRawAmount: amount.toString(10),
        inputDecimals: side === "buy" ? 9 : Number(poolInfo.mintDecimalsA),
        rawOutput,
        expectedOutput,
        sdkMinimumOutput: side === "sell" ? String(built.extInfo?.outAmount ?? "") : undefined,
        outputDecimals,
        realCfxReserveRaw: String(poolInfo.realA ?? "0"),
        realSolReserveRaw: String(poolInfo.realB ?? "0")
      });
      let estimatedNetworkFeeLamports = null;
      if (built?.transaction) {
        try {
          const fee = await connection.getFeeForMessage(built.transaction.message, "confirmed");
          if (fee && fee.value != null) estimatedNetworkFeeLamports = fee.value;
        } catch (feeError) {
          console.warn("Could not estimate LaunchLab Devnet network fee:", feeError?.message || feeError);
        }
      }
      return res.status(200).json({
        ok: true, network: "devnet", side, mint: MINT.toBase58(), poolId: POOL.toBase58(),
        expectedOutput, rawOutput, outputDecimals,
        inputAmount: String(req.body?.amount ?? ""), inputRawAmount: amount.toString(10),
        inputDecimals: side === "buy" ? 9 : Number(poolInfo.mintDecimalsA),
        availableRealCfxRaw: side === "buy" ? String(poolInfo.realA) : undefined,
        estimatedNetworkFeeLamports, transactionsSent: false, preview: true
      });
    }
    const latest = await connection.getLatestBlockhash("confirmed");
    return res.status(200).json({
      ok: true, network: "devnet", side, mint: MINT.toBase58(), poolId: POOL.toBase58(),
      walletAddress: wallet.toBase58(), transaction: Buffer.from(built.transaction.serialize()).toString("base64"),
      expectedOutput, rawOutput, outputDecimals,
      inputAmount: req.body.amount, inputDecimals: side === "buy" ? 9 : Number(poolInfo.mintDecimalsA),
      lastValidBlockHeight: latest.lastValidBlockHeight, blockhash: latest.blockhash,
      transactionsSent: false
    });
  } catch (error) {
    console.error("KEXIUM LaunchLab Devnet trade preparation failed:", error?.message || error);
    return res.status(400).json({ ok: false, network: "devnet", transactionsSent: false, error: error?.message || "Could not prepare the Devnet trade." });
  }
}
