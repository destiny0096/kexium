const CACHE = new Map();
let appToken = null;
let tokenExpiresAt = 0;

// KEXIUM Live is intentionally a crypto/memecoin trader feed, not a general Kick directory.
const CRYPTO_TERMS = /\\b(crypto|cryptocurrency|memecoin|meme coin|meme coins|altcoin|bitcoin|ethereum|solana|defi|web3|on.?chain|pump\\s*\\.?fun|pumpfun|raydium|bonk|degen|token launch|token trading|crypto trading|meme trading)\\b/i;

function isCryptoTrader(stream) {
  const category = stream.game || stream.category?.name || stream.category?.slug || "";
  const title = stream.title || stream.stream_title || "";
  return CRYPTO_TERMS.test(category + " " + title);
}

function send(res, status, body) {
  return res.status(status).set("Cache-Control", "no-store").json(body);
}

async function getAppToken() {
  const clientId = process.env.KICK_CLIENT_ID;
  const clientSecret = process.env.KICK_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    const error = new Error("Kick API credentials are not configured.");
    error.status = 503;
    throw error;
  }
  if (appToken && Date.now() < tokenExpiresAt - 60000) return appToken;
  const response = await fetch("https://id.kick.com/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: "client_credentials" }),
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) {
    const error = new Error("Kick authentication failed (" + response.status + ").");
    error.status = response.status === 401 || response.status === 400 ? 502 : response.status;
    throw error;
  }
  const data = await response.json();
  appToken = data.access_token;
  tokenExpiresAt = Date.now() + Number(data.expires_in || 3600) * 1000;
  return appToken;
}

async function kickApi(path) {
  const token = await getAppToken();
  const response = await fetch("https://api.kick.com" + path, {
    headers: { authorization: "Bearer " + token, accept: "application/json" },
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error("Kick API returned " + response.status + ".");
  return response.json();
}

function normalize(stream) {
  const user = stream.broadcaster_user || stream.user || {};
  const channel = stream.channel || {};
  const category = stream.category || {};
  const login = user.username || user.slug || channel.slug || "";
  return {
    id: String(stream.id || user.id || login),
    login,
    name: user.username || channel.slug || login,
    title: stream.title || stream.stream_title || "",
    game: category.name || category.slug || "",
    language: stream.language_code || "",
    live: true,
    viewers: Number(stream.viewer_count || 0),
    startedAt: stream.started_at || "",
    thumbnail: stream.thumbnail || user.profile_picture || "",
    url: "https://kick.com/" + encodeURIComponent(login)
  };
}

export default async function kickHandler(req, res) {
  if (req.method !== "GET") return send(res, 405, { ok: false, error: "Method not allowed." });
  const action = String(req.query?.action || "discover");
  const query = String(req.query?.q || "").trim().slice(0, 80);
  if (action === "search" && query.length < 2) return send(res, 400, { ok: false, error: "Enter at least 2 characters." });
  const key = action + ":" + query.toLowerCase();
  const cached = CACHE.get(key);
  if (cached && cached.expiresAt > Date.now()) return send(res, 200, cached.data);
  try {
    let streams = [];
    if (action === "discover") {
      const result = await kickApi("/public/v2/livestreams?limit=100");
      streams = (result.data || []).filter(isCryptoTrader).map(normalize).filter(s => s.login);
    } else if (action === "search") {
      const result = await kickApi("/public/v1/channels?slug=" + encodeURIComponent(query.toLowerCase()));
      streams = (result.data || []).flatMap(channel => {
        const live = channel.stream || channel.livestream || null;
        if (!live) return [];
        const normalized = normalize({ ...live, broadcaster_user: channel.user || channel.broadcaster_user || {}, channel });
        return isCryptoTrader({ ...live, category: live.category || channel.category, title: live.title || channel.stream_title || channel.title }) ? [normalized] : [];
      });
    } else {
      return send(res, 400, { ok: false, error: "Unknown Kick action." });
    }
    const data = { ok: true, mode: action, streamers: streams };
    CACHE.set(key, { data, expiresAt: Date.now() + (action === "discover" ? 30000 : 60000) });
    return send(res, 200, data);
  } catch (error) {
    return send(res, error.status || 502, {
      ok: false, needsSetup: error.status === 503,
      error: error.message || "Kick is temporarily unavailable."
    });
  }
}
