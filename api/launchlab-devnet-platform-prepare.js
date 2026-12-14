import { Connection, PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import {
  DEVNET_PROGRAM_ID,
  Raydium,
  TxVersion
} from "@raydium-io/raydium-sdk-v2";

const DEVNET_RPC = "https://api.devnet.solana.com";
const RAYDIUM_DEVNET_API = "https://api-v3-devnet.raydium.io/main/cpmm-config";
const CPMM_PROGRAM_ID = new PublicKey("DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb");
const KEXIUM_LOGO_URL = "https://gateway.pinata.cloud/ipfs/bafkreigtcvxousg6zkokdgipezfg6w5xcpkfdonvjfjhjjobbpb6khtzrq";
const connection = new Connection(DEVNET_RPC, "confirmed");

function clean(value, max) {
  return String(value ?? "").trim().slice(0, max);
}

async function getVerifiedWsolCpmmConfig() {
  const response = await fetch(RAYDIUM_DEVNET_API, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) throw new Error(`Raydium Devnet CPMM API returned HTTP ${response.status}.`);
  const payload = await response.json();
  if (payload?.success !== true || !Array.isArray(payload?.data)) {
    throw new Error("Raydium Devnet CPMM API returned an unexpected response. No transaction was prepared.");
  }

  const config = payload.data.find((item) => Number(item.index) === 0);
  if (!config?.id) throw new Error("Raydium Devnet API did not publish the default CPMM config. No transaction was prepared.");

  const configId = new PublicKey(config.id);
  const account = await connection.getAccountInfo(configId, "confirmed");
  if (!account || !account.owner.equals(CPMM_PROGRAM_ID)) {
    throw new Error("The live Raydium CPMM config did not verify against the current Devnet CPMM program on-chain. No transaction was prepared.");
  }
  return { configId, tradeFeeRate: config.tradeFeeRate };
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

    const [platformAccount, balance] = await Promise.all([
      connection.getAccountInfo(platformId, "confirmed"),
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

    if (balance <= 0) {
      return res.status(400).json({ ok: false, error: "This wallet has no Devnet SOL for network fees and account rent." });
    }

    // Resolve the current CPMM config from Raydium's live Devnet API and verify its owner on-chain.
    const { configId, tradeFeeRate } = await getVerifiedWsolCpmmConfig();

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
      cpConfigId: configId,
      // KEXIUM is not enabling Token-2022 transfer fees; do not retain those authorities.
      transferFeeExtensionAuth: PublicKey.default,
      creatorFeeRate: new BN(0),
      migrateCpLockNftScale: {
        platformScale: new BN(0),
        creatorScale: new BN(0),
        burnScale: new BN(1000000)
      },
      feeRate: new BN(0),
      name: "KEXIUM",
      web: "https://kexium.onrender.com",
      img: KEXIUM_LOGO_URL,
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
      cpmmConfig: configId.toBase58(),
      cpmmProgram: CPMM_PROGRAM_ID.toBase58(),
      cpmmTradeFeeRate: tradeFeeRate ?? null,
      transferFeeExtensionAuth: PublicKey.default.toBase58()
    });
  } catch (error) {
    console.error("KEXIUM LaunchLab Devnet PlatformConfig preparation failed:", error?.message || error);
    return res.status(503).json({
      ok: false,
      network: "devnet",
      transactionSent: false,
      error: error?.message || "Could not prepare the KEXIUM Devnet PlatformConfig transaction."
    });
  }
}
