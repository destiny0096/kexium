const base = process.env.KEXIUM_BASE_URL || "https://kexium.onrender.com";
const timeout = 12000;
async function json(url) {
  const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(url + " returned HTTP " + response.status);
  return response.json();
}
async function imageLoads(url) {
  if (!url) return false;
  try {
    const response = await fetch(url, {
      headers: { accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8", range: "bytes=0-0" },
      redirect: "follow",
      signal: AbortSignal.timeout(timeout)
    });
    const ok = response.ok && (response.headers.get("content-type") || "").toLowerCase().startsWith("image/");
    await response.body?.cancel();
    return ok;
  } catch { return false; }
}
const payload = await json(base + "/api/token-lifecycle?category=last&limit=15");
if (!payload.success || !Array.isArray(payload.items)) throw new Error("Last Chance endpoint returned no items");
const rows = payload.items;
const results = [];
for (const row of rows) {
  let image = row.image_url || null;
  let source = image ? "Last Chance API" : "none";
  if (!image && row.mint) {
    try {
      const info = await json("https://api.geckoterminal.com/api/v2/networks/solana/tokens/" + encodeURIComponent(row.mint) + "/info");
      const a = info.data?.attributes || {};
      image = a.image_url || a.image?.large || a.image?.small || a.image?.thumb || null;
      if (image) source = "GeckoTerminal client fallback";
    } catch {}
  }
  results.push({ mint: row.mint, name: row.name, source, imageUrl: image, imageLoads: await imageLoads(image) });
}
const summary = {
  returned: rows.length,
  apiImageUrls: rows.filter(r => r.image_url).length,
  resolvedImageUrls: results.filter(r => r.imageUrl).length,
  imagesActuallyLoad: results.filter(r => r.imageLoads).length,
  details: results
};
console.log(JSON.stringify(summary, null, 2));
if (rows.length && summary.imagesActuallyLoad === 0) process.exitCode = 1;
