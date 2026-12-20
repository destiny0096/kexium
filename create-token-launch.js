import { Connection, PublicKey, VersionedTransaction } from "https://esm.sh/@solana/web3.js@1.98.4?bundle";

(() => {
  const byId = id => document.getElementById(id);
  const status = byId("devnet-status");
  const prepareButton = byId("devnet-prepare-launch");
  const approveButton = byId("devnet-approve-launch");
  const summary = byId("devnet-launch-summary");
  const nameField = byId("create-token-name");
  const symbolField = byId("create-token-symbol");
  const descriptionField = byId("create-token-description");
  if (!status || !prepareButton || !approveButton || !summary || !nameField || !symbolField) return;

  const connection = new Connection("https://api.devnet.solana.com", "confirmed");
  let savedMetadata = null;
  let preparedLaunch = null;
  let busy = false;

  const show = message => { summary.textContent = message; };
  const getProvider = () => {
    const provider = window.solana;
    if (!provider?.isPhantom) throw new Error("Phantom was not detected. Open this page in Phantom's browser or enable Phantom on your browser.");
    if (!provider.publicKey) throw new Error("Your Phantom wallet is not connected. Connect it first, then try again.");
    return provider;
  };
  const dispatchInput = field => field.dispatchEvent(new Event("input", { bubbles: true }));

  async function recoverMetadata() {
    const response = await fetch("/api/token-metadata-latest", {
      headers: { Accept: "application/json" },
      cache: "no-store"
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.ok) throw new Error(data.error || "Could not recover the saved IPFS metadata.");
    savedMetadata = data;

    const currentName = nameField.value.trim();
    const currentSymbol = symbolField.value.trim().toUpperCase();
    if (currentName && currentName !== data.name) {
      throw new Error("The token name in the form does not match the latest saved IPFS metadata (" + data.name + "). Please check the correct token details before continuing.");
    }
    if (currentSymbol && currentSymbol !== data.symbol) {
      throw new Error("The token symbol in the form does not match the latest saved IPFS metadata (" + data.symbol + "). Please check the correct token details before continuing.");
    }
    if (!currentName) {
      nameField.value = data.name;
      dispatchInput(nameField);
    }
    if (!currentSymbol) {
      symbolField.value = data.symbol;
      dispatchInput(symbolField);
    }
    if (descriptionField && !descriptionField.value.trim() && data.description) {
      descriptionField.value = data.description;
      dispatchInput(descriptionField);
    }
    return data;
  }

  async function prepare() {
    if (busy) return;
    busy = true;
    prepareButton.disabled = true;
    approveButton.disabled = true;
    preparedLaunch = null;
    show("Recovering your saved IPFS metadata and checking the connected Devnet wallet…");
    try {
      const provider = getProvider();
      const walletAddress = provider.publicKey.toString();
      const metadata = await recoverMetadata();
      const balance = await connection.getBalance(new PublicKey(walletAddress), "confirmed");
      if (balance <= 0) throw new Error("This wallet has no Devnet SOL. No transaction has been prepared.");

      const response = await fetch("/api/launchlab-devnet-prepare", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          walletAddress,
          name: metadata.name,
          symbol: metadata.symbol,
          metadataUri: metadata.metadataUri
        })
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) throw new Error(data.error || "Raydium could not prepare the Devnet launch.");
      if (data.walletAddress !== walletAddress) throw new Error("The prepared transaction is for a different wallet. Nothing was signed or sent.");
      if (!Array.isArray(data.transactions) || !data.transactions.length) throw new Error("Raydium returned no transactions.");

      preparedLaunch = {
        ...data,
        nextIndex: 0,
        signatures: []
      };
      show(
        "READY FOR YOUR REVIEW · SOLANA DEVNET\n" +
        "Token: " + metadata.name + " ($" + metadata.symbol + ")\n" +
        "Supply: " + data.supply + " · 6 decimals\n" +
        "Graduation target: " + (data.graduationTargetSol || "unknown") + " SOL\n" +
        "Initial buy: Not included\n" +
        "Transactions requiring Phantom approval: " + data.transactionCount + "\n" +
        "Wallet balance: " + data.walletBalanceSol + " Devnet SOL\n" +
        "New token mint: " + data.mint + "\n" +
        "Launch pool: " + data.poolId + "\n\n" +
        "No transaction has been signed or sent. Tap “Approve & Create Token” only if these details are correct. Phantom will show each transaction for your approval."
      );
      approveButton.disabled = false;
    } catch (error) {
      show((error?.message || "Could not prepare the Devnet launch.") + "\nNo blockchain transaction was submitted.");
    } finally {
      busy = false;
      prepareButton.disabled = false;
    }
  }

  async function approveAndCreate() {
    if (busy || !preparedLaunch) return;
    busy = true;
    approveButton.disabled = true;
    prepareButton.disabled = true;
    const signatures = preparedLaunch.signatures;
    try {
      const provider = getProvider();
      if (provider.publicKey.toString() !== preparedLaunch.walletAddress) {
        throw new Error("Your connected Phantom account changed. Stop and prepare again with the original wallet.");
      }

      for (let index = preparedLaunch.nextIndex; index < preparedLaunch.transactions.length; index += 1) {
        const bytes = Uint8Array.from(atob(preparedLaunch.transactions[index]), char => char.charCodeAt(0));
        const transaction = VersionedTransaction.deserialize(bytes);
        const valid = await connection.isBlockhashValid(transaction.message.recentBlockhash, "confirmed");
        if (!valid.value) {
          if (index === 0) throw new Error("The prepared transaction expired. Prepare the launch again; nothing has been sent.");
          throw new Error("The transaction sequence expired after an earlier transaction was confirmed. Stop here; do not prepare another launch until we inspect the on-chain result.");
        }

        show("Waiting for Phantom approval · transaction " + (index + 1) + " of " + preparedLaunch.transactions.length + "…");
        const signed = await provider.signTransaction(transaction);
        const signature = await connection.sendRawTransaction(signed.serialize(), {
          skipPreflight: false,
          preflightCommitment: "confirmed",
          maxRetries: 3
        });
        signatures.push(signature);
        show("Transaction " + (index + 1) + " submitted. Waiting for Devnet confirmation…");
        const confirmation = await connection.confirmTransaction(signature, "confirmed");
        if (confirmation.value?.err) {
          throw new Error("Transaction " + (index + 1) + " was confirmed with an on-chain error. Signature: " + signature);
        }
        preparedLaunch.nextIndex = index + 1;
      }

      const txLinks = signatures.map(signature =>
        "https://explorer.solana.com/tx/" + encodeURIComponent(signature) + "?cluster=devnet"
      );
      const mintLink = "https://explorer.solana.com/address/" + encodeURIComponent(preparedLaunch.mint) + "?cluster=devnet";
      show(
        "DEVNET TOKEN CREATION CONFIRMED ✓\n" +
        "Token: " + preparedLaunch.mint + "\n" +
        "Launch pool: " + preparedLaunch.poolId + "\n" +
        "Confirmed transactions: " + signatures.length + "\n\n" +
        "Open the token: " + mintLink + "\n" +
        txLinks.map((link, index) => "Transaction " + (index + 1) + ": " + link).join("\n")
      );
      const anchor = document.createElement("a");
      anchor.href = mintLink;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      anchor.textContent = "View token on Solana Explorer (Devnet)";
      anchor.style.display = "inline-block";
      anchor.style.marginTop = "12px";
      anchor.style.color = "#c7a6ff";
      summary.appendChild(document.createElement("br"));
      summary.appendChild(anchor);
      status.textContent = "Devnet token creation confirmed. Mainnet remains disabled.";
      preparedLaunch = null;
    } catch (error) {
      const completed = signatures.length;
      show(
        (error?.message || "Phantom approval or Devnet transaction failed.") +
        (completed ? "\nTransactions confirmed before the issue: " + completed + ". Do not prepare a second launch until we inspect this result." : "\nNo transaction was confirmed.")
      );
      if (completed > 0) preparedLaunch = null;
    } finally {
      busy = false;
      prepareButton.disabled = false;
      approveButton.disabled = !preparedLaunch;
    }
  }

  prepareButton.addEventListener("click", prepare);
  approveButton.addEventListener("click", approveAndCreate);

  recoverMetadata()
    .then(data => show("Saved IPFS metadata recovered: " + data.name + " ($" + data.symbol + "). Your wallet is not being asked to sign anything yet."))
    .catch(error => show("Saved metadata check: " + (error?.message || "Not available yet") + " You can still save the logo and metadata first."));
})();
