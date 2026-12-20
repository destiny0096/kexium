import { Connection, PublicKey, VersionedTransaction } from "https://esm.sh/@solana/web3.js@1.98.4?bundle";

(() => {
  const $ = id => document.getElementById(id);
  const connection = new Connection("https://api.devnet.solana.com", "confirmed");
  let walletAddress = null;
  let prepared = null;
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
})();