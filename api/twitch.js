const CACHE = new Map();
let appToken = null;
let tokenExpiresAt = 0;
function send(res, status, body) { return res.status(status).set("Cache-Control", "no-store").json(body); }
async function getAppToken() {
  const id = process.env.TWITCH_CLIENT_ID, secret = process.env.TWITCH_CLIENT_SECRET;
  if (!id || !secret) { const e = new Error("Twitch API credentials are not configured."); e.status = 503; throw e; }
  if (appToken && Date.now() < tokenExpiresAt - 60000) return appToken;
  const response = await fetch("https://id.twitch.tv/oauth2/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: id, client_secret: secret, grant_type: "client_credentials" }),
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) throw new Error("Twitch authentication failed (" + response.status + ").");
  const data = await response.json(); appToken = data.access_token;
  tokenExpiresAt = Date.now() + Number(data.expires_in || 0) * 1000; return appToken;
}
async function helix(path) {
  const token = await getAppToken();
  const response = await fetch("https://api.twitch.tv/helix/" + path, {
    headers: { "Client-ID": process.env.TWITCH_CLIENT_ID, Authorization: "Bearer " + token },
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) throw new Error("Twitch API returned " + response.status + ".");
  return response.json();
}
export default async function twitchHandler(req, res) {
  if (req.method !== "GET") return send(res, 405, { ok: false, error: "Method not allowed." });
  const action = String(req.query?.action || "discover"), query = String(req.query?.q || "").trim().slice(0, 80);
  if (action === "search" && query.length < 2) return send(res, 400, { ok: false, error: "Enter at least 2 characters." });
  const key = action + ":" + query.toLowerCase(), cached = CACHE.get(key);
  if (cached && cached.expiresAt > Date.now()) return send(res, 200, cached.data);
  try {
    let data;
    if (action === "search") {
      const result = await helix("search/channels?query=" + encodeURIComponent(query) + "&first=25");
      data = { ok: true, mode: "search", streamers: (result.data || []).map(c => ({
        id:c.id, login:c.broadcaster_login, name:c.display_name, title:c.title||"", game:c.game_name||"",
        language:c.broadcaster_language||"", live:Boolean(c.is_live), thumbnail:c.thumbnail_url||"",
        url:"https://www.twitch.tv/"+encodeURIComponent(c.broadcaster_login)
      })) };
    } else if (action === "discover") {
      const result = await helix("streams?first=50");
      data = { ok:true, mode:"discover", streamers:(result.data||[]).map(s=>({
        id:s.user_id, login:s.user_login, name:s.user_name, title:s.title||"", game:s.game_name||"",
        language:s.language||"", live:true, viewers:Number(s.viewer_count||0), startedAt:s.started_at||"",
        thumbnail:String(s.thumbnail_url||"").replace("{width}","480").replace("{height}","270"),
        url:"https://www.twitch.tv/"+encodeURIComponent(s.user_login)
      })) };
    } else return send(res, 400, { ok:false, error:"Unknown Twitch action." });
    CACHE.set(key,{data,expiresAt:Date.now()+(action==="discover"?30000:60000)});
    return send(res,200,data);
  } catch(error) {
    const status=error.status||502;
    return send(res,status,{ok:false,needsSetup:status===503,error:error.message||"Twitch is temporarily unavailable."});
  }
}
