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
const TEST_TOKENS = new Map([[MINT.toBase58(), {poolId: POOL.toBase58(), symbol: "CFX", name: "KEXIUM CFX"}], ["ANY99Loyy6nv3PZJmfewJXzPrY6EgMyps1tLCkj1d6wN", {poolId: "4UmrJgCA3Gxh85bA6uYiEsBB8mX7eiZsab3jTweDzN94", symbol: "KGT", name: "KEXIUM Graduation Test"}], ["AVa4vTzmMKGzLfK9CQiPWWNjCsYzTcsFMgaoMTaT7jBx", {poolId: "EW5SETa4HdNRt52sFFtH5eFid38WgrrZbumi9A4B5LNb", symbol: "KGT2", name: "KEXIUM Graduation Test 2"}]]);
const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
const PROGRAM = DEVNET_PROGRAM_ID.LAUNCHPAD_PROGRAM;
const attempts = new Map();

// Cache the wallet-bound Raydium SDK context briefly. Loading the SDK and token
// metadata is the expensive part of transaction preparation; pool reserves,
// epoch, platform config and blockhash remain fresh for every trade request.
const tradeContexts = new Map();
async function getTradeContext(wallet, selectedMint = MINT) {
  const key = wallet.toBase58() + ':' + selectedMint.toBase58();
  const cached = tradeContexts.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.promise;
  const entry = { expiresAt: 0, promise: null };
  entry.promise = (async () => {
    const raydium = await Raydium.load({
      connection, owner: wallet, cluster: "devnet", disableFeatureCheck: true,
      disableLoadToken: false, blockhashCommitment: "confirmed", apiRequestTimeout: 10000,
      urlConfigs: {
        ...DEV_API_URLS, BASE_HOST: "https://api-v3-devnet.raydium.io",
        OWNER_BASE_HOST: "https://owner-v1-devnet.raydium.io",
        SWAP_HOST: "https://transaction-v1-devnet.raydium.io",
        CPMM_LOCK: "https://dynamic-ipfs-devnet.raydium.io/lock/cpmm/position"
      }
    });
    const [mintInfo, quoteInfo] = await Promise.all([
      raydium.token.getTokenInfo(selectedMint), raydium.token.getTokenInfo(WSOL)
    ]);
    return { raydium, mintInfo, quoteInfo };
  })();
  tradeContexts.set(key, entry);
  try {
    const context = await entry.promise;
    entry.expiresAt = Date.now() + 30000;
    // Keep the cache bounded if many different wallets use the endpoint.
    if (tradeContexts.size > 50) {
      for (const [walletKey, value] of tradeContexts) {
        if (value.expiresAt <= Date.now() || walletKey !== key) tradeContexts.delete(walletKey);
        if (tradeContexts.size <= 40) break;
      }
    }
    return context;
  } catch (error) {
    if (tradeContexts.get(key) === entry) tradeContexts.delete(key);
    throw error;
  }
}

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


async function getVerifiedVaultTokenBalance(vaultAddress, expectedMint) {
  const response = await connection.getParsedAccountInfo(vaultAddress, "confirmed");
  const account = response.value;
  if (!account) throw new Error("The LaunchLab token vault account could not be read.");
  const tokenProgram = account.owner.toBase58();
  if (![
    "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
  ].includes(tokenProgram)) {
    throw new Error("The LaunchLab token vault is not owned by a recognized Solana token program.");
  }
  const parsed = account.data?.parsed?.info;
  if (!parsed || parsed.mint !== expectedMint.toBase58() || parsed.state !== "initialized") {
    throw new Error("The LaunchLab token vault mint or initialized state could not be verified.");
  }
  const rawBalance = String(parsed.tokenAmount?.amount ?? "");
  if (!/^\d+$/.test(rawBalance)) throw new Error("The LaunchLab token vault balance could not be verified.");
  return new BN(rawBalance);
}

function allowRequest(req) {
  const key = String(req.ip || req.socket?.remoteAddress || "unknown").slice(0, 100);
  const now = Date.now(), prior = attempts.get(key);
  if (!prior || now - prior.at > 60_000) { attempts.set(key, { at: now, count: 1 }); return true; }
  if (prior.count >= 20) return false;
  prior.count += 1; return true;
}


export default async function launchlabDevnetTradePrepareHandler(req, res) {
  let diagnosticPhase = "request validation";
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method === "GET") {
    try {
      const supported = TEST_TOKENS;
      const mintText = String(req.query?.mint || MINT.toBase58()).trim();
      const token = supported.get(mintText);
      if (!token) return res.status(400).json({ ok: false, network: "devnet", error: "This Devnet token is not enabled in the isolated KEXIUM trade integration." });
      const selectedMint = new PublicKey(mintText);
      const selectedPool = new PublicKey(token.poolId);
      const raydium = await Raydium.load({
        connection, owner: new PublicKey("HYKSfEPoDr3BbPpd8927t9Z8CCBV41evkuTJeKo1aXBM"),
        cluster: "devnet", disableFeatureCheck: true, disableLoadToken: true,
        blockhashCommitment: "confirmed", apiRequestTimeout: 15000,
        urlConfigs: {
          ...DEV_API_URLS, BASE_HOST: "https://api-v3-devnet.raydium.io",
          OWNER_BASE_HOST: "https://owner-v1-devnet.raydium.io",
          SWAP_HOST: "https://transaction-v1-devnet.raydium.io",
          CPMM_LOCK: "https://dynamic-ipfs-devnet.raydium.io/lock/cpmm/position"
        }
      });
      diagnosticPhase = "read and verify LaunchLab pool";
    const poolInfo = await raydium.launchpad.getRpcPoolInfo({ poolId: selectedPool });
      if (!poolInfo || !poolInfo.mintA.equals(selectedMint) || !poolInfo.mintB.equals(WSOL)) {
        return res.status(503).json({ ok: false, network: "devnet", error: "The selected KEXIUM LaunchLab pool could not be verified." });
      }
      const supply = await connection.getTokenSupply(selectedMint, "confirmed");
      const plain = {};
      for (const [key, value] of Object.entries(poolInfo)) {
        if (value == null || ["object", "function"].includes(typeof value) && typeof value.toBase58 !== "function" && typeof value.toString !== "function") continue;
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") plain[key] = value;
        else if (typeof value.toBase58 === "function") plain[key] = value.toBase58();
        else if (typeof value.toString === "function") plain[key] = value.toString();
      }
      return res.status(200).json({
        ok: true, network: "devnet", mint: selectedMint.toBase58(), poolId: selectedPool.toBase58(),
        symbol: token.symbol, name: token.name, supply: supply.value.uiAmountString,
        decimals: supply.value.decimals, pool: plain, checkedAt: new Date().toISOString()
      });
    } catch (error) {
      console.error("KEXIUM LaunchLab Devnet pool read failed:", error?.message || error);
      return res.status(502).json({ ok: false, network: "devnet", error: error?.message || "Could not read the KEXIUM Devnet pool." });
    }
  }
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });
  if (!allowRequest(req)) return res.status(429).json({ ok: false, error: "Too many trade preparations. Wait a minute and try again." });

  try {
    const walletText = String(req.body?.walletAddress || "").trim();
    const mintText = String(req.body?.mint || "").trim();
    const poolText = String(req.body?.poolId || "").trim();
    const side = String(req.body?.side || "").toLowerCase();
    const tokenConfig = TEST_TOKENS.get(mintText);
    if (!tokenConfig || poolText !== tokenConfig.poolId) return res.status(400).json({ ok: false, error: "This Devnet trade route is restricted to registered KEXIUM LaunchLab mint/pool pairs." });
    const selectedMint = new PublicKey(mintText);
    const selectedPool = new PublicKey(tokenConfig.poolId);
    if (!["buy", "sell"].includes(side)) return res.status(400).json({ ok: false, error: "Choose BUY or SELL." });
    let wallet;
    try { wallet = new PublicKey(walletText); } catch { return res.status(400).json({ ok: false, error: "Connect a valid Solana wallet." }); }
    if (!PublicKey.isOnCurve(wallet.toBytes())) return res.status(400).json({ ok: false, error: "The wallet address is not a valid signing wallet." });

    diagnosticPhase = "load Raydium wallet/token context";
    const isPreview = req.body?.preview === true;
    let raydium, mintInfo, quoteInfo;
    if (isPreview) {
      ({ raydium, mintInfo, quoteInfo } = await getTradeContext(new PublicKey('HYKSfEPoDr3BbPpd8927t9Z8CCBV41evkuTJeKo1aXBM'), selectedMint));
    } else {
      ({ raydium, mintInfo, quoteInfo } = await getTradeContext(wallet, selectedMint));
    }
    const poolInfo = await raydium.launchpad.getRpcPoolInfo({ poolId: selectedPool });
    if (!poolInfo || !poolInfo.mintA.equals(selectedMint) || !poolInfo.mintB.equals(WSOL)) {
      throw new Error("The on-chain LaunchLab pool mint pair does not match the registered token/SOL launch.");
    }
    if (Number(poolInfo.status) !== 0) {
      throw new Error("The LaunchLab curve is not in the active funding stage. No transaction was prepared.");
    }
    diagnosticPhase = "read platform config and epoch";
    const [platformAccount, epochInfo] = await Promise.all([
      connection.getAccountInfo(poolInfo.platformId, "confirmed"),
      connection.getEpochInfo()
    ]);
    if (!platformAccount || !platformAccount.owner.equals(PROGRAM)) throw new Error("The pool's PlatformConfig could not be verified.");
    const platformInfo = PlatformConfig.decode(platformAccount.data);
    const amount = parseAmount(req.body?.amount, side === "buy" ? 9 : Number(poolInfo.mintDecimalsA));
    const common = {
      programId: PROGRAM, mintA: selectedMint, mintAProgram: new PublicKey(mintInfo.programId),
      mintB: WSOL, mintBProgram: new PublicKey(quoteInfo.programId),
      poolInfo, configInfo: poolInfo.configInfo, platformFeeRate: platformInfo.feeRate,
      slippage: new BN(100), txVersion: TxVersion.V0
    };
    if (quoteInfo.extensions?.feeConfig) common.transferFeeConfigB = toTransferFeeConfig(quoteInfo, epochInfo.epoch);
    let built;
    let sellCurveQuote = null;
    diagnosticPhase = side === "sell" ? "calculate LaunchLab SELL quote" : "build LaunchLab BUY quote";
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
      if (!isPreview) {
        // Raydium defaults to associatedOnly=true for sells. Some wallets hold
        // the launch token in a non-ATA token account; in that case the SDK
        // passes a null userTokenAccountA into the v0 message compiler.
        // Verify the wallet actually owns enough tokens, then allow the SDK
        // to select the wallet's existing token account regardless of ATA.
        const walletTokenAccounts = await connection.getParsedTokenAccountsByOwner(
          wallet, { mint: selectedMint }, "confirmed"
        );
        const walletTokenRaw = walletTokenAccounts.value.reduce((sum, row) => {
          const raw = row.account.data?.parsed?.info?.tokenAmount?.amount;
          return sum + ( /^\\d+$/.test(String(raw ?? "")) ? BigInt(raw) : 0n );
        }, 0n);
        if (walletTokenRaw < BigInt(amount.toString(10))) {
          throw new Error("This Phantom wallet does not have enough KGT2 in its token accounts for this SELL. No transaction was prepared.");
        }
        built = await raydium.launchpad.sellToken({
          ...common, sellAmount: amount, associatedOnly: false
        });
      }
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
        extInfoKeys: Object.keys(built?.extInfo || {}),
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
    let availableRealTokenRaw = null;
    if (side === "buy") {
      // Raydium's realA is the curve's cumulative base-token sold counter,
      // not the remaining token balance. Verify the actual pool vault instead.
      const availableRaw = await getVerifiedVaultTokenBalance(poolInfo.vaultA, selectedMint);
      availableRealTokenRaw = availableRaw.toString(10);
      if (availableRaw.lte(new BN(0)) || new BN(rawOutput).gt(availableRaw)) {
        throw new Error("The BUY quote exceeds the verified KGT/CFX token vault balance. No transaction was prepared.");
      }
    }
    diagnosticPhase = "format quote response";
    if (req.body?.preview === true) {
      console.info("KEXIUM LaunchLab quote preview:", {
        side,
        inputAmount: String(req.body?.amount ?? ""),
        inputRawAmount: amount.toString(10),
        inputDecimals: side === "buy" ? 9 : Number(poolInfo.mintDecimalsA),
        rawOutput,
        expectedOutput,
        sdkMinimumOutput: side === "sell" ? String(built?.extInfo?.outAmount ?? "") : undefined,
        outputDecimals,
        availableVaultTokenRaw: availableRealTokenRaw,
        curveTokensSoldRaw: String(poolInfo.realA ?? "0"),
        realSolRaisedRaw: String(poolInfo.realB ?? "0")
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
        ok: true, network: "devnet", side, mint: selectedMint.toBase58(), poolId: selectedPool.toBase58(),
        expectedOutput, rawOutput, outputDecimals,
        inputAmount: String(req.body?.amount ?? ""), inputRawAmount: amount.toString(10),
        inputDecimals: side === "buy" ? 9 : Number(poolInfo.mintDecimalsA),
        availableRealTokenRaw: side === "buy" ? availableRealTokenRaw : undefined,
        curveTokensSoldRaw: String(poolInfo.realA ?? "0"),
        estimatedNetworkFeeLamports, transactionsSent: false, preview: true
      });
    }
    const latest = await connection.getLatestBlockhash("confirmed");
    return res.status(200).json({
      ok: true, network: "devnet", side, mint: selectedMint.toBase58(), poolId: selectedPool.toBase58(),
      walletAddress: wallet.toBase58(), transaction: Buffer.from(built.transaction.serialize()).toString("base64"),
      expectedOutput, rawOutput, outputDecimals,
      inputAmount: req.body.amount, inputDecimals: side === "buy" ? 9 : Number(poolInfo.mintDecimalsA),
      lastValidBlockHeight: latest.lastValidBlockHeight, blockhash: latest.blockhash,
      transactionsSent: false
    });
  } catch (error) {
    console.error("KEXIUM LaunchLab Devnet trade preparation failed:", { phase: diagnosticPhase, message: error?.message || String(error), stack: error?.stack || null, mint: String(req.body?.mint || ""), side: String(req.body?.side || ""), preview: req.body?.preview === true });
    return res.status(400).json({ ok: false, network: "devnet", transactionsSent: false, error: error?.message || "Could not prepare the Devnet trade." });
  }
}
