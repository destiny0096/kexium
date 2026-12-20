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
const TARGET_LAMPORTS = new BN("100000000"); // 0.1 SOL, fixed server-side for this isolated test.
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

export default async function launchlabGraduationTestPrepareHandler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });
  if (!allowRequest(req)) {
    return res.status(429).json({ ok: false, error: "Too many graduation-test preparations. Please wait before trying again." });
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
      return res.status(400).json({ ok: false, error: "The connected address is not a valid wallet public key." });
    }

    let metadata;
    try {
      metadata = new URL(metadataUri);
    } catch {
      return res.status(400).json({ ok: false, error: "The saved metadata URL is invalid." });
    }
    if (metadata.protocol !== "https:" || metadata.hostname !== "gateway.pinata.cloud" || !metadata.pathname.startsWith("/ipfs/")) {
      return res.status(400).json({ ok: false, error: "Use a public Pinata IPFS metadata URL saved by KEXIUM." });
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
      return res.status(503).json({ ok: false, error: "Raydium LaunchLab Devnet GlobalConfig could not be verified. No transaction was prepared." });
    }
    const configInfo = LaunchpadConfig.decode(configAccount.data);
    if (!configInfo.mintB.equals(WSOL_MINT)) {
      return res.status(503).json({ ok: false, error: "The verified Devnet GlobalConfig does not use wrapped SOL. No transaction was prepared." });
    }
    if (TARGET_LAMPORTS.lt(new BN(configInfo.minFundRaisingB.toString()))) {
      return res.status(409).json({
        ok: false,
        error: "The 0.1 SOL test target is below the current on-chain Devnet minimum. No transaction was prepared.",
        configuredMinimumLamports: configInfo.minFundRaisingB.toString()
      });
    }
    if (!platformAccount || !platformAccount.owner.equals(programId)) {
      return res.status(409).json({ ok: false, error: "This wallet's KEXIUM Devnet PlatformConfig is not present. No test-pool transaction was prepared." });
    }
    const platformInfo = PlatformConfig.decode(platformAccount.data);
    if (!platformInfo.platformClaimFeeWallet.equals(wallet)) {
      return res.status(409).json({ ok: false, error: "The existing PlatformConfig fee wallet does not match this connected wallet. Stop and review platform ownership." });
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
      totalFundRaisingB: TARGET_LAMPORTS,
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
      testOnly: true,
      targetSol: "0.1",
      targetLamports: TARGET_LAMPORTS.toString(),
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
      programId: programId.toBase58(),
      globalConfig: configId.toBase58(),
      platformId: platformId.toBase58(),
      generatedAt: new Date().toISOString()
    });
  } catch (error) {
    console.error("KEXIUM isolated graduation-test preparation failed:", error?.message || error);
    return res.status(502).json({
      ok: false,
      network: "devnet",
      testOnly: true,
      transactionsSent: false,
      error: error?.message || "Could not prepare the graduation-test transaction. No transaction was submitted."
    });
  } finally {
    mintPair = null;
  }
}
