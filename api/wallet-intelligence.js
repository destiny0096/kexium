const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const RPC = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
const TOKEN_PROGRAMS = [
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
];
async function rpc(method, params) {
  const response = await fetch(RPC, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(18000)
  });
  if (!response.ok) throw new Error("Solana RPC HTTP " + response.status);
  const payload = await response.json();
  if (payload.error) throw new Error(payload.error.message || "Solana RPC error");
  return payload.result;
}
async function pricesFor(mints) {
  const output = new Map();
  await Promise.all(mints.map(async mint => {
    try {
      const response = await fetch("https://api.dexscreener.com/token-pairs/v1/solana/" + encodeURIComponent(mint), {
        headers: { accept: "application/json" }, signal: AbortSignal.timeout(9000)
      });
      if (!response.ok) return;
      const pairs = await response.json();
      if (!Array.isArray(pairs)) return;
      const pair = pairs.filter(p => p?.chainId === "solana" && Number(p?.priceUsd) > 0)
        .sort((a,b) => Number(b?.liquidity?.usd || 0) - Number(a?.liquidity?.usd || 0))[0];
      if (pair) output.set(mint, {
        priceUsd: Number(pair.priceUsd),
        liquidityUsd: Number(pair.liquidity?.usd || 0),
        pairAddress: pair.pairAddress || null,
        dexId: pair.dexId || null,
        source: "DexScreener",
        observedAt: new Date().toISOString()
      });
    } catch { /* A missing quote must remain unpriced, never guessed. */ }
  }));
  return output;
}
function ownerTokenDeltas(tx, owner) {
  const pre = new Map(), post = new Map();
  for (const row of tx?.meta?.preTokenBalances || []) {
    if (row.owner === owner) pre.set(row.mint, (pre.get(row.mint) || 0) + Number(row.uiTokenAmount?.uiAmountString || 0));
  }
  for (const row of tx?.meta?.postTokenBalances || []) {
    if (row.owner === owner) post.set(row.mint, (post.get(row.mint) || 0) + Number(row.uiTokenAmount?.uiAmountString || 0));
  }
  return [...new Set([...pre.keys(), ...post.keys()])].map(mint => ({
    mint, amountDelta: (post.get(mint) || 0) - (pre.get(mint) || 0)
  })).filter(x => Number.isFinite(x.amountDelta) && Math.abs(x.amountDelta) > 0);
}
export default async function walletIntelligence(req, res) {
  res.setHeader("Cache-Control", "private, max-age=15, stale-while-revalidate=30");
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
  const address = String(req.query?.address || "").trim();
  if (!BASE58.test(address)) return res.status(400).json({ error: "A valid Solana public address is required" });
  try {
    const [balance, signatures, tokenResults] = await Promise.all([
      rpc("getBalance", [address, { commitment: "confirmed" }]),
      rpc("getSignaturesForAddress", [address, { limit: 30, commitment: "confirmed" }]),
      Promise.all(TOKEN_PROGRAMS.map(programId => rpc("getTokenAccountsByOwner", [
        address, { programId }, { encoding: "jsonParsed", commitment: "confirmed" }
      ])))
    ]);
    const tokenAccounts = tokenResults.flatMap(result => result?.value || []);
    const holdings = new Map();
    for (const account of tokenAccounts) {
      const info = account?.account?.data?.parsed?.info;
      const mint = info?.mint, amount = Number(info?.tokenAmount?.uiAmountString || 0);
      if (!mint || !Number.isFinite(amount) || amount <= 0) continue;
      holdings.set(mint, (holdings.get(mint) || 0) + amount);
    }
    const mints = [...holdings.keys()];
    const WSOL = "So11111111111111111111111111111111111111112";
    const prices = await pricesFor([...mints, WSOL]);
    const positions = mints.map(mint => {
      const amount = holdings.get(mint), quote = prices.get(mint) || null;
      return { mint, amount, priceUsd: quote?.priceUsd ?? null,
        valueUsd: quote ? amount * quote.priceUsd : null,
        liquidityUsd: quote?.liquidityUsd ?? null, pairAddress: quote?.pairAddress ?? null,
        dexId: quote?.dexId ?? null, priceSource: quote?.source ?? null };
    }).sort((a,b) => (b.valueUsd || 0) - (a.valueUsd || 0));
    const txResults = await Promise.all(signatures.slice(0, 20).map(async signature => {
      try {
        const tx = await rpc("getTransaction", [signature.signature, {
          commitment: "confirmed", encoding: "jsonParsed", maxSupportedTransactionVersion: 0
        }]);
        if (!tx?.meta) return null;
        const keys = tx.transaction?.message?.accountKeys || [];
        const ownerIndex = keys.findIndex(key => (typeof key === "string" ? key : key.pubkey) === address);
        const preLamports = ownerIndex >= 0 ? Number(tx.meta.preBalances?.[ownerIndex] || 0) : 0;
        const postLamports = ownerIndex >= 0 ? Number(tx.meta.postBalances?.[ownerIndex] || 0) : 0;
        return { signature: signature.signature, slot: signature.slot, blockTime: signature.blockTime,
          failed: !!tx.meta.err, solDelta: (postLamports - preLamports + Number(tx.meta.fee || 0)) / 1e9,
          feeSol: Number(tx.meta.fee || 0) / 1e9, tokenDeltas: ownerTokenDeltas(tx, address) };
      } catch { return null; }
    }));
    const transactions = txResults.filter(Boolean);
    return res.status(200).json({
      ok: true, address, network: "mainnet-beta", readOnly: true,
      sol: Number(balance.value || 0) / 1e9, solPriceUsd: prices.get(WSOL)?.priceUsd ?? null, signatures, tokenAccountCount: tokenAccounts.length,
      positions, transactions,
      pricing: { provider: "DexScreener", type: "current spot quotes", historical: false,
        unpricedMints: positions.filter(p => p.priceUsd == null).length },
      history: { provider: "Solana JSON-RPC", requested: Math.min(signatures.length, 20),
        parsed: transactions.length, complete: false },
      generatedAt: new Date().toISOString()
    });
  } catch (error) {
    console.error("KEXIUM wallet intelligence failed:", error?.message || error);
    return res.status(502).json({ error: "Wallet data provider unavailable. Please retry shortly." });
  }
}
