const mints = [
  "6z2mqeMv4N6DR5fzw5tHZvt9u2mh33Ve1NNJ2yripump",
  "F2jqufKQ1kMu9T3qjY8dfyqsms6qTpcHAtMZutmGpump",
  "2bTV5zpiJp3mTU3yk1eDoUFopUpq8iXxGtbR8BtLETCH"
];

const timeout = 8000;
async function getJson(url) {
  const response = await fetch(url, {
    headers: { accept: "application/json, */*" },
    signal: AbortSignal.timeout(timeout)
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}
function imageFrom(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const v = value.trim();
  if (/^https?:\/\//i.test(v)) return v;
  if (v.startsWith("ipfs://")) return "https://dweb.link/ipfs/" + v.slice(7).replace(/^ipfs\//, "");
  if (v.startsWith("ar://")) return "https://arweave.net/" + v.slice(5);
  return null;
}
async function verifyImage(url) {
  if (!url) return { ok: false, reason: "no-image-url" };
  const candidates = [url];
  const match = url.match(/^https?:\/\/(?:gateway\.pinata\.cloud|ipfs\.io|dweb\.link)\/ipfs\/(.+)$/i);
  if (match) {
    const path = match[1];
    candidates.push("https://dweb.link/ipfs/" + path, "https://ipfs.io/ipfs/" + path, "https://nftstorage.link/ipfs/" + path);
  }
  const tried = [];
  for (const candidate of [...new Set(candidates)]) {
    try {
      const response = await fetch(candidate, {
        headers: { accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8", range: "bytes=0-0" },
        signal: AbortSignal.timeout(timeout),
        redirect: "follow"
      });
      const contentType = response.headers.get("content-type") || "";
      tried.push({ host: new URL(candidate).host, status: response.status, contentType });
      if (response.ok && contentType.toLowerCase().startsWith("image/")) {
        await response.body?.cancel();
        return { ok: true, finalUrl: response.url, contentType, tried };
      }
      await response.body?.cancel();
    } catch (error) {
      tried.push({ host: new URL(candidate).host, error: error.message });
    }
  }
  return { ok: false, tried };
}
async function checkProvider(provider, mint, fn) {
  try {
    const image = await fn();
    const url = imageFrom(image);
    const verified = await verifyImage(url);
    return { provider, mint, imageFound: Boolean(url), imageUrl: url, ...verified };
  } catch (error) {
    return { provider, mint, imageFound: false, ok: false, error: error.message };
  }
}
const results = [];
for (const mint of mints) {
  results.push(await checkProvider("Chord", mint, async () => {
    const item = await getJson("https://api.getchord.xyz/v1/chains/solana/token/" + encodeURIComponent(mint));
    return item.image || item.image_url || item.imageUrl || item.icon || item.logo || null;
  }));
  results.push(await checkProvider("GeckoTerminal", mint, async () => {
    const payload = await getJson("https://api.geckoterminal.com/api/v2/networks/solana/tokens/" + encodeURIComponent(mint) + "/info");
    const a = payload.data?.attributes || {};
    return a.image_url || a.image?.large || a.image?.small || a.image?.thumb || null;
  }));
  results.push(await checkProvider("Shrine", mint, async () => {
    const payload = await getJson("https://sol.shrine.trade/metadata?mint=" + encodeURIComponent(mint));
    const item = payload.token || payload.data?.token || payload.data || payload.result?.token || payload.result || payload;
    const metadata = item.metadata || item.tokenMetadata || item.token_metadata || {};
    const raw = item.image || item.image_url || item.imageUrl || item.image_uri || item.imageUri || item.icon || item.logo ||
      metadata.image || metadata.image_url || metadata.imageUri || metadata.image_uri || metadata.properties?.image ||
      item.extensions?.image || null;
    return typeof raw === "string" ? raw : raw?.uri || raw?.url || raw?.src || null;
  }));
}
const summary = {};
for (const provider of ["Chord", "GeckoTerminal", "Shrine"]) {
  const rows = results.filter(r => r.provider === provider);
  summary[provider] = {
    requested: rows.length,
    imageUrlsReturned: rows.filter(r => r.imageFound).length,
    imagesActuallyLoad: rows.filter(r => r.ok).length,
    failures: rows.filter(r => !r.ok).map(r => ({ mint: r.mint, error: r.error || r.tried }))
  };
}
console.log(JSON.stringify({ summary, results }, null, 2));
if (!results.some(r => r.ok)) process.exitCode = 1;
