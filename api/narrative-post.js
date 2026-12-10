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
    return url.protocol === "https:" && url.hostname === "video.twimg.com" && /\.(mp4|m3u8)(?:$|[?#])/i.test(url.href) ? url.href : "";
  } catch { return ""; }
}
async function fetchTweetMedia(id) {
  try {
    const response = await fetch("https://cdn.syndication.twimg.com/tweet-result?id=" + encodeURIComponent(id) + "&lang=en", {
      headers: { accept: "application/json", "user-agent": "Mozilla/5.0 KEXIUM narrative media" },
      signal: AbortSignal.timeout(7000)
    });
    if (!response.ok) return { image: "", video: "" };
    const tweet = await response.json();
    const media = [
      ...(Array.isArray(tweet.mediaDetails) ? tweet.mediaDetails : []),
      ...(Array.isArray(tweet.extended_entities?.media) ? tweet.extended_entities.media : []),
      ...(Array.isArray(tweet.entities?.media) ? tweet.entities.media : []),
      ...(Array.isArray(tweet.photos) ? tweet.photos.map(photo => ({ ...photo, media_url_https: photo.url || photo.src })) : []),
      ...(tweet.video ? [tweet.video] : [])
    ];
    let image = "", video = "";
    for (const item of media) {
      image ||= safeImage(item.media_url_https || item.media_url || item.preview_image_url || item.media_url || item.url || item.src || "");
      const videoInfo = item.video_info || item.videoInfo || item.video?.video_info || {};\n      const variants = Array.isArray(videoInfo.variants) ? videoInfo.variants : [];
      const mp4 = variants.filter(v => v.content_type === "video/mp4" || /\.mp4(?:$|[?#])/i.test(v.url || ""))
        .sort((x, y) => Number(y.bitrate || 0) - Number(x.bitrate || 0));
      video ||= mp4.map(v => safeVideo(v.url || "")).find(Boolean) || "";
      if (!image && item.type === "video") image = safeImage(item.media_url_https || "");
    }
    return { image, video };
  } catch {
    return { image: "", video: "" };
  }
}
function extractTweets(html) {
  const blocks = html.match(/<div\b[^>]*class=["'][^"']*timeline-Tweet[^"']*["'][^>]*>[\s\S]*?(?=<div\b[^>]*class=["'][^"']*timeline-Tweet[^"']*["']|$)/gi) || [];
  return blocks.map(block => {
    const id = block.match(/data-tweet-id=["'](\d+)["']/i)?.[1];
    const textHtml = block.match(/<p\b[^>]*class=["'][^"']*timeline-Tweet-text[^"']*["'][^>]*>([\s\S]*?)<\/p>/i)?.[1] || "";
    const text = stripHtml(textHtml);
    const time = block.match(/<time\b[^>]*datetime=["']([^"']+)["']/i)?.[1] || "";
    const imageCandidates = [...block.matchAll(/<(?:img|source)\b[^>]*(?:src|data-src|data-original)=["']([^"']+)["']/gi)]
      .map(match => safeImage(decodeHtml(match[1])));
    const posterCandidates = [...block.matchAll(/poster=["']([^"']+)["']/gi)]
      .map(match => safeImage(decodeHtml(match[1])));
    const images = [...new Set([...imageCandidates, ...posterCandidates].filter(Boolean))]
      .filter(url => /\/media\//.test(url));
    const videoCandidates = [...block.matchAll(/<(?:video|source)\b[^>]*src=["']([^"']+)["']/gi)]
      .map(match => safeVideo(decodeHtml(match[1])));
    const video = [...new Set(videoCandidates)].find(Boolean) || "";
    return id && text ? { id, text, published: time, image: images[0] || "", video } : null;
  }).filter(Boolean);
}
export default async function narrativePostHandler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
  const mint = String(req.query?.mint || "");
  const symbol = String(req.query?.symbol || "").replace(/^\$/, "").trim().slice(0, 20);
  const name = String(req.query?.name || "").trim().slice(0, 80);
  const handle = String(req.query?.handle || "").replace(/^@/, "").trim();
  const postId = String(req.query?.postId || "").trim();
  if (!MINT_RE.test(mint) || !HANDLE_RE.test(handle) || (postId && !/^\d{10,25}$/.test(postId))) {
    return res.status(400).json({ error: "A valid token address and official X handle are required" });
  }
  const key = mint + ":" + handle.toLowerCase() + ":" + (postId || "latest");
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return res.status(200).json(cached.value);
  try {
    if (postId) {
      const media = await fetchTweetMedia(postId);
      const value = {
        found: true,
        url: "https://x.com/" + handle + "/status/" + postId,
        author: "@" + handle,
        published: "",
        image: media.image,
        video: media.video,
        text: ""
      };
      cache.set(key, { value, expiresAt: Date.now() + 6 * 60 * 60 * 1000 });
      return res.status(200).json(value);
    }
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
