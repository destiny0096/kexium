import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import BN from "bn.js";
import {
  DEV_API_URLS,
  DEVNET_PROGRAM_ID,
  LaunchpadConfig,
  PlatformConfig,
  Raydium,
  TxVersion,
  getPdaLaunchpadConfigId
} from "@raydium-io/raydium-sdk-v2";

const DEVNET_RPC = "https://api.devnet.solana.com";
const WSOL_MINT = new PublicKey("So11111111111111111111111111111111111111112");
// Isolated graduation integration test target: 0.01 SOL (10,000,000 lamports).
const GRADUATION_TARGET_LAMPORTS = 10_000_000;
const connection = new Connection(DEVNET_RPC, "confirmed");
const attempts = new Map();
const LIMIT = 3;
const WINDOW_MS = 60 * 60 * 1000;

function allowRequest(req) {
  const key = String(req.ip || req.socket?.remoteAddress || "unknown").slice(0, 100);
  const now = Date.now();
  const prior = attempts.get(key);
  if (!prior || now - prior.startedAt >= WINDOW_MS) {
    attempts.set(key, { startedAt: now, count: 1 });
    return true;
  }
  if (prior.count >= LIMIT) return false;
  prior.count += 1;
  return true;
}

function clean(value, max) {
  return String(value ?? "").trim().slice(0, max);
}

export default async function launchlabDevnetPrepareHandler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });
  if (!allowRequest(req)) {
    return res.status(429).json({ ok: false, error: "Too many Devnet launch preparations. Please wait before trying again." });
  }

  let mintPair;
  try {
    const name = clean(req.body?.name, 32);
    const symbol = clean(req.body?.symbol, 10).toUpperCase();
    const walletAddress = clean(req.body?.walletAddress, 64);
    const metadataUri = clean(req.body?.metadataUri, 200);

    if (!name || !/^[A-Z0-9]{1,10}$/.test(symbol)) {
      return res.status(400).json({ ok: false, error: "Enter a token name and a symbol containing 1–10 letters or numbers." });
    }
    if (!walletAddress || !metadataUri) {
      return res.status(400).json({ ok: false, error: "A connected wallet and saved IPFS metadata are required." });
    }

    let wallet;
    try {
      wallet = new PublicKey(walletAddress);
    } catch {
      return res.status(400).json({ ok: false, error: "The connected wallet address is invalid." });
    }
    if (!PublicKey.isOnCurve(wallet.toBytes())) {
      return res.status(400).json({ ok: false, error: "The connected wallet address is not a valid wallet public key." });
    }

    let metadata;
    try {
      metadata = new URL(metadataUri);
    } catch {
      return res.status(400).json({ ok: false, error: "The saved metadata URL is invalid." });
    }
    if (metadata.protocol !== "https:" || metadata.hostname !== "gateway.pinata.cloud" || !metadata.pathname.startsWith("/ipfs/")) {
      return res.status(400).json({ ok: false, error: "Use the public Pinata IPFS metadata URL saved by KEXIUM." });
    }

    const programId = DEVNET_PROGRAM_ID.LAUNCHPAD_PROGRAM;
    const configId = getPdaLaunchpadConfigId(programId, WSOL_MINT, 0, 0).publicKey;
    const [platformId] = PublicKey.findProgramAddressSync(
      [Buffer.from("platform_config"), wallet.toBuffer()],
      programId
    );
    const [configAccount, platformAccount, balance] = await Promise.all([
      connection.getAccountInfo(configId, "confirmed"),
      connection.getAccountInfo(platformId, "confirmed"),
      connection.getBalance(wallet, "confirmed")
    ]);

    if (!configAccount || !configAccount.owner.equals(programId)) {
      return res.status(503).json({ ok: false, error: "Raydium LaunchLab Devnet GlobalConfig is unavailable or does not match the expected program. No transaction was prepared." });
    }
    const configInfo = LaunchpadConfig.decode(configAccount.data);
    const graduationTarget = new BN(GRADUATION_TARGET_LAMPORTS);
    if (graduationTarget.lt(configInfo.minFundRaisingB)) {
      return res.status(409).json({ ok: false, error: "The 0.01 SOL test graduation target is below Raydium Devnet GlobalConfig minimum (" + configInfo.minFundRaisingB.toString() + " lamports). No transaction was prepared." });
    }
    if (!configInfo.mintB.equals(WSOL_MINT)) {
      return res.status(503).json({ ok: false, error: "The verified Devnet GlobalConfig does not use wrapped SOL. No transaction was prepared." });
    }
    if (!platformAccount || !platformAccount.owner.equals(programId)) {
      return res.status(409).json({ ok: false, error: "This wallet's KEXIUM Devnet PlatformConfig has not been created yet. Complete the separate KEXIUM Platform Setup step first. No launch transaction was prepared." });
    }
    const platformInfo = PlatformConfig.decode(platformAccount.data);
    if (!platformInfo.platformClaimFeeWallet.equals(wallet)) {
      return res.status(409).json({ ok: false, error: "The existing PlatformConfig fee wallet does not match this connected wallet. Stop and review the platform ownership settings." });
    }
    if (balance <= 0) {
      return res.status(400).json({ ok: false, error: "This wallet has no Devnet SOL for network fees and account rent." });
    }

    const raydium = await Raydium.load({
      connection,
      owner: wallet,
      cluster: "devnet",
      disableFeatureCheck: true,
      disableLoadToken: true,
      blockhashCommitment: "confirmed",
      apiRequestTimeout: 15000,
      urlConfigs: {
        ...DEV_API_URLS,
        BASE_HOST: "https://api-v3-devnet.raydium.io",
        OWNER_BASE_HOST: "https://owner-v1-devnet.raydium.io",
        SWAP_HOST: "https://transaction-v1-devnet.raydium.io",
        CPMM_LOCK: "https://dynamic-ipfs-devnet.raydium.io/lock/cpmm/position"
      }
    });

    // This ephemeral mint signer is generated server-side and never returned.
    // The SDK partially signs the transaction(s); Phantom supplies the wallet signature.
    mintPair = Keypair.generate();
    const prepared = await raydium.launchpad.createLaunchpad({
      programId,
      platformId,
      mintA: mintPair.publicKey,
      decimals: 6,
      name,
      symbol,
      uri: metadataUri,
      migrateType: "cpmm",
      configId,
      configInfo,
      mintBDecimals: 9,
      mintBProgram: TOKEN_PROGRAM_ID,
      txVersion: TxVersion.V0,
      createOnly: true,
      buyAmount: new BN(0),
      totalFundRaisingB: graduationTarget,
      slippage: new BN(100),
      extraSigners: [mintPair],
      feePayer: wallet
    });

    if (!Array.isArray(prepared.transactions) || prepared.transactions.length < 1) {
      throw new Error("Raydium did not return a launch transaction.");
    }

    const transactions = prepared.transactions.map((transaction) => {
      const signerIndex = transaction.message.staticAccountKeys.findIndex((key, index) =>
        index < transaction.message.header.numRequiredSignatures && key.equals(mintPair.publicKey)
      );
      if (signerIndex >= 0 && transaction.signatures[signerIndex].every(byte => byte === 0)) {
        transaction.sign([mintPair]);
      }
      return Buffer.from(transaction.serialize()).toString("base64");
    });

    const supplyRaw = prepared.extInfo?.address?.supply?.toString?.() || "1000000000000000";
    return res.status(200).json({
      ok: true,
      network: "devnet",
      transactionsPrepared: true,
      transactionsSent: false,
      walletAddress: wallet.toBase58(),
      mint: mintPair.publicKey.toBase58(),
      poolId: prepared.extInfo.address.poolId.toBase58(),
      transactionCount: transactions.length,
      transactions,
      decimals: 6,
      supply: (Number(supplyRaw) / 1_000_000).toLocaleString("en-US", { maximumFractionDigits: 0 }),
      walletBalanceSol: (balance / 1_000_000_000).toFixed(4),
      initialBuyIncluded: false,
      graduationTargetLamports: GRADUATION_TARGET_LAMPORTS,
      graduationTargetSol: "0.01",
      programId: programId.toBase58(),
      globalConfig: configId.toBase58(),
      platformId: platformId.toBase58(),
      generatedAt: new Date().toISOString()
    });
  } catch (error) {
    console.error("KEXIUM LaunchLab Devnet transaction preparation failed:", error?.message || error);
    return res.status(502).json({
      ok: false,
      network: "devnet",
      transactionsSent: false,
      error: error?.message || "Could not prepare the Devnet LaunchLab transaction. No transaction was submitted."
    });
  } finally {
    // Drop references to the temporary signer as soon as the prepared transactions are returned.
    mintPair = null;
  }
}
