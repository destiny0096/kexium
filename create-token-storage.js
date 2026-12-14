/* KEXIUM: persist the selected logo and token metadata on public IPFS before any launch transaction. */
(() => {
  const form = document.getElementById("kexium-create-form");
  if (!form) return;
  const byId = id => document.getElementById(id);
  const status = byId("devnet-status");
  const submit = byId("create-review-button");
  const imageInput = byId("create-token-image");
  let uploadedMetadata = null;
  try {
    const saved = sessionStorage.getItem("kexium-devnet-token-metadata");
    if (saved) uploadedMetadata = JSON.parse(saved);
  } catch { uploadedMetadata = null; }

  const readAsDataUrl = file => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Could not read the selected token logo."));
    reader.readAsDataURL(file);
  });

  const safeUrl = value => {
    const raw = String(value || "").trim();
    if (!raw) return "";
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") throw new Error("Website and social links must use HTTPS URLs.");
    return parsed.href;
  };

  form.addEventListener("submit", async event => {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (submit.disabled) return;
    if (uploadedMetadata?.metadataUri) {
      status.textContent = "✓ Your logo and metadata are already saved on IPFS. No re-upload is needed.";
      return;
    }

    const name = byId("create-token-name").value.trim();
    const symbol = byId("create-token-symbol").value.trim().toUpperCase();
    const description = byId("create-token-description").value.trim();
    const file = imageInput.files?.[0];

    if (!name || !symbol) {
      status.textContent = "Add your token name and symbol first. Your selected image will stay in the preview.";
      return;
    }
    if (!file) {
      status.textContent = "Choose your token logo first. The logo is uploaded together with your token details.";
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      status.textContent = "Your token logo is larger than 5 MB. Choose a smaller PNG, JPG or WEBP image.";
      return;
    }
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      status.textContent = "Use a PNG, JPG or WEBP token logo.";
      return;
    }

    submit.disabled = true;
    const oldLabel = submit.textContent;
    submit.textContent = "Uploading image & metadata…";
    status.textContent = "Uploading your logo and token information to public IPFS storage. This does not create a token or spend SOL.";

    try {
      const data = await readAsDataUrl(file);
      const response = await fetch("/api/token-metadata-upload", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          token: {
            name,
            symbol,
            description,
            website: safeUrl(byId("create-token-website").value),
            twitter: safeUrl(byId("create-token-x").value),
            telegram: safeUrl(byId("create-token-telegram").value)
          },
          image: { name: file.name, type: file.type, data }
        })
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.ok) throw new Error(result.error || "The image and metadata upload did not complete.");
      uploadedMetadata = result;
      try {
        sessionStorage.setItem("kexium-devnet-token-metadata", JSON.stringify({
          metadataUri: result.metadataUri,
          metadataIpfsUri: result.metadataIpfsUri,
          imageUri: result.imageUri,
          name,
          symbol
        }));
      } catch { /* The launch flow can recover the latest public metadata from Pinata. */ }
      status.replaceChildren();
      const success = document.createElement("span");
      success.textContent = "✓ Logo and token metadata saved successfully. Your files are stored on IPFS. No token has been created and no SOL has been spent.";
      status.appendChild(success);

      const details = document.createElement("details");
      details.className = "ipfs-storage-details";
      const summary = document.createElement("summary");
      summary.textContent = "View storage details";
      details.appendChild(summary);

      const metadataLine = document.createElement("p");
      metadataLine.className = "ipfs-uri";
      const metadataLabel = document.createElement("strong");
      metadataLabel.textContent = "Metadata URI: ";
      metadataLine.append(metadataLabel, document.createTextNode(result.metadataUri));
      details.appendChild(metadataLine);

      const imageLine = document.createElement("p");
      imageLine.className = "ipfs-uri";
      const imageLabel = document.createElement("strong");
      imageLabel.textContent = "Image URI: ";
      imageLine.append(imageLabel, document.createTextNode(result.imageUri));
      details.appendChild(imageLine);
      status.appendChild(details);
      status.dataset.metadataUri = result.metadataUri;
      status.dataset.imageUri = result.imageUri;
    } catch (error) {
      uploadedMetadata = null;
      status.textContent = error?.message || "Upload failed. Your local preview is unchanged; no token was created and no SOL was spent.";
    } finally {
      submit.disabled = false;
      submit.textContent = oldLabel;
    }
  }, true);

  window.kexiumTokenMetadata = {
    get uploaded() { return uploadedMetadata; }
  };
})();
