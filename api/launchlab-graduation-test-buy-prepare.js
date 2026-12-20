import { Connection, PublicKey, VersionedTransaction } from "@solana/web3.js";
import graduationTestCpmmPrepareHandler from "./launchlab-graduation-test-cpmm-prepare.js";
import BN from "bn.js";
import {
  DEV_API_URLS, DEVNET_PROGRAM_ID, PlatformConfig, Raydium, TxVersion, toTransferFeeConfig
} from "@raydium-io/raydium-sdk-v2";

const RPC = "https://api.devnet.solana.com";
const connection = new Connection(RPC, "confirmed");
const MINT = new PublicKey("ANY99Loyy6nv3PZJmfewJXzPrY6EgMyps1tLCkj1d6wN");
const POOL = new PublicKey("4UmrJgCA3Gxh85bA6uYiEsBB8mX7eiZsab3jTweDzN94");
const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
const PROGRAM = DEVNET_PROGRAM_ID.LAUNCHPAD_PROGRAM;
const BUY_LAMPORTS = new BN("19300000"); // 0.0193 SOL: estimated to clear the remaining target after the historically observed 0.25% platform fee.
const attempts = new Map();

function allowRequest(req) {
  const key = String(req.ip || req.socket?.remoteAddress || "unknown").slice(0, 100);
  const now = Date.now(), prior = attempts.get(key);
  if (!prior || now - prior.at > 60_000) { attempts.set(key, { at: now, count: 1 }); return true; }
  if (prior.count >= 5) return false;
  prior.count += 1; return true;
}

export default async function launchlabGraduationTestBuyPrepareHandler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });
  if (req.body?.mode === "cpmm") return graduationTestCpmmPrepareHandler(req, res);
  if (!allowRequest(req)) return res.status(429).json({ ok: false, error: "Too many test-buy preparations. Wait one minute." });

  try {
    const walletText = String(req.body?.walletAddress || "").trim();
    let wallet;
    try { wallet = new PublicKey(walletText); }
    catch { return res.status(400).json({ ok: false, error: "Connect a valid Solana wallet." }); }
    if (!PublicKey.isOnCurve(wallet.toBytes())) return res.status(400).json({ ok: false, error: "The connected address is not a signing wallet." });

    const balance = await connection.getBalance(wallet, "confirmed");
    if (balance < BUY_LAMPORTS.toNumber() + 10000) {
      return res.status(400).json({ ok: false, error: "Wallet balance is too low for the 0.0193 SOL test buy and network fee." });
    }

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

    const poolInfo = await raydium.launchpad.getRpcPoolInfo({ poolId: POOL });
    if (!poolInfo || !poolInfo.mintA.equals(MINT) || !poolInfo.mintB.equals(WSOL)) {
      throw new Error("The specified KGT Devnet LaunchLab pool could not be verified. No transaction was prepared.");
    }
    if (Number(poolInfo.status) !== 0) {
      throw new Error("The KGT pool is no longer in the funding stage. No buy transaction was prepared.");
    }

    const [platformAccount, mintInfo, quoteInfo, epochInfo] = await Promise.all([
      connection.getAccountInfo(poolInfo.platformId, "confirmed"),
      raydium.token.getTokenInfo(MINT),
      raydium.token.getTokenInfo(WSOL),
      connection.getEpochInfo()
    ]);
    if (!platformAccount || !platformAccount.owner.equals(PROGRAM)) {
      throw new Error("The KGT pool's Raydium PlatformConfig could not be verified.");
    }
    const platformInfo = PlatformConfig.decode(platformAccount.data);
    const args = {
      programId: PROGRAM,
      mintA: MINT,
      mintAProgram: new PublicKey(mintInfo.programId),
      mintB: WSOL,
      mintBProgram: new PublicKey(quoteInfo.programId),
      poolInfo,
      configInfo: poolInfo.configInfo,
      platformFeeRate: platformInfo.feeRate,
      buyAmount: BUY_LAMPORTS,
      slippage: new BN(100),
      txVersion: TxVersion.V0
    };
    if (quoteInfo.extensions?.feeConfig) {
      args.transferFeeConfigB = toTransferFeeConfig(quoteInfo, epochInfo.epoch);
    }
    const built = await raydium.launchpad.buyToken(args);
    if (!built?.transaction || !(built.transaction instanceof VersionedTransaction)) {
      throw new Error("Raydium did not return a valid unsigned Devnet buy transaction.");
    }
    const latest = await connection.getLatestBlockhash("confirmed");
    let estimatedNetworkFeeLamports = null;
    try {
      const fee = await connection.getFeeForMessage(built.transaction.message, "confirmed");
      if (fee?.value != null) estimatedNetworkFeeLamports = fee.value;
    } catch (error) {
      console.warn("KGT test-buy fee estimate unavailable:", error?.message || error);
    }

    return res.status(200).json({
      ok: true, network: "devnet", testOnly: true, side: "buy",
      mint: MINT.toBase58(), poolId: POOL.toBase58(), walletAddress: wallet.toBase58(),
      inputAmountSol: "0.0193", inputAmountLamports: BUY_LAMPORTS.toString(),
      estimatedPlatformFeeRatePercent: 0.25,
      estimatedFundingCreditSol: "0.01925175",
      estimatedFundingAfterBuySol: "0.10004925",
      estimatedFundingCushionSol: "0.00004925",
      expectedTokenOutput: String(built.extInfo?.decimalOutAmount ?? ""),
      estimatedNetworkFeeLamports,
      transaction: Buffer.from(built.transaction.serialize()).toString("base64"),
      blockhash: latest.blockhash, lastValidBlockHeight: latest.lastValidBlockHeight,
      transactionsSent: false
    });
  } catch (error) {
    console.error("KEXIUM isolated graduation-test buy preparation failed:", error?.message || error);
    return res.status(400).json({
      ok: false, network: "devnet", testOnly: true, transactionsSent: false,
      error: error?.message || "Could not prepare the isolated Devnet test buy."
    });
  }
}
