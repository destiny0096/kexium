const PINATA_UPLOAD_URL = "https://uploads.pinata.cloud/v3/files";
const GATEWAY = "https://gateway.pinata.cloud/ipfs/";
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const uploadAttempts = new Map();
const UPLOAD_LIMIT = 10;
const UPLOAD_WINDOW_MS = 60 * 60 * 1000;

function cleanText(value, max) {
  return String(value ?? "").trim().slice(0, max);
}

async function uploadPublicFile(jwt, file, name) {
  const form = new FormData();
  form.append("network", "public");
  form.append("name", name);
  form.append("file", file, name);
  const response = await fetch(PINATA_UPLOAD_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${jwt}` },
    body: form,
    signal: AbortSignal.timeout(45000)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result?.data?.cid) {
    const detail = response.status === 401 || response.status === 403
      ? "Storage authentication failed. Check the Pinata JWT configured on the KEXIUM server."
      : `Storage provider rejected the upload (HTTP ${response.status}).`;
    throw new Error(detail);
  }
  return result.data.cid;
}

export default async function tokenMetadataUploadHandler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ ok: false, error: "Method not allowed" });

  const now = Date.now();
  const clientKey = String(req.ip || req.socket?.remoteAddress || "unknown").slice(0, 100);
  const prior = uploadAttempts.get(clientKey);
  if (!prior || now - prior.startedAt >= UPLOAD_WINDOW_MS) {
    uploadAttempts.set(clientKey, { startedAt: now, count: 1 });
  } else if (prior.count >= UPLOAD_LIMIT) {
    return res.status(429).json({ ok: false, error: "KEXIUM token metadata upload limit reached for this connection. Try again later." });
  } else {
    prior.count += 1;
  }
  if (uploadAttempts.size > 10000) {
    for (const [key, value] of uploadAttempts) if (now - value.startedAt >= UPLOAD_WINDOW_MS) uploadAttempts.delete(key);
  }

  const jwt = process.env.PINATA_JWT;
  if (!jwt) {
    return res.status(503).json({
      ok: false,
      code: "STORAGE_NOT_CONFIGURED",
      error: "Permanent token-image storage is not configured on this KEXIUM test server yet. Your selected image remains in the preview; nothing was created or charged."
    });
  }

  try {
    const token = req.body?.token || {};
    const image = req.body?.image || {};
    const name = cleanText(token.name, 32);
    const symbol = cleanText(token.symbol, 10).toUpperCase();
    const description = cleanText(token.description, 500);
    const website = cleanText(token.website, 300);
    const twitter = cleanText(token.twitter, 300);
    const telegram = cleanText(token.telegram, 300);
    if (!name || !symbol) return res.status(400).json({ ok: false, error: "Token name and symbol are required." });
    if (!image.data || !ALLOWED_TYPES.has(image.type)) {
      return res.status(400).json({ ok: false, error: "Choose a PNG, JPG or WEBP token logo." });
    }
    const base64 = String(image.data).replace(/^data:[^;]+;base64,/, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
      return res.status(400).json({ ok: false, error: "The selected image data is invalid. Please choose the logo again." });
    }
    const bytes = Buffer.from(base64, "base64");
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) {
      return res.status(400).json({ ok: false, error: "Token logo must be between 1 byte and 5 MB." });
    }
    const expectedExt = image.type === "image/png" ? "png" : image.type === "image/webp" ? "webp" : "jpg";
    const safeFileName = `kexium-${Date.now()}.${expectedExt}`;
    const imageCid = await uploadPublicFile(jwt, new Blob([bytes], { type: image.type }), safeFileName);
    const imageUrl = GATEWAY + imageCid;
    const metadata = {
      name,
      symbol,
      description,
      image: imageUrl,
      properties: {
        category: "image",
        files: [{ uri: imageUrl, type: image.type }]
      },
      extensions: {
        ...(website ? { website } : {}),
        ...(twitter ? { twitter } : {}),
        ...(telegram ? { telegram } : {})
      }
    };
    if (website) metadata.external_url = website;
    const metadataCid = await uploadPublicFile(
      jwt,
      new Blob([JSON.stringify(metadata)], { type: "application/json" }),
      `kexium-${symbol.toLowerCase()}-metadata.json`
    );
    return res.status(200).json({
      ok: true,
      network: "public-ipfs",
      imageCid,
      imageUri: `ipfs://${imageCid}`,
      imageUrl,
      metadataCid,
      metadataUri: GATEWAY + metadataCid,
      metadataIpfsUri: `ipfs://${metadataCid}`
    });
  } catch (error) {
    console.error("KEXIUM token metadata upload failed:", error?.message || error);
    return res.status(502).json({
      ok: false,
      error: error?.message || "Could not upload token image and metadata. No blockchain transaction was sent."
    });
  }
}
