const PINATA_FILES_URL = "https://api.pinata.cloud/v3/files/public";
const GATEWAY = "https://gateway.pinata.cloud/ipfs/";
const attempts = new Map();
const LIMIT = 10;
const WINDOW_MS = 60 * 60 * 1000;

function allowRequest(req) {
  const key = String(req.ip || req.socket?.remoteAddress || "unknown").slice(0, 100);
  const now = Date.now();
  const prior = attempts.get(key);
  if (!prior || now - prior.startedAt >= WINDOW_MS) {
    attempts.set(key, { startedAt: now, count: 1 });
    return true;
  }
  if (prior.count >= LIMIT) return false;
  prior.count += 1;
  return true;
}

export default async function latestTokenMetadataHandler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") return res.status(405).json({ ok: false, error: "Method not allowed" });
  if (!allowRequest(req)) return res.status(429).json({ ok: false, error: "Too many metadata lookups. Please wait before trying again." });

  const jwt = process.env.PINATA_JWT;
  if (!jwt) return res.status(503).json({ ok: false, error: "Permanent metadata storage is not configured on this Devnet service." });

  try {
    const response = await fetch(PINATA_FILES_URL + "?limit=100&order=DESC", {
      headers: { Authorization: `Bearer ${jwt}`, Accept: "application/json" },
      signal: AbortSignal.timeout(12000)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`Pinata file lookup failed (HTTP ${response.status}).`);

    const files = result?.data?.files || result?.files || (Array.isArray(result?.data) ? result.data : []);
    const candidates = files
      .filter(file => typeof file?.cid === "string" && /^kexium-.+-metadata\.json$/i.test(String(file?.name || "")))
      .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));

    for (const file of candidates.slice(0, 10)) {
      const metadataResponse = await fetch(GATEWAY + file.cid, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(8000)
      });
      if (!metadataResponse.ok) continue;
      const metadata = await metadataResponse.json().catch(() => null);
      if (!metadata || !String(metadata.name || "").trim() || !String(metadata.symbol || "").trim()) continue;
      const symbol = String(metadata.symbol).trim().toUpperCase();
      if (!/^[A-Z0-9]{1,10}$/.test(symbol)) continue;
      return res.status(200).json({
        ok: true,
        name: String(metadata.name).trim().slice(0, 32),
        symbol,
        description: String(metadata.description || "").slice(0, 500),
        metadataUri: GATEWAY + file.cid,
        metadataIpfsUri: `ipfs://${file.cid}`,
        imageUri: metadata.image || null,
        createdAt: file.created_at || null
      });
    }

    return res.status(404).json({ ok: false, error: "No saved KEXIUM token metadata was found in this Pinata account. Do not create a token until the logo and metadata are uploaded." });
  } catch (error) {
    console.error("KEXIUM latest token metadata lookup failed:", error?.message || error);
    return res.status(502).json({ ok: false, error: error?.message || "Could not retrieve the saved IPFS metadata." });
  }
}
