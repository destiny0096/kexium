import { Connection, PublicKey, VersionedTransaction } from "https://esm.sh/@solana/web3.js@1.98.4?bundle";

(() => {
  const $ = id => document.getElementById(id);
  const connection = new Connection("https://api.devnet.solana.com", "confirmed");
  let walletAddress = null;
  let prepared = null;
  let preparedBuy = null;
  let busy = false;
  const say = (id, message) => { $(id).textContent = message; };
  const provider = () => {
    const p = window.solana;
    if (!p?.isPhantom || !p.publicKey) throw new Error("Connect Phantom first. Switch Phantom to Solana Devnet.");
    return p;
  };

  $("connect").addEventListener("click", async () => {
    try {
      const p = window.solana;
      if (!p?.isPhantom) throw new Error("Phantom was not detected. Open this page in Phantom's browser or enable Phantom.");
      const result = await p.connect();
      walletAddress = result?.publicKey?.toString() || p.publicKey?.toString();
      if (!walletAddress) throw new Error("Phantom did not return a public wallet address.");
      $("connect").textContent = "Wallet connected ✓";
      $("prepare").disabled = false;
      $("prepare-buy").disabled = false;
      $("cpmm-refresh").disabled = false;
      $("cpmm-prepare-buy").disabled = false;
      $("cpmm-prepare-sell").disabled = false;
      say("prepare-status", "Connected wallet: " + walletAddress + "\nConfirm Phantom is set to Solana Devnet. No transaction has been requested.");
    } catch (e) { say("prepare-status", e?.message || "Wallet connection failed."); }
  });

  $("prepare").addEventListener("click", async () => {
    if (busy) return;
    busy = true; $("prepare").disabled = true; $("approve").disabled = true; prepared = null;
    try {
      const p = provider();
      if (p.publicKey.toString() !== walletAddress) throw new Error("Phantom account changed. Reconnect before continuing.");
      const name = $("name").value.trim();
      const symbol = $("symbol").value.trim().toUpperCase();
      const metadataUri = $("metadata").value.trim();
      if (!name || !/^[A-Z0-9]{1,10}$/.test(symbol)) throw new Error("Enter a token name and a symbol with 1–10 letters or numbers.");
      const balance = await connection.getBalance(new PublicKey(walletAddress), "confirmed");
      if (balance <= 0) throw new Error("This wallet has no Devnet SOL for fees and account rent.");
      say("prepare-status", "Checking the KEXIUM platform and preparing the unsigned Raydium transaction…");
      const response = await fetch("/api/launchlab-graduation-test-prepare", {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ name, symbol, walletAddress, metadataUri }), cache: "no-store"
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error(data.error || "Test-pool preparation failed.");
      if (data.walletAddress !== walletAddress || data.targetSol !== "0.1") throw new Error("Prepared pool details did not match the connected wallet or 0.1 SOL target. Nothing was signed.");
      if (!Array.isArray(data.transactions) || !data.transactions.length) throw new Error("Raydium returned no transactions.");
      prepared = { ...data, nextIndex: 0, signatures: [] };
      $("mint").value = data.mint; $("pool").value = data.poolId; $("check").disabled = false;
      say("prepare-status",
        "READY FOR REVIEW · DEVNET ONLY\nToken: " + name + " ($" + symbol + ")\nTarget: " + data.targetSol + " SOL\nSupply: " + data.supply + "\nWallet balance: " + data.walletBalanceSol + " Devnet SOL\nTransactions to approve: " + data.transactionCount + "\nMint: " + data.mint + "\nLaunchLab pool: " + data.poolId + "\n\nNo transaction has been signed or sent. Check the token and addresses before approving.");
      $("approve").disabled = false;
    } catch (e) { say("prepare-status", (e?.message || "Preparation failed.") + "\nNo blockchain transaction was submitted."); }
    finally { busy = false; $("prepare").disabled = false; }
  });

  $("approve").addEventListener("click", async () => {
    if (busy || !prepared) return;
    busy = true; $("approve").disabled = true; $("prepare").disabled = true;
    try {
      const p = provider();
      if (p.publicKey.toString() !== prepared.walletAddress) throw new Error("Phantom account changed. Stop and reconnect the original wallet.");

      // Raydium transactions contain a recent blockhash and can expire while
      // the user reviews the first preparation. Rebuild immediately before
      // opening Phantom so the wallet receives a fresh transaction.
      say("approve-status", "Refreshing the Devnet transaction now. No transaction has been sent…");
      const refreshResponse = await fetch("/api/launchlab-graduation-test-prepare", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          name: $("name").value.trim(),
          symbol: $("symbol").value.trim().toUpperCase(),
          walletAddress: prepared.walletAddress,
          metadataUri: $("metadata").value.trim()
        }),
        cache: "no-store"
      });
      const refreshed = await refreshResponse.json().catch(() => ({}));
      if (!refreshResponse.ok || !refreshed.ok) {
        throw new Error(refreshed.error || "Could not refresh the expired test transaction. No transaction was signed or sent.");
      }
      if (refreshed.walletAddress !== prepared.walletAddress || refreshed.targetSol !== "0.1" ||
          !Array.isArray(refreshed.transactions) || !refreshed.transactions.length) {
        throw new Error("The refreshed transaction did not match this wallet and the 0.1 SOL test target. Nothing was signed.");
      }
      prepared = { ...refreshed, nextIndex: 0, signatures: [] };
      $("mint").value = refreshed.mint;
      $("pool").value = refreshed.poolId;
      $("check").disabled = false;
      say("prepare-status",
        "FRESH TRANSACTION · DEVNET ONLY\\nToken: " + $("name").value.trim() + " ($" + $("symbol").value.trim().toUpperCase() + ")\\nTarget: 0.1 SOL\\nWallet balance: " + refreshed.walletBalanceSol + " Devnet SOL\\nTransactions to approve: " + refreshed.transactionCount + "\\nMint: " + refreshed.mint + "\\nLaunchLab pool: " + refreshed.poolId + "\\n\\nThese are the refreshed addresses. Review the Phantom prompt carefully.");
      for (let i = prepared.nextIndex; i < prepared.transactions.length; i++) {
        const bytes = Uint8Array.from(atob(prepared.transactions[i]), c => c.charCodeAt(0));
        const tx = VersionedTransaction.deserialize(bytes);
        const valid = await connection.isBlockhashValid(tx.message.recentBlockhash, "confirmed");
        if (!valid.value) throw new Error("The prepared transaction expired. Stop here; inspect any earlier confirmed transaction before preparing again.");
        say("approve-status", "Waiting for your Phantom approval · transaction " + (i + 1) + " of " + prepared.transactions.length + ". Review the network fee and details in Phantom.");
        const signed = await p.signTransaction(tx);
        const signature = await connection.sendRawTransaction(signed.serialize(), { skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 3 });
        prepared.signatures.push(signature);
        say("approve-status", "Transaction submitted. Waiting for Devnet confirmation…\n" + signature);
        const confirmed = await connection.confirmTransaction(signature, "confirmed");
        if (confirmed.value?.err) throw new Error("Transaction " + (i + 1) + " failed on-chain. Signature: " + signature);
        prepared.nextIndex = i + 1;
      }
      say("approve-status", "TEST TOKEN AND LAUNCHLAB POOL CREATED ✓\nMint: " + prepared.mint + "\nPool: " + prepared.poolId + "\nTarget: 0.1 SOL\n\nConfirmed transactions:\n" + prepared.signatures.map((s,i) => (i+1) + ". https://explorer.solana.com/tx/" + s + "?cluster=devnet").join("\n"));
      prepared = null;
      $("check").disabled = false;
    } catch (e) {
      const count = prepared?.signatures?.length || 0;
      say("approve-status", (e?.message || "Phantom approval failed.") + (count ? "\n" + count + " earlier transaction(s) confirmed. Do not prepare another pool until we inspect the on-chain state." : "\nNo transaction was confirmed."));
      if (count) prepared = null;
    } finally { busy = false; $("prepare").disabled = false; $("approve").disabled = !prepared; }
  });

  $("prepare-buy").addEventListener("click", async () => {
    if (busy) return;
    busy = true;
    $("prepare-buy").disabled = true;
    $("approve-buy").disabled = true;
    preparedBuy = null;
    try {
      const p = provider();
      if (p.publicKey.toString() !== walletAddress) throw new Error("Phantom account changed. Reconnect the original wallet.");
      say("buy-status", "Verifying the KGT Devnet pool and preparing a fixed 0.0193 SOL buy. Nothing will be sent yet…");
      const response = await fetch("/api/launchlab-graduation-test-buy-prepare", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ walletAddress }),
        cache: "no-store"
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error(data.error || "Could not prepare the KGT test buy.");
      if (data.walletAddress !== walletAddress ||
          data.mint !== "ANY99Loyy6nv3PZJmfewJXzPrY6EgMyps1tLCkj1d6wN" ||
          data.poolId !== "4UmrJgCA3Gxh85bA6uYiEsBB8mX7eiZsab3jTweDzN94" ||
          data.inputAmountSol !== "0.0193" || !data.transaction) {
        throw new Error("The prepared transaction did not match the fixed KGT test pool and 0.0193 SOL amount. Nothing was signed.");
      }
      preparedBuy = data;
      const feeLamports = data.estimatedNetworkFeeLamports;
      const feeSol = feeLamports == null ? null : Number(feeLamports) / 1e9;
      const totalCost = feeSol == null ? "unavailable until Phantom review" : (0.0193 + feeSol).toFixed(9) + " SOL";
      say("buy-status",
        "READY FOR REVIEW · DEVNET ONLY\\nToken: KEXIUM Graduation Test (KGT)\\nBuy amount: 0.0193 SOL\\nEstimated platform fee (based on prior confirmed buys): approximately 0.25%\\nEstimated funding credit: 0.01925175 SOL\\nEstimated funding after buy: 0.10004925 SOL\\nEstimated cushion above target: 0.00004925 SOL\\nEstimated token output: " + data.expectedTokenOutput +
        "\\nEstimated network fee: " + (feeSol == null ? "not available" : feeSol.toFixed(9) + " SOL") +
        "\\nEstimated total wallet cost: " + totalCost +
        "\\nWallet balance before buy: " + (await connection.getBalance(new PublicKey(walletAddress), "confirmed") / 1e9).toFixed(4) + " Devnet SOL" +
        "\\nMint: " + data.mint + "\\nPool: " + data.poolId +
        "\\n\\nThe 0.0193 SOL buy amount is separate from the network fee. The platform-fee estimate is based on previous buys and may vary. Review the exact Phantom prompt before approving."); 
      $("approve-buy").disabled = false;
    } catch (e) {
      say("buy-status", (e?.message || "Buy preparation failed.") + "\nNo transaction was submitted.");
    } finally {
      busy = false;
      $("prepare-buy").disabled = false;
    }
  });

  $("approve-buy").addEventListener("click", async () => {
    if (busy || !preparedBuy) return;
    busy = true;
    $("approve-buy").disabled = true;
    $("prepare-buy").disabled = true;
    try {
      const p = provider();
      if (p.publicKey.toString() !== preparedBuy.walletAddress) throw new Error("Phantom account changed. Stop and reconnect the original wallet.");
      const tx = VersionedTransaction.deserialize(Uint8Array.from(atob(preparedBuy.transaction), c => c.charCodeAt(0)));
      const valid = await connection.isBlockhashValid(tx.message.recentBlockhash, "confirmed");
      if (!valid.value) throw new Error("The prepared buy expired. Prepare a fresh 0.0193 SOL buy; no transaction was sent.");
      say("buy-status", "Opening Phantom for your approval. Review the 0.0193 SOL amount and network fee carefully.");
      const signed = await p.signTransaction(tx);
      const signature = await connection.sendRawTransaction(signed.serialize(), {
        skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 3
      });
      say("buy-status", "Buy submitted to Devnet. Waiting for confirmation…\n" + signature);
      const confirmed = await connection.confirmTransaction(signature, "confirmed");
      if (confirmed.value?.err) throw new Error("The KGT test buy failed on-chain. Signature: " + signature);
      preparedBuy = null;
      say("buy-status", "KGT TEST BUY CONFIRMED ✓\nAmount: 0.03 SOL\nSignature: " + signature +
        "\nExplorer: https://explorer.solana.com/tx/" + signature + "?cluster=devnet" +
        "\n\nNow check graduation progress below. The buy is a Devnet test only.");
      $("check").disabled = false;
    } catch (e) {
      say("buy-status", (e?.message || "The KGT test buy was not completed.") + "\nIf Phantom showed a confirmed transaction, do not retry; check its signature first.");
    } finally {
      busy = false;
      $("prepare-buy").disabled = false;
      $("approve-buy").disabled = !preparedBuy;
    }
  });

  $("check").addEventListener("click", async () => {
    const mint = $("mint").value.trim(), poolId = $("pool").value.trim();
    if (!mint || !poolId) { say("check-status", "Enter both the test mint and LaunchLab pool ID."); return; }
    $("check").disabled = true;
    try {
      const url = "/api/launchlab-graduation-test-status?mint=" + encodeURIComponent(mint) + "&poolId=" + encodeURIComponent(poolId);
      const response = await fetch(url, { cache: "no-store", headers: { Accept: "application/json" } });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error(data.error || "Status check failed.");
      say("check-status",
        "TEST POOL STATUS · DEVNET\nStage: " + data.stage + "\nFunding raised: " + data.progress.quoteRaisedSol + " / " + data.progress.quoteTargetSol + " SOL\nFunding progress: " + data.progress.quoteRaisedPercent + "%\nCurve tokens sold: " + data.progress.curveSoldPercent + "%\nGraduated: " + data.graduated + "\n" +
        (data.cpmmPool ? "Graduated CPMM pool: " + data.cpmmPool.poolId : data.graduationPending ? "Raydium pool status changed; CPMM pool lookup is still pending." : "The pool is still on its LaunchLab bonding curve.") +
        "\nChecked: " + data.checkedAt);
    } catch (e) { say("check-status", e?.message || "Could not verify the test pool."); }
    finally { $("check").disabled = false; }
  });

  // Graduated CPMM test controls are isolated to the fixed KGT Devnet mint/pool.
  let preparedCpmm = null;
  async function refreshCpmmBalances() {
    const p = provider();
    if (p.publicKey.toString() !== walletAddress) throw new Error("Phantom account changed. Reconnect the wallet.");
    const owner = new PublicKey(walletAddress);
    const [solBalance, tokenAccounts] = await Promise.all([
      connection.getBalance(owner, "confirmed"),
      connection.getParsedTokenAccountsByOwner(owner, { mint: new PublicKey("ANY99Loyy6nv3PZJmfewJXzPrY6EgMyps1tLCkj1d6wN") }, "confirmed")
    ]);
    let raw = 0n, decimals = 6;
    for (const item of tokenAccounts.value) {
      const amount = item.account.data.parsed.info.tokenAmount;
      raw += BigInt(amount.amount || "0");
      decimals = Number(amount.decimals ?? decimals);
    }
    const scale = 10n ** BigInt(decimals);
    const whole = raw / scale;
    const fraction = (raw % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
    const kgt = fraction ? whole.toString() + "." + fraction : whole.toString();
    say("cpmm-balance", "Wallet: " + walletAddress + "\nDevnet SOL: " + (solBalance / 1e9).toFixed(6) + "\nKGT balance: " + kgt);
    return { sol: solBalance / 1e9, kgt: Number(kgt), kgtText: kgt };
  }

  $("cpmm-refresh").addEventListener("click", async () => {
    try { await refreshCpmmBalances(); }
    catch (e) { say("cpmm-balance", e?.message || "Could not read wallet balances."); }
  });

  async function prepareGraduatedCpmm(side) {
    if (busy) return;
    busy = true;
    preparedCpmm = null;
    $("cpmm-approve").disabled = true;
    $("cpmm-prepare-buy").disabled = true;
    $("cpmm-prepare-sell").disabled = true;
    try {
      const p = provider();
      if (p.publicKey.toString() !== walletAddress) throw new Error("Phantom account changed. Reconnect before trading.");
      const amount = $("cpmm-amount").value.trim();
      if (!/^\d+(\.\d+)?$/.test(amount) || Number(amount) <= 0) throw new Error("Enter a valid positive swap amount.");
      const balances = await refreshCpmmBalances();
      if (side === "buy" && balances.sol < Number(amount) + 0.00001) throw new Error("Your Devnet SOL balance is too low for this buy plus network fees.");
      if (side === "sell" && balances.kgt < Number(amount)) throw new Error("Your KGT wallet balance is lower than the sell amount.");
      say("cpmm-status", "Verifying KGT graduation and the CPMM pool, then calculating your " + side.toUpperCase() + " quote… No transaction will be sent yet.");
      const response = await fetch("/api/launchlab-graduation-test-buy-prepare", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ mode: "cpmm", walletAddress, side, amount }),
        cache: "no-store"
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error(data.error || "Could not prepare the graduated CPMM swap.");
      if (data.walletAddress !== walletAddress ||
          data.mint !== "ANY99Loyy6nv3PZJmfewJXzPrY6EgMyps1tLCkj1d6wN" ||
          data.poolId !== "HMmxQJFczpWiW6zPekSjj1GsbVoUoNU8MzcSBhteDF8U" ||
          data.side !== side || data.inputAmount !== amount || !data.transaction) {
        throw new Error("The prepared transaction did not match the fixed KGT CPMM pool, wallet and amount. Nothing was signed.");
      }
      preparedCpmm = data;
      const fee = data.estimatedNetworkFeeLamports == null
        ? "not available" : (Number(data.estimatedNetworkFeeLamports) / 1e9).toFixed(9) + " SOL";
      say("cpmm-status",
        "READY FOR PHANTOM REVIEW · DEVNET ONLY\nRoute: Raydium CPMM\nSide: " + side.toUpperCase() +
        "\nInput: " + amount + (side === "buy" ? " SOL" : " KGT") +
        "\nEstimated output: " + data.expectedOutput + (side === "buy" ? " KGT" : " SOL") +
        "\nSlippage limit: 1%\nEstimated network fee: " + fee +
        "\nToken mint: " + data.mint + "\nCPMM pool: " + data.poolId +
        "\n\nNo transaction has been signed or sent. Check the exact amount and fee in Phantom before approving.");
      $("cpmm-approve").disabled = false;
    } catch (e) {
      say("cpmm-status", (e?.message || "CPMM swap preparation failed.") + "\nNo blockchain transaction was submitted.");
    } finally {
      busy = false;
      $("cpmm-prepare-buy").disabled = false;
      $("cpmm-prepare-sell").disabled = false;
    }
  }

  $("cpmm-prepare-buy").addEventListener("click", () => prepareGraduatedCpmm("buy"));
  $("cpmm-prepare-sell").addEventListener("click", () => prepareGraduatedCpmm("sell"));

  $("cpmm-approve").addEventListener("click", async () => {
    if (busy || !preparedCpmm) return;
    busy = true;
    $("cpmm-approve").disabled = true;
    $("cpmm-prepare-buy").disabled = true;
    $("cpmm-prepare-sell").disabled = true;
    try {
      const p = provider();
      if (p.publicKey.toString() !== preparedCpmm.walletAddress) throw new Error("Phantom account changed. Stop and reconnect the original wallet.");
      const tx = VersionedTransaction.deserialize(Uint8Array.from(atob(preparedCpmm.transaction), c => c.charCodeAt(0)));
      const valid = await connection.isBlockhashValid(tx.message.recentBlockhash, "confirmed");
      if (!valid.value) throw new Error("This prepared CPMM transaction expired. Prepare a fresh quote; nothing was sent.");
      say("cpmm-status", "Opening Phantom. Review the " + preparedCpmm.side.toUpperCase() + " amount, output and network fee carefully.");
      const signed = await p.signTransaction(tx);
      const signature = await connection.sendRawTransaction(signed.serialize(), {
        skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 3
      });
      say("cpmm-status", "Swap submitted to Devnet. Waiting for confirmation…\n" + signature);
      const confirmed = await connection.confirmTransaction(signature, "confirmed");
      if (confirmed.value?.err) throw new Error("The CPMM swap failed on-chain. Signature: " + signature);
      const completed = preparedCpmm;
      preparedCpmm = null;
      say("cpmm-status",
        "KGT CPMM " + completed.side.toUpperCase() + " CONFIRMED ✓\nInput: " + completed.inputAmount +
        (completed.side === "buy" ? " SOL" : " KGT") + "\nEstimated output: " + completed.expectedOutput +
        (completed.side === "buy" ? " KGT" : " SOL") + "\nSignature: " + signature +
        "\nExplorer: https://explorer.solana.com/tx/" + signature + "?cluster=devnet" +
        "\n\nRefresh your balances below to verify the wallet change.");
      await refreshCpmmBalances();
    } catch (e) {
      say("cpmm-status", (e?.message || "CPMM swap was not completed.") +
        "\nIf Phantom showed a confirmed transaction, do not retry; inspect its signature first.");
    } finally {
      busy = false;
      $("cpmm-prepare-buy").disabled = false;
      $("cpmm-prepare-sell").disabled = false;
      $("cpmm-approve").disabled = !preparedCpmm;
    }
  });

})();