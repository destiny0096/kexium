import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { neon } from "@neondatabase/serverless";
import { io as createSocket } from "socket.io-client";

const FEED_HOST = process.env.J7_FEED_HOST || "https://nyc.j7tracker.io";
const MAX_POSTS = 5000;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const posts = new Map();
let socket = null;
let sql = null;
let currentJwt = "";
let refreshInFlight = null;
let refreshTimer = null;
let started = false;
const state = {
  configured: false,
  connected: false,
  authenticated: false,
  lastEventAt: null,
  lastError: "",
  postCount: 0
};

function encryptionKey() {
  const value = String(process.env.J7_REFRESH_ENCRYPTION_KEY || "").trim();
  if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error("J7_REFRESH_ENCRYPTION_KEY must be 64 hexadecimal characters");
  return Buffer.from(value, "hex");
}

function encryptSecret(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map(part => part.toString("base64url")).join(".");
}

function decryptSecret(value) {
  const [ivText, tagText, encryptedText] = String(value || "").split(".");
  if (!ivText || !tagText || !encryptedText) throw new Error("Stored J7Tracker credential is malformed");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(), Buffer.from(ivText, "base64url"));
  decipher.setAuthTag(Buffer.from(tagText, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(encryptedText, "base64url")),
    decipher.final()
  ]).toString("utf8");
}

async function getDatabase() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for secure J7Tracker session storage");
  if (!sql) sql = neon(process.env.DATABASE_URL);
  await sql`CREATE TABLE IF NOT EXISTS kexium_integrations (
    integration TEXT PRIMARY KEY,
    encrypted_secret TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  return sql;
}

async function readRefreshToken() {
  const db = await getDatabase();
  const rows = await db`SELECT encrypted_secret FROM kexium_integrations WHERE integration = 'j7tracker' LIMIT 1`;
  if (rows.length && rows[0].encrypted_secret) return decryptSecret(rows[0].encrypted_secret);
  const initial = String(process.env.J7_REFRESH_TOKEN || "").trim();
  if (!initial) return "";
  await saveRefreshToken(initial);
  return initial;
}

async function saveRefreshToken(token) {
  const db = await getDatabase();
  const encrypted = encryptSecret(token);
  await db`INSERT INTO kexium_integrations (integration, encrypted_secret, updated_at)
    VALUES ('j7tracker', ${encrypted}, NOW())
    ON CONFLICT (integration) DO UPDATE
    SET encrypted_secret = EXCLUDED.encrypted_secret, updated_at = NOW()`;
}

function getRefreshCookie(headers) {
  const values = typeof headers.getSetCookie === "function"
    ? headers.getSetCookie()
    : [headers.get("set-cookie") || ""];
  for (const cookie of values) {
    const marker = "__Host-j7_rt=";
    const start = String(cookie).indexOf(marker);
    if (start >= 0) return String(cookie).slice(start + marker.length).split(";")[0].split(",")[0].trim();
  }
  return "";
}

async function refreshSession() {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    const refreshToken = await readRefreshToken();
    if (!refreshToken) {
      state.configured = false;
      state.lastError = "Missing J7_REFRESH_TOKEN. Add the dedicated J7Tracker refresh cookie in Render.";
      return null;
    }
    const response = await fetch("https://core.j7tracker.io/api/auth/refresh", {
      method: "POST",
      headers: {
        Origin: "https://j7tracker.io",
        "X-J7-Auth": "1",
        Cookie: "__Host-j7_rt=" + refreshToken,
        Accept: "application/json"
      },
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error("J7Tracker refresh returned HTTP " + response.status + (body ? ": " + body.slice(0, 180) : ""));
    }
    const payload = await response.json();
    const nextRefreshToken = getRefreshCookie(response.headers);
    if (!payload?.success || !payload?.token || !nextRefreshToken) {
      throw new Error("J7Tracker refresh response did not include a JWT and rotated refresh cookie");
    }
    // Persist the rotated cookie before using the new JWT. Reusing an older
    // refresh cookie terminates the J7Tracker session.
    await saveRefreshToken(nextRefreshToken);
    currentJwt = String(payload.token);
    state.configured = true;
    state.lastError = "";
    if (socket) {
      socket.auth = { token: currentJwt };
      if (socket.connected) socket.disconnect();
      socket.connect();
    }
    return currentJwt;
  })().catch(error => {
    state.lastError = error?.message || String(error);
    console.warn("KEXIUM J7Tracker session refresh failed:", state.lastError);
    return null;
  }).finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

function firstString(...values) {
  return values.find(value => typeof value === "string" && value.trim())?.trim() || "";
}

function nestedObjects(value, depth = 0, seen = new Set()) {
  if (!value || typeof value !== "object" || depth > 5 || seen.has(value)) return [];
  seen.add(value);
  const result = [value];
  for (const child of Object.values(value)) {
    if (child && typeof child === "object") {
      for (const nested of (Array.isArray(child) ? child : [child])) {
        result.push(...nestedObjects(nested, depth + 1, seen));
      }
    }
  }
  return result;
}

function normalizePost(raw, eventPlatform = "x") {
  const candidates = nestedObjects(raw);
  const item = candidates.find(value => {
    const id = value.id ?? value.postId ?? value.post_id ?? value.tweetId ?? value.tweet_id ?? value.statusId ?? value.status_id;
    const text = value.text ?? value.full_text ?? value.content ?? value.message ?? value.raw_text?.text;
    return id != null && typeof text === "string" && text.trim();
  });
  if (!item) return null;
  const author = item.author || item.user || item.account || raw?.author || raw?.user || {};
  const id = String(item.id ?? item.postId ?? item.post_id ?? item.tweetId ?? item.tweet_id ?? item.statusId ?? item.status_id);
  const handle = firstString(author.handle, author.username, author.screen_name, author.screenName, item.handle, item.username, item.screen_name)
    .replace(/^@/, "");
  if (!/^[0-9]{6,25}$/.test(id) || !/^[A-Za-z0-9_]{1,15}$/.test(handle)) return null;
  const text = firstString(item.text, item.full_text, item.content, item.message, item.raw_text?.text);
  const media = item.media || item.extended_entities || item.entities || {};
  const mediaItems = [
    ...(Array.isArray(media.photos) ? media.photos : []),
    ...(Array.isArray(media.media) ? media.media : []),
    ...(Array.isArray(media.all) ? media.all : []),
    ...(Array.isArray(media.videos) ? media.videos : [])
  ];
  const image = firstString(
    item.image, item.image_url, item.media_url_https,
    ...mediaItems.map(value => value?.url || value?.media_url_https || value?.preview_url || value?.thumbnail_url)
  );
  const video = firstString(item.video_url, item.video, ...mediaItems.map(value =>
    value?.video_url || value?.url || value?.formats?.find(format => format?.container === "mp4")?.url
  ));
  const metric = (...values) => {
    const value = values.find(candidate => candidate !== undefined && candidate !== null && candidate !== "");
    return value === undefined ? null : (Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : null);
  };
  const platform = firstString(raw?.platform, item.platform, eventPlatform).toLowerCase();
  return {
    id, handle, text,
    platform,
    published: firstString(item.created_at, item.createdAt, item.timestamp, item.published_at, item.publishedAt),
    image: image.startsWith("https://") ? image : "",
    video: video.startsWith("https://") ? video : "",
    pinned: Boolean(item.pinned || item.is_pinned || item.isPinned),
    engagement: {
      likes: metric(item.likes, item.favorite_count, item.like_count),
      reposts: metric(item.reposts, item.retweets, item.retweet_count),
      replies: metric(item.replies, item.reply_count),
      quotes: metric(item.quotes, item.quote_count),
      views: metric(item.views, item.view_count, item.views_count)
    }
  };
}

function upsertPost(raw, eventPlatform = "x") {
  const normalized = normalizePost(raw, eventPlatform);
  if (!normalized) return;
  const existing = posts.get(normalized.id) || {};
  posts.delete(normalized.id);
  posts.set(normalized.id, { ...existing, ...normalized, engagement: { ...existing.engagement, ...normalized.engagement } });
  const cutoff = Date.now() - MAX_AGE_MS;
  for (const [id, post] of posts) {
    const timestamp = Date.parse(post.published || "");
    if ((Number.isFinite(timestamp) && timestamp < cutoff) || posts.size > MAX_POSTS) posts.delete(id);
    if (posts.size <= MAX_POSTS && (!Number.isFinite(timestamp) || timestamp >= cutoff)) break;
  }
  state.postCount = posts.size;
  state.lastEventAt = new Date().toISOString();
}

function connectFeed(jwt) {
  if (!jwt) return;
  if (!socket) {
    socket = createSocket(FEED_HOST, {
      transports: ["websocket"],
      auth: { token: jwt },
      reconnection: true,
      reconnectionDelay: 2000,
      reconnectionDelayMax: 30000,
      timeout: 15000,
      autoConnect: false
    });
    socket.on("connect", () => {
      state.connected = true;
      state.lastError = "";
      socket.emit("user_connected", currentJwt);
    });
    socket.on("disconnect", reason => {
      state.connected = false;
      if (reason) console.info("KEXIUM J7Tracker feed disconnected:", reason);
    });
    socket.on("connect_error", error => {
      state.connected = false;
      state.lastError = error?.message || "J7Tracker feed connection failed";
      console.warn("KEXIUM J7Tracker feed connection error:", state.lastError);
      if (/invalid token/i.test(state.lastError)) void refreshSession();
    });
    socket.on("auth_error", error => {
      state.authenticated = false;
      state.lastError = error?.error || "J7Tracker feed authentication failed";
      console.warn("KEXIUM J7Tracker feed auth error:", state.lastError);
      void refreshSession();
    });
    socket.on("initialTweets", items => {
      if (Array.isArray(items)) items.forEach(item => upsertPost(item, "x"));
      state.authenticated = true;
      console.info("KEXIUM J7Tracker initial feed loaded", { posts: posts.size });
    });
    socket.on("tweet", item => upsertPost(item, "x"));
    socket.on("tweet_update", item => upsertPost(item, "x"));
    socket.on("external_message", item => {
      const platform = String(item?.platform || "").toLowerCase();
      if (platform === "x" || platform === "twitter") upsertPost(item, platform);
    });
  }
  socket.auth = { token: jwt };
  if (!socket.connected) socket.connect();
}

async function refreshAndConnect() {
  const jwt = await refreshSession();
  if (jwt && !socket) connectFeed(jwt);
  return Boolean(jwt);
}

function scheduleRefresh(delayMs = 6 * 60 * 60 * 1000) {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    const ok = await refreshAndConnect();
    scheduleRefresh(ok ? 6 * 60 * 60 * 1000 : 15 * 60 * 1000);
  }, delayMs);
  refreshTimer.unref?.();
}

export function startJ7Feed() {
  if (started) return;
  started = true;
  if (!process.env.J7_REFRESH_TOKEN && !process.env.J7_REFRESH_ENCRYPTION_KEY) {
    state.lastError = "J7Tracker credentials are not configured";
    console.info("KEXIUM J7Tracker feed waiting for credentials");
    return;
  }
  void refreshAndConnect().then(ok => scheduleRefresh(ok ? 6 * 60 * 60 * 1000 : 15 * 60 * 1000));
}

export function getJ7FeedPosts(handle = "") {
  const normalized = String(handle || "").replace(/^@/, "").toLowerCase();
  return [...posts.values()]
    .filter(post => !normalized || post.handle.toLowerCase() === normalized)
    .sort((a, b) => (Date.parse(b.published || "") || 0) - (Date.parse(a.published || "") || 0));
}

export function getJ7FeedStatus() {
  return {
    configured: state.configured,
    connected: state.connected,
    authenticated: state.authenticated,
    postCount: state.postCount,
    lastEventAt: state.lastEventAt,
    lastError: state.lastError || null
  };
}
