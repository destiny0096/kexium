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
    const response = await fetch("https://api.fxtwitter.com/2/status/" + encodeURIComponent(id), {
      headers: { accept: "application/json", "user-agent": "KEXIUM/1.0 narrative-post-media" },
      signal: AbortSignal.timeout(9000)
    });
    if (!response.ok) return { found: false, image: "", video: "", text: "", published: "" };
    const payload = await response.json();
    const tweet = payload?.status || payload?.tweet || null;
    if (!tweet || typeof tweet !== "object" || !tweet.id) return { found: false, image: "", video: "", text: "", published: "" };
    const media = tweet.media || {};
    const photos = Array.isArray(media.photos) ? media.photos : [];
    const videos = Array.isArray(media.videos) ? media.videos : [];
    const all = Array.isArray(media.all) ? media.all : [];
    let image = "";
    for (const item of [...photos, ...all, ...videos]) {
      image ||= safeImage(item.url || item.preview_url || item.previewUrl || item.thumbnail_url || item.thumbnailUrl || "");
      if (image) break;
    }
    let video = "";
    for (const item of [...videos, ...all]) {
      const formats = Array.isArray(item.formats) ? item.formats : [];
      const mp4 = formats.filter(v => v.container === "mp4" || /\.mp4(?:$|[?#])/i.test(v.url || ""))
        .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0));
      video ||= mp4.map(v => safeVideo(v.url || "")).find(Boolean) || safeVideo(item.url || item.transcode_url || "") || "";
      if (video) break;
    }
    const text = typeof tweet.text === "string" ? tweet.text : (typeof tweet.raw_text?.text === "string" ? tweet.raw_text.text : "");
    const metric = value => value === null || value === undefined || value === "" ? null : (Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : null);
    const engagement = { likes: metric(tweet.likes), reposts: metric(tweet.reposts ?? tweet.retweets), replies: metric(tweet.replies), quotes: metric(tweet.quotes), views: metric(tweet.views) };
    return {
      found: Boolean(image || video || text),
      image,
      video,
      text,
      engagement,
      author: tweet.author?.screen_name ? "@" + tweet.author.screen_name : "",
      published: tweet.created_at || ""
    };
  } catch (error) {
    console.warn("KEXIUM FxTwitter media lookup failed:", error?.message || error);
    return { found: false, image: "", video: "", text: "", published: "" };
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
    const pinned = /timeline-Tweet--pinned|timeline-Tweet-pinned|data-testid=["']pinned|aria-label=["'][^"']*pinned/i.test(block);
    return id ? { id, text, published: time, image: images[0] || "", video, pinned } : null;
  }).filter(Boolean);
}
export default async function narrativePostHandler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
  const mint = String(req.query?.mint || "");
  const symbol = String(req.query?.symbol || "").replace(/^\$/, "").trim().slice(0, 20);
  const name = String(req.query?.name || "").trim().slice(0, 80);
  const narrative = String(req.query?.narrative || "").trim().slice(0, 300);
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
      if (!media.found) return res.status(200).json({ found: false });
      const value = {
        found: true,
        url: "https://x.com/" + handle + "/status/" + postId,
        author: media.author || "@" + handle,
        published: media.published || "",
        engagement: media.engagement,
        engagementUpdatedAt: new Date().toISOString(),
        image: media.image,
        video: media.video,
        text: media.text || ""
      };
      cache.set(key, { value, expiresAt: Date.now() + 5 * 60 * 1000 });
      return res.status(200).json(value);
    }
    // Query both independent sources. A non-empty partial timeline is NOT
    // evidence that the account has no pinned/original narrative post.
    const sources = await Promise.allSettled([
      (async () => {
        const response = await fetch(
          "https://api.fxtwitter.com/2/profile/" + encodeURIComponent(handle) + "/statuses?count=100",
          { headers: { accept: "application/json", "user-agent": "KEXIUM/1.0 narrative-post (+https://kexium.onrender.com)" }, signal: AbortSignal.timeout(11000) }
        );
        if (!response.ok) return [];
        const payload = await response.json();
        const entries = Array.isArray(payload.results) ? payload.results
          : Array.isArray(payload.tweets) ? payload.tweets
          : Array.isArray(payload.timeline) ? payload.timeline : [];
        return entries.flatMap(entry => {
          const statuses = entry?.type === "thread" && Array.isArray(entry.statuses) ? entry.statuses
            : Array.isArray(entry?.statuses) ? entry.statuses : [entry];
          return statuses.map(status => {
            const media = status?.media || {};
            const photos = Array.isArray(media.photos) ? media.photos : [];
            const videos = Array.isArray(media.videos) ? media.videos : [];
            const all = Array.isArray(media.all) ? media.all : [];
            const image = [...photos, ...all, ...videos].map(item =>
              safeImage(item.url || item.preview_url || item.previewUrl || item.thumbnail_url || item.thumbnailUrl || "")
            ).find(Boolean) || "";
            const video = [...videos, ...all].flatMap(item => {
              const formats = Array.isArray(item.formats) ? item.formats : [];
              return formats.filter(format => format.container === "mp4" || /\\.mp4(?:$|[?#])/i.test(format.url || ""))
                .sort((a,b) => Number(b.bitrate || 0) - Number(a.bitrate || 0))
                .map(format => safeVideo(format.url || ""));
            }).find(Boolean) || "";
            const text = typeof status?.text === "string" ? status.text
              : typeof status?.raw_text?.text === "string" ? status.raw_text.text : "";
            return status?.id ? {
              id: String(status.id), text, published: status.created_at || "",
              image, video, pinned: Boolean(status.pinned || status.is_pinned || status.isPinned),
              engagement: { likes: status.likes ?? null, reposts: status.reposts ?? status.retweets ?? null,
                replies: status.replies ?? null, quotes: status.quotes ?? null, views: status.views ?? null }
            } : null;
          }).filter(Boolean);
        });
      })(),
      (async () => {
        const endpoint = "https://syndication.twitter.com/srv/timeline-profile/screen-name/" +
          encodeURIComponent(handle) + "?showReplies=false&showHeader=false&showFooter=false&showBorder=false&transparent=false";
        const response = await fetch(endpoint, {
          headers: { accept: "application/json, text/html;q=0.9", "user-agent": "Mozilla/5.0 KEXIUM narrative lookup" },
          signal: AbortSignal.timeout(10000)
        });
        if (!response.ok) return [];
        const payload = await response.text();
        let html = payload;
        try {
          const json = JSON.parse(payload);
          html = typeof json.body === "string" ? json.body : typeof json.html === "string" ? json.html : payload;
        } catch {}
        return extractTweets(html);
      })()
    ]);
    const byId = new Map();
    for (const result of sources) {
      if (result.status !== "fulfilled") continue;
      for (const tweet of result.value) {
        const prior = byId.get(tweet.id);
        byId.set(tweet.id, prior ? {
          ...prior, ...tweet,
          text: tweet.text || prior.text || "",
          image: tweet.image || prior.image || "",
          video: tweet.video || prior.video || "",
          pinned: Boolean(tweet.pinned || prior.pinned),
          engagement: tweet.engagement || prior.engagement
        } : tweet);
      }
    }
    const tweets = [...byId.values()];
    // Some providers expose only a tweet ID or omit media in their timeline.
    // Hydrate likely candidates from the status endpoint before choosing one.
    const launchTerms = /\b(launch(?:ed)?|live|fair launch|mint|contract|ca:|introducing|official|available|trading|runes|solana|token)\b/i;
    const normalizedMint = mint.toLowerCase();
    const escapeRegExp = value => value.replace(/[.*+?^\x24{}()|[\]\\]/g, "\\$&");
    const normalizedName = name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const narrativeWords = [...new Set(narrative.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(/\s+/).filter(word => word.length >= 4 && !/^(this|that|with|from|your|token|official|project|coin|the|and|for|are|its|our|solana)$/.test(word)))];
    const scored = tweets.map((tweet, index) => {
      const text = tweet.text.toLowerCase();
      let score = text.includes(normalizedMint) ? 120 : 0;
      if (narrativeWords.length >= 2) {
        const matchedWords = narrativeWords.filter(word => new RegExp("(^|[^a-z0-9])" + escapeRegExp(word) + "([^a-z0-9]|$)", "i").test(tweet.text)).length;
        const overlap = matchedWords / narrativeWords.length;
        if ((matchedWords >= 2 && overlap >= 0.35) || (narrativeWords.length === 1 && matchedWords === 1)) score = Math.max(score, 76 + Math.round(overlap * 15));
      }
      const tickerMatch = symbol && new RegExp("(^|[^a-z0-9])\\$?" + escapeRegExp(symbol.toLowerCase()) + "([^a-z0-9]|$)", "i").test(tweet.text);
      if (tickerMatch) score = Math.max(score, launchTerms.test(tweet.text) ? 92 : 78);
      const normalizedText = text.replace(/[^a-z0-9]+/g, " ");
      const nameMatch = normalizedName.length >= 4 && normalizedText.includes(normalizedName);
      if (nameMatch) score = Math.max(score, launchTerms.test(tweet.text) ? 86 : 70);
      // A pinned post on the token's official profile can be its narrative even without ticker text.
      if (tweet.pinned) score = Math.max(score, 66);
      return { ...tweet, score, timelineOrder: index };
    }).filter(tweet => tweet.score >= 66)
      .sort((a, b) => b.score - a.score || Number(b.pinned) - Number(a.pinned) || a.timelineOrder - b.timelineOrder);
    const best = scored[0];
    const mediaFallback = best && !best.engagement ? await fetchTweetMedia(best.id) : {};
    const value = best ? {
      found: true,
      url: "https://x.com/" + handle + "/status/" + best.id,
      author: "@" + handle,
      published: best.published || "",
      engagement: best.engagement || mediaFallback.engagement || null,
      engagementUpdatedAt: new Date().toISOString(),
      image: best.image || mediaFallback.image || "",
      video: best.video || mediaFallback.video || "",
      text: best.text
    } : { found: false };
    cache.set(key, { value, expiresAt: Date.now() + 5 * 60 * 1000 });
    return res.status(200).json(value);
  } catch (error) {
    console.warn("KEXIUM narrative post lookup failed:", error?.message || error);
    return res.status(200).json({ found: false });
  }
}
