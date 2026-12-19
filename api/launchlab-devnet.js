import { Connection, PublicKey } from "@solana/web3.js";
import {
  DEVNET_PROGRAM_ID,
  LaunchpadConfig,
  getPdaLaunchpadConfigId
} from "@raydium-io/raydium-sdk-v2";

const DEVNET_RPC = "https://api.devnet.solana.com";
const WSOL_MINT = new PublicKey("So11111111111111111111111111111111111111112");
const connection = new Connection(DEVNET_RPC, "confirmed");

export default async function launchlabDevnetHandler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method not allowed" });
  try {
    const programId = DEVNET_PROGRAM_ID.LAUNCHPAD_PROGRAM;
    const configId = getPdaLaunchpadConfigId(programId, WSOL_MINT, 0, 0).publicKey;
    const account = await connection.getAccountInfo(configId, "confirmed");
    if (!account) {
      return res.status(503).json({
        ok: false,
        network: "devnet",
        programId: programId.toBase58(),
        configId: configId.toBase58(),
        error: "The expected Devnet LaunchLab GlobalConfig was not found. Check the current Raydium Devnet deployment/config index."
      });
    }
    const config = LaunchpadConfig.decode(account.data);
    return res.status(200).json({
      ok: true,
      network: "devnet",
      rpc: DEVNET_RPC,
      programId: programId.toBase58(),
      globalConfig: configId.toBase58(),
      quoteMint: config.mintB.toBase58(),
      curveType: Number(config.curveType),
      tradeFeeRate: String(config.tradeFeeRate),
      maxShareFeeRate: String(config.maxShareFeeRate),
      minFundRaisingB: String(config.minFundRaisingB),
      minFundRaisingSol: (Number(config.minFundRaisingB.toString()) / 1_000_000_000).toString(),
      cluster: "devnet",
      transactionsEnabled: false
    });
  } catch (error) {
    console.error("KEXIUM LaunchLab Devnet config check failed:", error?.message || error);
    return res.status(502).json({ ok: false, network: "devnet", transactionsEnabled: false, error: "Could not verify Raydium LaunchLab Devnet configuration." });
  }
}
