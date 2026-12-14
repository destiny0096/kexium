import { Connection, PublicKey, VersionedTransaction } from "https://esm.sh/@solana/web3.js@1.98.4?bundle";

(() => {
  const byId = id => document.getElementById(id);
  const prepareButton = byId("devnet-prepare-platform");
  const approveButton = byId("devnet-approve-platform");
  const summary = byId("devnet-platform-summary");
  if (!prepareButton || !approveButton || !summary) return;

  const connection = new Connection("https://api.devnet.solana.com", "confirmed");
  let prepared = null;
  let busy = false;
  const show = message => { summary.textContent = message; };
  const errorDetails = error => {
    const parts = [error?.message || String(error || "Unknown error")];
    if (error?.code !== undefined) parts.push("Error code: " + error.code);
    if (error?.data !== undefined) parts.push("Details: " + JSON.stringify(error.data));
    return parts.join("\\n");
  };
  const getProvider = () => {
    const provider = window.solana;
    if (!provider?.isPhantom || !provider.publicKey) {
      throw new Error("Connect Phantom first and make sure it is set to Solana Devnet.");
    }
    return provider;
  };

  async function prepare() {
    if (busy) return;
    busy = true;
    prepareButton.disabled = true;
    approveButton.disabled = true;
    prepared = null;
    let stage = "checking Phantom wallet";
    try {
      const provider = getProvider();
      const walletAddress = provider.publicKey.toString();
      stage = "requesting unsigned setup transaction from KEXIUM";
      const response = await fetch("/api/launchlab-devnet-platform-prepare", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ walletAddress }),
        cache: "no-store"
      });
      const data = await response.json().catch(() => ({}));
      if (data.alreadyConfigured) {
        show("KEXIUM PlatformConfig already exists for this wallet.\nPlatform ID: " + data.platformId + "\nYou do not need to create another one. Continue to Prepare Devnet Launch.");
        return;
      }
      if (!response.ok || !data.ok) throw new Error(data.error || "Could not prepare KEXIUM's Devnet PlatformConfig.");
      if (data.walletAddress !== walletAddress) throw new Error("The prepared setup is for a different wallet. Nothing was signed or sent.");
      stage = "decoding the unsigned setup transaction";\n      stage = "decoding the unsigned setup transaction";
      const transaction = VersionedTransaction.deserialize(
        Uint8Array.from(atob(data.transaction), char => char.charCodeAt(0))
      );
      stage = "checking transaction expiry on Solana Devnet";\n      stage = "checking transaction expiry on Solana Devnet";
      const valid = await connection.isBlockhashValid(transaction.message.recentBlockhash, "confirmed");
      if (!valid.value) throw new Error("The PlatformConfig setup transaction expired. Prepare it again.");
      prepared = { walletAddress, transaction, data };
      show(
        "REVIEW KEXIUM PLATFORM SETUP · DEVNET\n" +
        "Platform: KEXIUM\n" +
        "Platform ID: " + data.platformId + "\n" +
        "Admin and fee wallet: " + walletAddress + "\n" +
        "Platform trading fee: 0%\nCreator fee: 0%\nGraduation LP: 0% platform / 100% burn\n" +
        "CPMM config: " + data.cpmmConfig + "\n" +
        "Wallet balance before setup: " + data.walletBalanceSol + " Devnet SOL\n\n" +
        "This creates one PlatformConfig for this wallet on Devnet. It does not create a token or submit any transaction. Review the fee/rent shown by Phantom before approving."
      );
      approveButton.disabled = false;
    } catch (error) {
      show("Setup preparation stopped while " + stage + ".\n" + errorDetails(error) + "\nNo blockchain transaction was submitted.");
    } finally {
      busy = false;
      prepareButton.disabled = false;
    }
  }

  async function approve() {
    if (busy || !prepared) return;
    busy = true;
    approveButton.disabled = true;
    prepareButton.disabled = true;
    let stage = "checking the connected Phantom wallet";
    try {
      const provider = getProvider();
      if (provider.publicKey.toString() !== prepared.walletAddress) {
        throw new Error("The connected Phantom account changed. Prepare the setup again with the original wallet.");
      }
      stage = "checking the prepared transaction on Devnet";\n      const valid = await connection.isBlockhashValid(prepared.transaction.message.recentBlockhash, "confirmed");
      if (!valid.value) throw new Error("The setup transaction expired. Prepare it again; nothing has been sent.");
      show("Waiting for your Phantom approval. Check that Phantom is on Solana Devnet and review the network fee/rent.");
      stage = "requesting Phantom to sign the transaction";\n      stage = "requesting Phantom to sign the transaction";
      const signed = await provider.signTransaction(prepared.transaction);
      stage = "submitting the signed transaction to Solana Devnet";\n      stage = "submitting the signed transaction to Solana Devnet";
      const signature = await connection.sendRawTransaction(signed.serialize(), {
        skipPreflight: false,
        preflightCommitment: "confirmed",
        maxRetries: 3
      });
      show("Platform setup transaction submitted. Waiting for Devnet confirmation…\nSignature: " + signature);
      stage = "waiting for Solana Devnet confirmation";\n      stage = "waiting for Solana Devnet confirmation";
      const confirmation = await connection.confirmTransaction(signature, "confirmed");
      if (confirmation.value?.err) throw new Error("The PlatformConfig transaction failed on-chain. Signature: " + signature);
      const platformId = prepared.data.platformId;
      show(
        "KEXIUM PLATFORM CONFIGURATION CONFIRMED ✓\n" +
        "Platform ID: " + platformId + "\n" +
        "Admin and fee wallet: " + prepared.walletAddress + "\n" +
        "Platform fee: 0% · Creator fee: 0%\n" +
        "Graduation LP: 100% burn · 0% platform\n\n" +
        "The KEXIUM Devnet PlatformConfig now exists. Next, press Prepare Devnet Launch.\n" +
        "Transaction: https://explorer.solana.com/tx/" + encodeURIComponent(signature) + "?cluster=devnet"
      );
      const anchor = document.createElement("a");
      anchor.href = "https://explorer.solana.com/address/" + encodeURIComponent(platformId) + "?cluster=devnet";
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      anchor.textContent = "View KEXIUM PlatformConfig on Solana Explorer (Devnet)";
      anchor.style.display = "inline-block";
      anchor.style.marginTop = "10px";
      anchor.style.color = "#c7a6ff";
      summary.appendChild(document.createElement("br"));
      summary.appendChild(anchor);
      prepared = null;
    } catch (error) {
      show("Setup stopped while " + stage + ".\n" + errorDetails(error) + "\nNo successful PlatformConfig confirmation has been recorded. Do not retry until we inspect this message.");
      prepared = null;
    } finally {
      busy = false;
      prepareButton.disabled = false;
      approveButton.disabled = true;
    }
  }

  prepareButton.addEventListener("click", prepare);
  approveButton.addEventListener("click", approve);
})();
