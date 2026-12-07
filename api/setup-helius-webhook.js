const PUMP_PROGRAM_ID = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
const METEORA_DBC_PROGRAM_ID = "dbcij3LWUppWqq96dh6gJWwBifmcGfLS5B5D4DuSMaqN";
const RAYDIUM_LAUNCHLAB_PROGRAM_ID = "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj";
const LAUNCHPAD_PROGRAMS = [PUMP_PROGRAM_ID, METEORA_DBC_PROGRAM_ID, RAYDIUM_LAUNCHLAB_PROGRAM_ID];

export default async function handler(req, res) {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }
  const expected = process.env.HELIUS_WEBHOOK_SETUP_TOKEN || "";
  if (!expected || String(req.query?.token || "") !== expected) {
    return res.status(401).json({ success: false, error: "Unauthorized" });
  }
  const rpcUrl = process.env.HELIUS_RPC_URL || "";
  const apiKey = (() => { try { return new URL(rpcUrl).searchParams.get("api-key"); } catch { return null; } })();
  const authHeader = process.env.HELIUS_WEBHOOK_SECRET;
  if (!apiKey || !authHeader) return res.status(500).json({ success: false, error: "Helius configuration is incomplete" });
  const origin = "https://" + req.headers.host;
  const webhookURL = origin + "/api/new-launches";
  const endpoint = "https://api-mainnet.helius-rpc.com/v0/webhooks";
  const heliusHeaders = { accept: "application/json", authorization: "Bearer " + apiKey };
  try {
    const existingResponse = await fetch(endpoint, { headers: heliusHeaders });
    if (existingResponse.ok) {
      const existing = await existingResponse.json();
      const found = (Array.isArray(existing) ? existing : existing?.webhooks || []).find(item => {
        if (item.webhookURL === webhookURL) return true;
        try {
          const prior = new URL(item.webhookURL);
          return (prior.pathname === "/api/new-launches" || prior.pathname === "/api/new-launches/") &&
            (prior.hostname === "kexium-nine.vercel.app" || prior.hostname === "kexium.onrender.com");
        } catch { return false; }
      });
      if (found) {
        const webhookID = found.webhookID || found.id;
        const updateResponse = await fetch(endpoint + "/" + encodeURIComponent(webhookID), {
          method: "PUT",
          headers: { ...heliusHeaders, "content-type": "application/json" },
          body: JSON.stringify({
            webhookURL,
            accountAddresses: LAUNCHPAD_PROGRAMS,
            transactionTypes: ["ANY"],
            webhookType: "raw",
            authHeader
          })
        });
        const updated = await updateResponse.json().catch(() => ({}));
        if (!updateResponse.ok) return res.status(updateResponse.status).json({ success: false, error: "Could not update existing Helius webhook", helius: updated });
        return res.status(200).json({ success: true, alreadyConfigured: true, updated: true, webhookURL, webhookID, programs: LAUNCHPAD_PROGRAMS });
      }
    }
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { ...heliusHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        webhookURL,
        accountAddresses: LAUNCHPAD_PROGRAMS,
        transactionTypes: ["ANY"],
        webhookType: "raw",
        authHeader
      })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) return res.status(response.status).json({ success: false, helius: result });
    return res.status(200).json({ success: true, webhookURL, webhook: result, programs: LAUNCHPAD_PROGRAMS });
  } catch (error) {
    console.error("KEXIUM Helius webhook setup failed:", error);
    return res.status(502).json({ success: false, error: "Could not contact Helius" });
  }
}
