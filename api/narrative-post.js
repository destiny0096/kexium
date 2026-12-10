const cache = new Map();
const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function decodeHtml(value = "") {
  return String(value)
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&#x27;/gi, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}
function stripHtml(value = "") {
  return decodeHtml(String(value).replace(/<br\s*\/?\s*>/gi, "\n").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ").trim();
}
function safeImage(value = "") {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && (url.hostname === "pbs.twimg.com" || url.hostname.endsWith(".twimg.com")) && !url.hostname.startsWith("video.") ? url.href : "";
  } catch { return ""; }
}
function safeVideo(value = "") {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "video.twimg.com" && /\\.(mp4|m3u8)(?:$|[?#])/i.test(url.href) ? url.href : "";
  } catch { return ""; }
}
function extractTweets(html) {
  const blocks = html.match(/<div\b[^>]*class=["'][^"']*timeline-Tweet[^"']*["'][^>]*>[\s\S]*?(?=<div\b[^>]*class=["'][^"']*timeline-Tweet[^"']*["']|$)/gi) || [];
  return blocks.map(block => {
    const id = block.match(/data-tweet-id=["'](\d+)["']/i)?.[1];
    const textHtml = block.match(/<p\b[^>]*class=["'][^"']*timeline-Tweet-text[^"']*["'][^>]*>([\s\S]*?)<\/p>/i)?.[1] || "";
    const text = stripHtml(textHtml);
    const time = block.match(/<time\b[^>]*datetime=["']([^"']+)["']/i)?.[1] || "";
    const imageCandidates = [...block.matchAll(/<(?:img|source)\\b[^>]*(?:src|data-src|data-original)=["']([^"']+)["']/gi)]
      .map(match => safeImage(decodeHtml(match[1])));
    const posterCandidates = [...block.matchAll(/poster=["']([^"']+)["']/gi)]
      .map(match => safeImage(decodeHtml(match[1])));
    const images = [...new Set([...imageCandidates, ...posterCandidates].filter(Boolean))]
      .filter(url => /\\/media\\//.test(url));
    const videoCandidates = [...block.matchAll(/<(?:video|source)\\b[^>]*src=["']([^"']+)["']/gi)]
      .map(match => safeVideo(decodeHtml(match[1])));
    const video = [...new Set(videoCandidates)].find(Boolean) || "";
    return id && text ? { id, text, published: time, image: images[0] || "", video } : null;
  }).filter(Boolean);
}
export default async function narrativePostHandler(req, res) {
  res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
  const mint = String(req.query?.mint || "");
  const symbol = String(req.query?.symbol || "").replace(/^\$/, "").trim().slice(0, 20);
  const name = String(req.query?.name || "").trim().slice(0, 80);
  const handle = String(req.query?.handle || "").replace(/^@/, "").trim();
  if (!MINT_RE.test(mint) || !HANDLE_RE.test(handle)) {
    return res.status(400).json({ error: "A valid token address and official X handle are required" });
  }
  const key = mint + ":" + handle.toLowerCase();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return res.status(200).json(cached.value);
  try {
    const endpoint = "https://syndication.twitter.com/srv/timeline-profile/screen-name/" +
      encodeURIComponent(handle) + "?showReplies=false&showHeader=false&showFooter=false&showBorder=false&transparent=false";
    const response = await fetch(endpoint, {
      headers: { accept: "application/json, text/html;q=0.9", "user-agent": "Mozilla/5.0 KEXIUM narrative lookup" },
      signal: AbortSignal.timeout(9000)
    });
    if (!response.ok) return res.status(200).json({ found: false });
    const payload = await response.text();
    let html = payload;
    try {
      const json = JSON.parse(payload);
      html = typeof json.body === "string" ? json.body : typeof json.html === "string" ? json.html : payload;
    } catch {}
    const tweets = extractTweets(html);
    const launchTerms = /\b(launch(?:ed)?|live|fair launch|mint|contract|ca:|introducing|official|available|trading)\b/i;
    const normalizedMint = mint.toLowerCase();
    const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const scored = tweets.map(tweet => {
      const text = tweet.text.toLowerCase();
      let score = text.includes(normalizedMint) ? 100 : 0;
      const tickerMatch = symbol && new RegExp("(^|[^a-z0-9])\\$?" + escapeRegExp(symbol.toLowerCase()) + "([^a-z0-9]|$)", "i").test(tweet.text);
      if (tickerMatch && launchTerms.test(tweet.text)) score = Math.max(score, 75);
      const nameMatch = name.length >= 4 && text.includes(name.toLowerCase());
      if (nameMatch && launchTerms.test(tweet.text)) score = Math.max(score, 55);
      return { ...tweet, score };
    }).filter(tweet => tweet.score >= 55).sort((a, b) => b.score - a.score);
    const best = scored[0];
    const value = best ? {
      found: true,
      url: "https://x.com/" + handle + "/status/" + best.id,
      author: "@" + handle,
      published: best.published || "",
      image: best.image || "",
      video: best.video || "",
      text: best.text
    } : { found: false };
    cache.set(key, { value, expiresAt: Date.now() + 6 * 60 * 60 * 1000 });
    return res.status(200).json(value);
  } catch (error) {
    console.warn("KEXIUM narrative post lookup failed:", error?.message || error);
    return res.status(200).json({ found: false });
  }
}
