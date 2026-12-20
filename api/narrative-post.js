import { getJ7FeedPosts } from "./j7-feed.js";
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
async function fetchTweetMedia(id, expectedHandle = "") {
  // FxTwitter API v2's documented response is { code, status, thread, author }.
  // Keep the canonical v2 route first; the handle route is a compatibility fallback.
  const endpoints = [
    "https://api.fxtwitter.com/2/status/" + encodeURIComponent(id),
    ...(expectedHandle ? ["https://api.fxtwitter.com/" + encodeURIComponent(expectedHandle) + "/status/" + encodeURIComponent(id)] : [])
  ];
  for (const endpoint of endpoints) {
    try {
      const response = await fetch(endpoint, {
        headers: { accept: "application/json", "user-agent": "KEXIUM/1.0 narrative-post-media (+https://kexium.onrender.com)" },
        signal: AbortSignal.timeout(5000)
      });
      if (!response.ok) {
        console.warn("KEXIUM exact X post lookup returned HTTP", response.status);
        continue;
      }
      const payload = await response.json();
      const tweet = payload?.status || payload?.data?.status || payload?.tweet || payload?.data?.tweet ||
        (payload?.id && (payload?.text || payload?.raw_text) ? payload : null);
      if (!tweet || typeof tweet !== "object") {
        console.warn("KEXIUM exact X post lookup had no status object; upstream code:", payload?.code ?? "missing");
        continue;
      }
      const returnedId = String(tweet.id || tweet.id_str || tweet.rest_id || "");
      if (returnedId && returnedId !== String(id)) {
        console.warn("KEXIUM exact X post lookup returned a different post ID");
        continue;
      }

      const media = tweet.media || tweet.extended_entities || tweet.entities || {};
      const photos = [
        ...(Array.isArray(media.photos) ? media.photos : []),
        ...(Array.isArray(media.all) ? media.all.filter(item => item?.type === "photo" || item?.type === "image") : []),
        ...(Array.isArray(media.media) ? media.media.filter(item => item?.type === "photo" || item?.type === "image") : [])
      ];
      const videos = [
        ...(Array.isArray(media.videos) ? media.videos : []),
        ...(Array.isArray(media.all) ? media.all.filter(item => item?.type === "video" || item?.type === "animated_gif" || item?.type === "gif") : []),
        ...(Array.isArray(media.media) ? media.media.filter(item => item?.type === "video" || item?.type === "animated_gif" || item?.type === "gif") : [])
      ];

      const image = photos.map(item => safeImage(
        item?.url || item?.media_url_https || item?.preview_url || item?.previewUrl || item?.thumbnail_url || item?.thumbnailUrl || ""
      )).find(Boolean) || videos.map(item => safeImage(item?.thumbnail_url || item?.preview_url || "")).find(Boolean) || "";

      let video = "";
      for (const item of videos) {
        const formats = Array.isArray(item?.formats) ? item.formats : [];
        const mp4 = formats
          .filter(format => format?.container === "mp4" || /\.mp4(?:$|[?#])/i.test(format?.url || ""))
          .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0));
        video = mp4.map(format => safeVideo(format.url || "")).find(Boolean) ||
          safeVideo(item?.url || item?.transcode_url || item?.video_url || "") || "";
        if (video) break;
      }

      const text = typeof tweet.text === "string" ? tweet.text :
        (typeof tweet.raw_text?.text === "string" ? tweet.raw_text.text :
        typeof tweet.full_text === "string" ? tweet.full_text : "");
      const metric = value => value === null || value === undefined || value === "" ? null :
        (Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : null);
      const authorHandle = tweet.author?.screen_name || tweet.author?.username ||
        tweet.user?.screen_name || tweet.user?.username || "";
      if (expectedHandle && (!authorHandle || authorHandle.replace(/^@/, "").toLowerCase() !== expectedHandle.toLowerCase())) {
        console.warn("KEXIUM exact X post author was missing or did not match the resolved official account");
        continue;
      }
      const engagement = {
        likes: metric(tweet.likes ?? tweet.favorite_count),
        reposts: metric(tweet.reposts ?? tweet.retweets ?? tweet.retweet_count),
        replies: metric(tweet.replies ?? tweet.reply_count),
        quotes: metric(tweet.quotes ?? tweet.quote_count),
        views: metric(tweet.views ?? tweet.view_count ?? tweet.views_count)
      };

      if (text || image || video) {
        console.info("KEXIUM exact X post verified", { postId: String(id), hasText: Boolean(text), hasImage: Boolean(image), hasVideo: Boolean(video) });
        return {
          found: true, image, video, text, engagement,
          author: authorHandle ? "@" + authorHandle.replace(/^@/, "") : "",
          published: tweet.created_at || tweet.createdAt || ""
        };
      }
      console.warn("KEXIUM exact X post resolved but contained no displayable text or media");
    } catch (error) {
      console.warn("KEXIUM X post endpoint failed:", error?.message || error);
    }
  }
  return { found: false, image: "", video: "", text: "", published: "" };
}
export function isLaunchAnnouncementText(value = "") {
  return /\b(?:introducing|we(?:'|’)re live|now live|live now|just launched|launch(?:ed|ing)?(?: today| now)?|fair launch|mint(?: is|ed)? live|contract address|ca is|trading is live|now trading|trading now|available to trade|live on|(?:coin|token)\s+arrives?)\b/i.test(String(value || ""));
}
export function parseXIdentity(value) {
  try {
    const url = new URL(String(value || ""));
    if (!/(^|\.)x\.com$|(^|\.)twitter\.com$/i.test(url.hostname)) return null;
    const parts = url.pathname.split("/").filter(Boolean);
    const handle = parts[0] || "";
    if (!HANDLE_RE.test(handle) || /^(i|home|explore|search|intent|share)$/i.test(handle)) return null;
    const statusIndex = parts.findIndex(part => part.toLowerCase() === "status");
    const postId = statusIndex >= 0 && /^\d{10,25}$/.test(parts[statusIndex + 1] || "") ? parts[statusIndex + 1] : "";
    return { handle, postId };
  } catch { return null; }
}
export function extractOfficialXIdentity(value, key = "", inX = false, depth = 0, found = {}) {
  if (depth > 10 || value == null) return found;
  if (typeof value === "string") {
    const xField = inX || /twitter|(^|[^a-z])x($|[^a-z])/i.test(key);
    const embeddedUrl = String(value).match(/https?:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/[A-Za-z0-9_]{1,15}(?:\/status\/\d{10,25})?/i)?.[0];
    const parsed = parseXIdentity(embeddedUrl || value);
    if (parsed) {
      // Exact status URLs are stronger evidence than profile-only links.
      // Keep traversing metadata so a profile URL encountered first cannot
      // hide the exact launch-post URL stored later in the same object.
      if (parsed.postId) {
        found.handle = parsed.handle;
        found.postId = parsed.postId;
      } else if (!found.handle) {
        found.handle = parsed.handle;
      }
      return found;
    }
    if (!xField) return found;
    if (/handle|username|screen.?name|user(name)?|^twitter$|^x$/i.test(key)) {
      const handle = value.trim().replace(/^@/, "");
      if (!found.handle && HANDLE_RE.test(handle) && !/^(i|home|explore|search|intent|share)$/i.test(handle)) found.handle = handle;
    }
    return found;
  }
  if (Array.isArray(value)) {
    for (const item of value) extractOfficialXIdentity(item, key, inX, depth + 1, found);
    return found;
  }
  if (typeof value === "object") {
    const platform = String(value.platform || value.type || value.name || "");
    const objectIsX = inX || /twitter|(^|[^a-z])x($|[^a-z])/i.test(platform);
    for (const [childKey, item] of Object.entries(value)) {
      const childIsX = objectIsX || /twitter|(^|[^a-z])x($|[^a-z])/i.test(childKey);
      extractOfficialXIdentity(item, childKey, childIsX, depth + 1, found);
    }
  }
  return found;
}
export function selectOriginalLaunchPost(tweets, { mint = "", symbol = "", name = "", narrative = "" } = {}) {
  const normalizedMint = String(mint).toLowerCase();
  const normalizedName = String(name).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const normalizedSymbol = String(symbol).replace(/^\$/, "").trim().toLowerCase();
  const narrativeWords = [...new Set(String(narrative).toLowerCase()
    .replace(/[^a-z0-9]+/g, " ").split(/\s+/)
    .filter(word => word.length >= 4 && !/^(this|that|with|from|your|token|official|project|coin|the|and|for|are|its|our|solana)$/.test(word)))];
  const candidates = (Array.isArray(tweets) ? tweets : []).map((tweet, index) => {
    const text = String(tweet?.text || "");
    const lower = text.toLowerCase();
    const tokens = lower.match(/[a-z0-9]+/g) || [];
    const normalizedText = tokens.join(" ");
    let identityScore = 0;
    if (normalizedMint && lower.includes(normalizedMint)) identityScore = Math.max(identityScore, 160);
    if (normalizedSymbol.length >= 2 && tokens.includes(normalizedSymbol)) identityScore = Math.max(identityScore, 112);
    if (normalizedName.length >= 4 && normalizedText.includes(normalizedName)) identityScore = Math.max(identityScore, 108);
    if (narrativeWords.length >= 2) {
      const matched = narrativeWords.filter(word => tokens.includes(word)).length;
      const overlap = matched / narrativeWords.length;
      if (matched >= 2 && (overlap >= 0.5 || matched >= 3)) {
        identityScore = Math.max(identityScore, 76 + Math.round(overlap * 18));
      }
    }
    const isLaunchAnnouncement = isLaunchAnnouncementText(text);
    const pinned = Boolean(tweet?.pinned);
    // A generic launch announcement or a pinned tweet is never enough by itself.
    // The post must also contain evidence tied to this particular token.
    const verifiedCandidate = identityScore >= 70 && (isLaunchAnnouncement || pinned);
    return {
      ...tweet,
      identityScore,
      score: identityScore + (isLaunchAnnouncement ? 14 : 0) + (pinned ? 4 : 0),
      isLaunchAnnouncement,
      timelineOrder: index,
      verifiedCandidate
    };
  }).filter(tweet => tweet.verifiedCandidate);
  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (Number(b.isLaunchAnnouncement) !== Number(a.isLaunchAnnouncement)) return Number(b.isLaunchAnnouncement) - Number(a.isLaunchAnnouncement);
    if (a.isLaunchAnnouncement && b.isLaunchAnnouncement) {
      const aTime = Date.parse(a.published || "") || Infinity;
      const bTime = Date.parse(b.published || "") || Infinity;
      if (aTime !== bTime) return aTime - bTime;
    }
    if (Number(b.pinned) !== Number(a.pinned)) return Number(b.pinned) - Number(a.pinned);
    return a.timelineOrder - b.timelineOrder;
  });
  if (candidates[0]) return candidates[0];

  // Some legitimate launch announcements do not repeat the ticker, name or
  // mint. If the same verified account later publishes the exact mint, use
  // that post as an identity anchor and look for a nearby token-launch
  // announcement from that account. This avoids rejecting posts such as
  // "$COIN arrives today" merely because the CA was posted separately.
  const mintAnchors = normalizedMint
    ? (Array.isArray(tweets) ? tweets : []).filter(tweet =>
        String(tweet?.text || "").toLowerCase().includes(normalizedMint))
    : [];
  const anchorTimes = mintAnchors
    .map(tweet => Date.parse(tweet?.published || ""))
    .filter(Number.isFinite);
  if (!anchorTimes.length) return null;

  const contextualLaunches = (Array.isArray(tweets) ? tweets : [])
    .map((tweet, index) => {
      const text = String(tweet?.text || "");
      const tokenReference = /\b(?:coin|token|mint|contract address|\$[a-z0-9]{2,12})\b/i.test(text);
      const launchSignal = isLaunchAnnouncementText(text);
      const publishedTime = Date.parse(tweet?.published || "");
      if (!tokenReference || !launchSignal || !Number.isFinite(publishedTime)) return null;
      const nearestAnchorDistance = Math.min(...anchorTimes.map(time => Math.abs(time - publishedTime)));
      const withinAnchorWindow = nearestAnchorDistance <= 14 * 24 * 60 * 60 * 1000;
      if (!withinAnchorWindow) return null;
      return {
        ...tweet,
        identityScore: 70,
        score: 84,
        isLaunchAnnouncement: true,
        timelineOrder: index,
        verifiedCandidate: true,
        identityAnchor: "official-account-mint-post"
      };
    })
    .filter(Boolean)
    .sort((a, b) => {
      const aTime = Date.parse(a.published || "") || Infinity;
      const bTime = Date.parse(b.published || "") || Infinity;
      return aTime - bTime || a.timelineOrder - b.timelineOrder;
    });
  return contextualLaunches[0] || null;
}
export function mergeOfficialXIdentity(requestedHandle = "", requestedPostId = "", metadataIdentity = {}) {
  const metadataHandle = String(metadataIdentity?.handle || "").replace(/^@/, "").trim();
  const requested = String(requestedHandle || "").replace(/^@/, "").trim();
  const handle = HANDLE_RE.test(metadataHandle) ? metadataHandle : requested;
  const metadataPostId = String(metadataIdentity?.postId || "").trim();
  const requestedId = String(requestedPostId || "").trim();
  const postId = /^\d{10,25}$/.test(metadataPostId) ? metadataPostId :
    (metadataHandle && requested && metadataHandle.toLowerCase() !== requested.toLowerCase() ? "" : requestedId);
  return { handle: HANDLE_RE.test(handle) ? handle : "", postId: /^\d{10,25}$/.test(postId) ? postId : "" };
}
async function resolveOfficialXIdentity(mint) {
  let geckoIdentity = {};
  try {
    const response = await fetch("https://api.geckoterminal.com/api/v2/networks/solana/tokens/" + encodeURIComponent(mint) + "/info", {
      headers: { accept: "application/json;version=20230203", "user-agent": "KEXIUM/1.0 official-x-resolver" },
      signal: AbortSignal.timeout(4000)
    });
    if (response.ok) {
      const payload = await response.json();
      geckoIdentity = extractOfficialXIdentity(payload?.data?.attributes || {});
      if (geckoIdentity.handle) return geckoIdentity;
    }
  } catch (error) {
    console.warn("KEXIUM GeckoTerminal X metadata lookup failed:", error?.message || error);
  }

  // GeckoTerminal does not expose social links for every Solana token.
  // DexScreener's per-token pair endpoint often has the same token's
  // verified profile links, so use it as a fallback when no X handle exists.
  try {
    const response = await fetch("https://api.dexscreener.com/latest/dex/tokens/" + encodeURIComponent(mint), {
      headers: { accept: "application/json", "user-agent": "KEXIUM/1.0 official-x-resolver" },
      signal: AbortSignal.timeout(4500)
    });
    if (!response.ok) {
      console.warn("KEXIUM DexScreener X metadata lookup returned HTTP", response.status);
      return geckoIdentity;
    }
    const payload = await response.json();
    const pairs = (Array.isArray(payload?.pairs) ? payload.pairs : [])
      .filter(pair => String(pair?.chainId || "").toLowerCase() === "solana" &&
        [pair?.baseToken?.address, pair?.quoteToken?.address]
          .some(address => String(address || "").toLowerCase() === String(mint).toLowerCase()))
      .sort((a, b) => Number(b?.liquidity?.usd || 0) - Number(a?.liquidity?.usd || 0));
    for (const pair of pairs) {
      const info = pair?.info || {};
      const identity = extractOfficialXIdentity({
        socials: Array.isArray(info.socials) ? info.socials : [],
        websites: Array.isArray(info.websites) ? info.websites : []
      });
      if (identity.handle) return identity;
    }
  } catch (error) {
    console.warn("KEXIUM DexScreener X metadata lookup failed:", error?.message || error);
  }
  return geckoIdentity;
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
    return id && text ? { id, text, published: time, image: images[0] || "", video, pinned } : null;
  }).filter(Boolean);
}
export function extractMintSearchStatusCandidates(xml, handle, mint) {
  const expectedHandle = String(handle || "").replace(/^@/, "").toLowerCase();
  const expectedMint = String(mint || "").toLowerCase();
  if (!expectedHandle || !expectedMint) return [];
  const items = String(xml || "").match(/<item\b[\s\S]*?<\/item>/gi) || [];
  const candidates = [];
  for (const item of items) {
    const readTag = name => {
      const match = item.match(new RegExp("<" + name + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + name + ">", "i"));
      return match ? decodeHtml(match[1].replace(/<!\[CDATA\[|\]\]>/g, "").trim()) : "";
    };
    const link = readTag("link");
    const evidence = (readTag("title") + " " + readTag("description")).toLowerCase();
    if (!evidence.includes(expectedMint)) continue;
    let parsed;
    try { parsed = new URL(link); } catch { continue; }
    const parts = parsed.pathname.split("/").filter(Boolean);
    const statusIndex = parts.findIndex(part => part.toLowerCase() === "status");
    let statusId = statusIndex >= 0 ? parts[statusIndex + 1] : "";
    const isDirectX = /(^|\.)x\.com$|(^|\.)twitter\.com$/i.test(parsed.hostname);
    const isSearchMirror = ["teapawt.org", "www.teapawt.org", "xitter.gq", "www.xitter.gq"].includes(parsed.hostname.toLowerCase());
    if (isDirectX) {
      if ((parts[0] || "").toLowerCase() !== expectedHandle) continue;
    } else if (isSearchMirror) {
      // A mirror is acceptable only when the search result itself links to
      // this exact account's individual status page. Never interpret profile
      // pagination cursors as tweet IDs.
      if ((parts[0] || "").toLowerCase() !== expectedHandle || statusIndex < 0) continue;
    } else {
      continue;
    }
    if (!statusId || !/^\d{10,25}$/.test(statusId)) continue;
    candidates.push({ id: statusId, url: "https://x.com/" + expectedHandle + "/status/" + statusId });
  }
  return [...new Map(candidates.map(candidate => [candidate.id, candidate])).values()];
}

export function extractMintSearchHtmlCandidates(html, handle, mint) {
  const expectedHandle = String(handle || "").replace(/^@/, "").toLowerCase();
  const expectedMint = String(mint || "").toLowerCase();
  if (!expectedHandle || !expectedMint) return [];
  const source = String(html || "");
  const blocks = source.match(/<div\\b[^>]*class=["'][^"']*\\bresult\\b[^"']*["'][^>]*>[\\s\\S]*?(?=<div\\b[^>]*class=["'][^"']*\\bresult\\b|$)/gi) || [];
  const candidates = [];
  for (const block of blocks) {
    if (!stripHtml(block).toLowerCase().includes(expectedMint)) continue;
    const anchors = [...block.matchAll(/<a\\b[^>]*class=["'][^"']*result__a[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>/gi)];
    for (const match of anchors) {
      let rawUrl = decodeHtml(match[1]);
      try {
        if (rawUrl.startsWith("//")) rawUrl = "https:" + rawUrl;
        let parsed = new URL(rawUrl);
        if (/duckduckgo\\.com$/i.test(parsed.hostname)) {
          const redirected = parsed.searchParams.get("uddg");
          if (redirected) parsed = new URL(redirected);
        }
        const parts = parsed.pathname.split("/").filter(Boolean);
        const statusIndex = parts.findIndex(part => part.toLowerCase() === "status");
        const statusId = statusIndex >= 0 ? parts[statusIndex + 1] : "";
        const directX = /(^|\\.)x\\.com$|(^|\\.)twitter\\.com$/i.test(parsed.hostname);
        const mirror = ["teapawt.org", "www.teapawt.org", "xitter.gq", "www.xitter.gq"].includes(parsed.hostname.toLowerCase());
        if ((!directX && !mirror) || (parts[0] || "").toLowerCase() !== expectedHandle ||
            !/^\\d{10,25}$/.test(statusId || "")) continue;
        candidates.push({ id: statusId, url: "https://x.com/" + expectedHandle + "/status/" + statusId });
      } catch {}
    }
  }
  return [...new Map(candidates.map(candidate => [candidate.id, candidate])).values()];
}

export function extractGoogleMintStatusCandidates(html, handle, mint) {
  const expectedHandle = String(handle || "").replace(/^@/, "").toLowerCase();
  const expectedMint = String(mint || "").toLowerCase();
  if (!expectedHandle || !expectedMint) return [];
  const source = String(html || "");
  const candidates = [];
  // Google result cards place the destination link and indexed snippet in
  // the same result container. Accept only a direct individual status URL
  // whose surrounding indexed text includes the exact contract address.
  const anchors = [...source.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)];
  for (const match of anchors) {
    let rawUrl = decodeHtml(match[1]);
    try {
      if (rawUrl.startsWith("//")) rawUrl = "https:" + rawUrl;
      let parsed = new URL(rawUrl, "https://www.google.com");
      if (/google\.[a-z.]+$/i.test(parsed.hostname)) {
        const redirected = parsed.searchParams.get("q") || parsed.searchParams.get("url");
        if (redirected) parsed = new URL(redirected);
      }
      const parts = parsed.pathname.split("/").filter(Boolean);
      const statusIndex = parts.findIndex(part => part.toLowerCase() === "status");
      const statusId = statusIndex >= 0 ? parts[statusIndex + 1] : "";
      const directX = /(^|\.)x\.com$|(^|\.)twitter\.com$/i.test(parsed.hostname);
      const mirror = ["teapawt.org", "www.teapawt.org", "xitter.gq", "www.xitter.gq"].includes(parsed.hostname.toLowerCase());
      if ((!directX && !mirror) || (parts[0] || "").toLowerCase() !== expectedHandle ||
          !/^\d{10,25}$/.test(statusId || "")) continue;
      const start = Math.max(0, match.index - 1800);
      const end = Math.min(source.length, match.index + match[0].length + 2200);
      const evidence = stripHtml(source.slice(start, end)).toLowerCase();
      if (!evidence.includes(expectedMint)) continue;
      candidates.push({ id: statusId, url: "https://x.com/" + expectedHandle + "/status/" + statusId });
    } catch {}
  }
  return [...new Map(candidates.map(candidate => [candidate.id, candidate])).values()];
}

async function searchGooglePublicXForMint(handle, mint) {
  const query = 'site:teapawt.org/' + handle + '/status "' + mint + '"';
  try {
    const endpoint = "https://www.google.com/search?num=20&q=" + encodeURIComponent(query);
    const response = await fetch(endpoint, {
      headers: { accept: "text/html,application/xhtml+xml", "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36" },
      signal: AbortSignal.timeout(6500)
    });
    if (!response.ok) {
      console.warn("KEXIUM Google public X search returned HTTP", response.status);
      return [];
    }
    return extractGoogleMintStatusCandidates(await response.text(), handle, mint);
  } catch (error) {
    console.warn("KEXIUM Google public X search failed:", error?.message || error);
    return [];
  }
}

async function searchRedditForXStatus(handle, mint) {
  const expectedHandle = String(handle || "").replace(/^@/, "").toLowerCase();
  const expectedMint = String(mint || "").toLowerCase();
  if (!expectedHandle || !expectedMint) return [];
  const queries = [
    '"' + mint + '"',
    '"' + mint + '" "' + handle + '"',
    'Crypto of Thrones "' + mint + '"'
  ];
  const candidates = [];
  for (const query of queries) {
    try {
      const endpoint = "https://www.reddit.com/search.json?" +
        new URLSearchParams({ q: query, sort: "relevance", t: "all", limit: "50", raw_json: "1" }).toString();
      const response = await fetch(endpoint, {
        headers: { accept: "application/json", "user-agent": "KEXIUM/1.0 (public token narrative discovery)" },
        signal: AbortSignal.timeout(6500)
      });
      if (!response.ok) {
        console.warn("KEXIUM Reddit public search returned HTTP", response.status);
        continue;
      }
      const payload = await response.json();
      const posts = Array.isArray(payload?.data?.children) ? payload.data.children : [];
      for (const item of posts) {
        const post = item?.data || {};
        const evidence = [post.title, post.selftext, post.url, post.permalink].join("\n").toLowerCase();
        if (!evidence.includes(expectedMint)) continue;
        const urls = [post.url, post.selftext, post.title].join("\n").match(/https?:\/\/(?:www\.)?(?:x\.com|twitter\.com)\/[^\s<>"')]+/gi) || [];
        for (const raw of urls) {
          try {
            const parsed = new URL(raw.replace(/[.,;!?]+$/, ""));
            const parts = parsed.pathname.split("/").filter(Boolean);
            const statusIndex = parts.findIndex(part => part.toLowerCase() === "status");
            const statusId = statusIndex >= 0 ? parts[statusIndex + 1] : "";
            if (!/^\d{10,25}$/.test(statusId || "") ||
                (parts[0] || "").replace(/^@/, "").toLowerCase() !== expectedHandle) continue;
            candidates.push({ id: statusId, url: "https://x.com/" + expectedHandle + "/status/" + statusId, source: "reddit-exact-mint-link" });
          } catch {}
        }
      }
    } catch (error) {
      console.warn("KEXIUM Reddit public search failed:", error?.message || error);
    }
  }
  return [...new Map(candidates.map(candidate => [candidate.id, candidate])).values()];
}

async function searchPublicXForMint(handle, mint) {
  const queries = [
    'site:x.com/' + handle + '/status "' + mint + '"',
    'site:twitter.com/' + handle + '/status "' + mint + '"',
    'site:teapawt.org/' + handle + '/status "' + mint + '"',
    'site:xitter.gq/' + handle + '/status "' + mint + '"'
  ];
  const candidates = [];
  // Google may expose an individual Teapawt status URL even when the mirror's
  // own search API is gated. Only exact-mint snippets and individual status
  // URLs are accepted; no profile or timeline pages are crawled.
  candidates.push(...await searchGooglePublicXForMint(handle, mint));
  // Try DuckDuckGo's public HTML results as a second independent index.
  // No profile/timeline crawling: only result URLs for individual status IDs
  // whose indexed snippet contains the exact mint are eligible.
  for (const query of queries) {
    try {
      const endpoint = "https://html.duckduckgo.com/html/?q=" + encodeURIComponent(query);
      const response = await fetch(endpoint, {
        headers: { accept: "text/html,application/xhtml+xml", "user-agent": "Mozilla/5.0 KEXIUM contract-address X search" },
        signal: AbortSignal.timeout(5000)
      });
      if (!response.ok) {
        console.warn("KEXIUM DuckDuckGo public X search returned HTTP", response.status);
        continue;
      }
      candidates.push(...extractMintSearchHtmlCandidates(await response.text(), handle, mint));
    } catch (error) {
      console.warn("KEXIUM DuckDuckGo public X search failed:", error?.message || error);
    }
  }
  // Keep Bing RSS as a fallback public index, not as the only discovery source.
  for (const query of queries) {
    try {
      const endpoint = "https://www.bing.com/search?format=rss&q=" + encodeURIComponent(query);
      const response = await fetch(endpoint, {
        headers: { accept: "application/rss+xml, application/xml;q=0.9, text/xml;q=0.8", "user-agent": "Mozilla/5.0 KEXIUM contract-address X search" },
        signal: AbortSignal.timeout(5000)
      });
      if (!response.ok) {
        console.warn("KEXIUM Bing public X search returned HTTP", response.status);
        continue;
      }
      candidates.push(...extractMintSearchStatusCandidates(await response.text(), handle, mint));
    } catch (error) {
      console.warn("KEXIUM Bing public X search failed:", error?.message || error);
    }
  }
  return [...new Map(candidates.map(candidate => [candidate.id, candidate])).values()];
}

export default async function narrativePostHandler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
  const mint = String(req.query?.mint || "");
  const symbol = String(req.query?.symbol || "").replace(/^\$/, "").trim().slice(0, 20);
  const name = String(req.query?.name || "").trim().slice(0, 80);
  const narrative = String(req.query?.narrative || "").trim().slice(0, 300);
  const requestedHandle = String(req.query?.handle || "").replace(/^@/, "").trim();
  const requestedPostId = String(req.query?.postId || "").trim();
  if (!MINT_RE.test(mint) || (requestedHandle && !HANDLE_RE.test(requestedHandle)) || (requestedPostId && !/^\d{10,25}$/.test(requestedPostId))) {
    return res.status(400).json({ error: "A valid token address and optional official X identity are required" });
  }
  // Read canonical metadata even when the UI supplied a profile. If the UI
  // already has an exact post URL, resolve it in parallel so metadata lookup
  // latency cannot consume the entire popup request budget.
  const [metadataIdentity, requestedExactMedia] = await Promise.all([
    resolveOfficialXIdentity(mint),
    requestedHandle && requestedPostId ? fetchTweetMedia(requestedPostId, requestedHandle) : Promise.resolve(null)
  ]);
  const { handle, postId } = mergeOfficialXIdentity(requestedHandle, requestedPostId, metadataIdentity);
  if (!HANDLE_RE.test(handle)) return res.status(200).json({ found: false });

  // Prefer the authenticated J7Tracker live feed when it already contains
  // the token's verified official-account post. Keep the existing X lookup
  // providers as a fallback when the account is not in the J7 feed.
  const liveTweets = getJ7FeedPosts(handle);
  const liveBest = postId
    ? liveTweets.find(tweet => String(tweet.id) === postId)
    : selectOriginalLaunchPost(liveTweets, { mint, symbol, name, narrative });
  if (liveBest) {
    const liveId = String(liveBest.id);
    const engagementMissing = !liveBest.engagement ||
      Object.values(liveBest.engagement).every(value => value === null || value === undefined || value === "");
    const mediaMissing = !liveBest.image && !liveBest.video;
    let mediaFallback = {};
    if (engagementMissing || mediaMissing) {
      const resolved = await fetchTweetMedia(liveId, handle);
      if (resolved.found && (!resolved.author || resolved.author.replace(/^@/, "").toLowerCase() === handle.toLowerCase())) {
        mediaFallback = resolved;
      }
    }
    const metric = key => liveBest.engagement?.[key] ?? mediaFallback.engagement?.[key] ?? null;
    const liveValue = {
      found: true,
      url: "https://x.com/" + handle + "/status/" + liveId,
      author: mediaFallback.author || "@" + handle,
      published: liveBest.published || mediaFallback.published || "",
      engagement: {
        likes: metric("likes"),
        reposts: metric("reposts"),
        replies: metric("replies"),
        quotes: metric("quotes"),
        views: metric("views")
      },
      engagementUpdatedAt: new Date().toISOString(),
      image: liveBest.image || mediaFallback.image || "",
      video: liveBest.video || mediaFallback.video || "",
      text: liveBest.text || mediaFallback.text || "",
      source: "j7tracker"
    };
    cache.set(mint + ":" + handle.toLowerCase() + ":" + (postId || "latest"), {
      value: liveValue,
      expiresAt: Date.now() + 60 * 1000
    });
    return res.status(200).json(liveValue);
  }

  const key = mint + ":" + handle.toLowerCase() + ":" + (postId || "latest");
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return res.status(200).json(cached.value);
  try {
    if (postId) {
      let media = requestedExactMedia && postId === requestedPostId &&
        (requestedExactMedia.author && requestedExactMedia.author.replace(/^@/, "").toLowerCase() === handle.toLowerCase())
        ? requestedExactMedia
        : await fetchTweetMedia(postId, handle);
      if (!media.found || (media.author && media.author.replace(/^@/, "").toLowerCase() !== handle.toLowerCase())) {
        return res.status(200).json({ found: false });
      }
      // COT proof run: an exact post ID is not enough. Require the retrieved
      // official-account post itself to contain the exact token mint.
      const COT_TEST_MINT = "5kqi4kDq56H9UfHq14jXtmy189zpyxaYdXCQ4qHvDtHW";
      if (mint === COT_TEST_MINT && handle.toLowerCase() === "cot__gg" &&
          !String(media.text || "").toLowerCase().includes(mint.toLowerCase())) {
        return res.status(200).json({
          found: false,
          searchMode: "exact-post-id-verification",
          reason: "The requested official-account post did not contain the exact COT mint."
        });
      }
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
    // COT-only proof run: search public indexed X posts by the exact mint.
    // Other tokens keep their current path until this isolated test is verified.
    const COT_TEST_MINT = "5kqi4kDq56H9UfHq14jXtmy189zpyxaYdXCQ4qHvDtHW";
    if (mint === COT_TEST_MINT && handle.toLowerCase() === "cot__gg") {
      const candidates = await searchPublicXForMint(handle, mint);
      if (!candidates.length) {
        // Reddit is only a lead; the linked X post must pass exact author and mint checks below.
        candidates.push(...await searchRedditForXStatus(handle, mint));
      }
      for (const candidate of candidates) {
        const post = await fetchTweetMedia(candidate.id, handle);
        if (!post.found || !post.author || post.author.replace(/^@/, "").toLowerCase() !== handle.toLowerCase()) continue;
        if (!String(post.text || "").toLowerCase().includes(mint.toLowerCase())) continue;
        const value = {
          found: true,
          url: candidate.url,
          author: post.author,
          published: post.published || "",
          engagement: post.engagement,
          engagementUpdatedAt: new Date().toISOString(),
          image: post.image || "",
          video: post.video || "",
          text: post.text
        };
        cache.set(key, { value, expiresAt: Date.now() + 5 * 60 * 1000 });
        return res.status(200).json(value);
      }
      const value = { found: false, searchMode: "exact-mint-public-x-search", reason: "No indexed X status passed exact mint and official-author verification." };
      cache.set(key, { value, expiresAt: Date.now() + 60 * 1000 });
      return res.status(200).json(value);
    }
    // Use FxTwitter's structured profile timeline first. The old syndication
    // HTML frequently omits timeline blocks or changes markup, causing false
    // "not found" results even when the official account has matching posts.
    let tweets = [];
    try {
      // FxTwitter returns a cursor-paginated results array. The original launch
      // post is often older than the first 100 posts, so walk a small number of
      // pages instead of treating the newest page as the entire account history.
      let cursor = "";
      const seenCursors = new Set();
      for (let page = 0; page < 3; page++) {
        const query = new URLSearchParams({ count: "100" });
        if (cursor) query.set("cursor", cursor);
        const timelineResponse = await fetch(
          "https://api.fxtwitter.com/2/profile/" + encodeURIComponent(handle) + "/statuses?" + query.toString(),
          { headers: { accept: "application/json", "user-agent": "KEXIUM/1.0 narrative-post (+https://kexium.onrender.com)" }, signal: AbortSignal.timeout(4500) }
        );
        if (timelineResponse.status === 204 || timelineResponse.status === 404) break;
        if (!timelineResponse.ok) {
          console.warn("KEXIUM FxTwitter timeline lookup returned HTTP", timelineResponse.status);
          break;
        }
        const timeline = await timelineResponse.json();
        const entries = Array.isArray(timeline.results) ? timeline.results :
          Array.isArray(timeline.data?.results) ? timeline.data.results : [];
        const readText = status => {
          const raw = status?.raw_text;
          return typeof status?.text === "string" ? status.text :
            typeof raw === "string" ? raw :
            typeof raw?.text === "string" ? raw.text :
            typeof status?.full_text === "string" ? status.full_text :
            typeof status?.note_tweet?.text === "string" ? status.note_tweet.text : "";
        };
        const normalized = entries.flatMap(entry => {
          const statuses = entry?.type === "thread" && Array.isArray(entry.statuses) ? entry.statuses : [entry];
          return statuses.map(status => {
            const legacy = status?.legacy || status?.tweet || status?.status || status || {};
            const id = String(status?.id || status?.id_str || status?.rest_id || legacy?.id_str || legacy?.id || "");
            const text = readText(status) || readText(legacy);
            const author = status?.author?.screen_name || status?.author?.username ||
              status?.user?.screen_name || status?.user?.username ||
              legacy?.user?.screen_name || legacy?.user?.username ||
              entry?.author?.screen_name || entry?.author?.username || "";
            if (!/^\d{10,25}$/.test(id) || !text) return null;
            if (author && author.replace(/^@/, "").toLowerCase() !== handle.toLowerCase()) return null;
            if (status?.retweeted_status || legacy?.retweeted_status || /^RT\s+@/i.test(text)) return null;
            const media = status?.media || status?.extended_entities || status?.entities ||
              legacy?.extended_entities || legacy?.entities || {};
            const photos = [
              ...(Array.isArray(media.photos) ? media.photos : []),
              ...(Array.isArray(media.all) ? media.all.filter(item => item?.type === "photo" || item?.type === "image") : []),
              ...(Array.isArray(media.media) ? media.media.filter(item => item?.type === "photo" || item?.type === "image") : [])
            ];
            const videos = [
              ...(Array.isArray(media.videos) ? media.videos : []),
              ...(Array.isArray(media.all) ? media.all.filter(item => item?.type === "video" || item?.type === "animated_gif" || item?.type === "gif") : []),
              ...(Array.isArray(media.media) ? media.media.filter(item => item?.type === "video" || item?.type === "animated_gif" || item?.type === "gif") : [])
            ];
            const image = photos.map(item => safeImage(
              item?.url || item?.media_url_https || item?.preview_url || item?.thumbnail_url || ""
            )).find(Boolean) || videos.map(item => safeImage(item?.thumbnail_url || item?.preview_url || "")).find(Boolean) || "";
            const video = videos.flatMap(item => (Array.isArray(item?.formats) ? item.formats : [])
              .filter(format => format?.container === "mp4" || /\\.mp4(?:$|[?#])/i.test(format?.url || ""))
              .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0))
              .map(format => safeVideo(format.url || ""))).find(Boolean) ||
              videos.map(item => safeVideo(item?.url || item?.video_url || "")).find(Boolean) || "";
            const engagement = {
              likes: status?.likes ?? status?.favorite_count ?? legacy?.favorite_count ?? null,
              reposts: status?.reposts ?? status?.retweets ?? status?.retweet_count ?? legacy?.retweet_count ?? null,
              replies: status?.replies ?? status?.reply_count ?? legacy?.reply_count ?? null,
              quotes: status?.quotes ?? status?.quote_count ?? legacy?.quote_count ?? null,
              views: status?.views ?? status?.view_count ?? status?.views_count ?? legacy?.view_count ?? null
            };
            return {
              id, text, author, published: status?.created_at || status?.createdAt || legacy?.created_at || "",
              image, video, pinned: Boolean(status?.pinned || status?.is_pinned || legacy?.pinned),
              engagement
            };
          }).filter(Boolean);
        });
        const knownIds = new Set(tweets.map(tweet => tweet.id));
        for (const tweet of normalized) if (!knownIds.has(tweet.id)) tweets.push(tweet);
        const nextCursor = String(timeline?.cursor?.bottom || timeline?.cursor?.next || "");
        if (!nextCursor || seenCursors.has(nextCursor) || entries.length < 100) break;
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
    } catch (error) {
      console.warn("KEXIUM FxTwitter timeline lookup failed:", error?.message || error);
    }
    // Always merge the independent X syndication timeline. The structured
    // endpoint can return a partial page that omits the original launch post.
    try {
      const endpoint = "https://syndication.twitter.com/srv/timeline-profile/screen-name/" +
        encodeURIComponent(handle) + "?showReplies=false&showHeader=false&showFooter=false&showBorder=false&transparent=false";
      const response = await fetch(endpoint, {
        headers: { accept: "application/json, text/html;q=0.9", "user-agent": "Mozilla/5.0 KEXIUM narrative lookup" },
        signal: AbortSignal.timeout(3500)
      });
      if (response.ok) {
        const payload = await response.text();
        let html = payload;
        try {
          const json = JSON.parse(payload);
          html = typeof json.body === "string" ? json.body : typeof json.html === "string" ? json.html : payload;
        } catch {}
        const syndicationTweets = extractTweets(html);
        const known = new Set(tweets.map(tweet => tweet.id));
        for (const tweet of syndicationTweets) if (!known.has(tweet.id)) tweets.push(tweet);
      }
    } catch (error) {
      console.warn("KEXIUM syndication fallback failed:", error?.message || error);
    }
    // A profile link identifies the account, not the token's launch post.
    // Select only posts with token-specific evidence plus launch/pinned context.
    const best = selectOriginalLaunchPost(tweets, { mint, symbol, name, narrative });
    const engagementMissing = !best?.engagement ||
      Object.values(best.engagement).every(value => value === null || value === undefined || value === "");
    const mediaMissing = Boolean(best && !best.image && !best.video);
    const mediaFallback = best && (engagementMissing || mediaMissing) ? await fetchTweetMedia(best.id, handle) : {};
    const mergeMetric = key => best?.engagement?.[key] ?? mediaFallback.engagement?.[key] ?? null;
    const value = best ? {
      found: true,
      url: "https://x.com/" + handle + "/status/" + best.id,
      author: mediaFallback.author || "@" + handle,
      published: best.published || mediaFallback.published || "",
      engagement: {
        likes: mergeMetric("likes"),
        reposts: mergeMetric("reposts"),
        replies: mergeMetric("replies"),
        quotes: mergeMetric("quotes"),
        views: mergeMetric("views")
      },
      engagementUpdatedAt: new Date().toISOString(),
      image: best.image || mediaFallback.image || "",
      video: best.video || mediaFallback.video || "",
      text: best.text || mediaFallback.text || ""
    } : { found: false };
    cache.set(key, { value, expiresAt: Date.now() + 5 * 60 * 1000 });
    return res.status(200).json(value);
  } catch (error) {
    console.warn("KEXIUM narrative post lookup failed:", error?.message || error);
    return res.status(200).json({ found: false });
  }
}
