import { Connection, PublicKey } from "@solana/web3.js";
import {
  DEVNET_PROGRAM_ID,
  Raydium,
  TxVersion
} from "@raydium-io/raydium-sdk-v2";

const DEVNET_RPC = "https://api.devnet.solana.com";
const WSOL_CPMM_CONFIG = new PublicKey("9zSzfkYy6awexsHvmggeH36pfVUdDGyCcwmjT3AQPBj6");
const CPMM_PROGRAM_ID = new PublicKey("CPMDWBwJDtYax9qW7AyRuVC19Cc4L4Vcy4n2BHAbHkCW");
const connection = new Connection(DEVNET_RPC, "confirmed");

function clean(value, max) {
  return String(value ?? "").trim().slice(0, max);
}

export default async function launchlabDevnetPlatformPrepareHandler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });

  try {
    const walletAddress = clean(req.body?.walletAddress, 64);
    let wallet;
    try {
      wallet = new PublicKey(walletAddress);
    } catch {
      return res.status(400).json({ ok: false, error: "The connected wallet address is invalid." });
    }
    if (!PublicKey.isOnCurve(wallet.toBytes())) {
      return res.status(400).json({ ok: false, error: "The connected address is not a wallet public key." });
    }

    const programId = DEVNET_PROGRAM_ID.LAUNCHPAD_PROGRAM;
    const [platformId] = PublicKey.findProgramAddressSync(
      [Buffer.from("platform_config"), wallet.toBuffer()],
      programId
    );

    const [platformAccount, cpConfigAccount, balance] = await Promise.all([
      connection.getAccountInfo(platformId, "confirmed"),
      connection.getAccountInfo(WSOL_CPMM_CONFIG, "confirmed"),
      connection.getBalance(wallet, "confirmed")
    ]);

    if (platformAccount) {
      if (!platformAccount.owner.equals(programId)) {
        return res.status(409).json({ ok: false, error: "A different program already owns the expected platform address. No transaction was prepared." });
      }
      return res.status(409).json({
        ok: false,
        alreadyConfigured: true,
        platformId: platformId.toBase58(),
        error: "This wallet already has a KEXIUM-compatible LaunchLab PlatformConfig. No new PlatformConfig transaction is needed."
      });
    }

    if (!cpConfigAccount || !cpConfigAccount.owner.equals(CPMM_PROGRAM_ID)) {
      return res.status(503).json({ ok: false, error: "The documented Raydium Devnet CPMM configuration could not be verified on-chain. No transaction was prepared." });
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
      apiRequestTimeout: 15000
    });

    const prepared = await raydium.launchpad.createPlatformConfig({
      programId,
      platformAdmin: wallet,
      platformClaimFeeWallet: wallet,
      platformLockNftWallet: wallet,
      platformVestingWallet: PublicKey.default,
      cpConfigId: WSOL_CPMM_CONFIG,
      transferFeeExtensionAuth: wallet,
      creatorFeeRate: new (await import("bn.js")).default(0),
      migrateCpLockNftScale: {
        platformScale: new (await import("bn.js")).default(0),
        creatorScale: new (await import("bn.js")).default(0),
        burnScale: new (await import("bn.js")).default(1000000)
      },
      feeRate: new (await import("bn.js")).default(0),
      name: "KEXIUM",
      web: "https://kexium.onrender.com",
      img: "https://kexium.onrender.com",
      txVersion: TxVersion.V0,
      feePayer: wallet
    });

    const transaction = prepared.transaction;
    if (!transaction || typeof transaction.serialize !== "function") {
      throw new Error("Raydium did not return a serializable PlatformConfig transaction.");
    }

    return res.status(200).json({
      ok: true,
      network: "devnet",
      walletAddress: wallet.toBase58(),
      platformId: prepared.extInfo?.platformId?.toBase58?.() || platformId.toBase58(),
      transaction: Buffer.from(transaction.serialize()).toString("base64"),
      transactionSent: false,
      platformName: "KEXIUM",
      platformFeeRate: "0",
      creatorFeeRate: "0",
      migrationLpSplit: { platform: "0%", creator: "0%", burn: "100%" },
      walletBalanceSol: (balance / 1_000_000_000).toFixed(4),
      cpmmConfig: WSOL_CPMM_CONFIG.toBase58()
    });
  } catch (error) {
    console.error("KEXIUM LaunchLab Devnet PlatformConfig preparation failed:", error?.message || error);
    return res.status(502).json({
      ok: false,
      network: "devnet",
      transactionSent: false,
      error: error?.message || "Could not prepare the KEXIUM Devnet PlatformConfig transaction."
    });
  }
}
