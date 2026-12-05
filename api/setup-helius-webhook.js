const PUMP_PROGRAM_ID = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";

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
  const endpoint = "https://api.helius.xyz/v0/webhooks?api-key=" + encodeURIComponent(apiKey);
  try {
    const existingResponse = await fetch(endpoint, { headers: { accept: "application/json" } });
    if (existingResponse.ok) {
      const existing = await existingResponse.json();
      const found = (Array.isArray(existing) ? existing : existing?.webhooks || []).find(item => item.webhookURL === webhookURL);
      if (found) return res.status(200).json({ success: true, alreadyConfigured: true, webhookURL, webhookID: found.webhookID || found.id || null });
    }
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        webhookURL,
        accountAddresses: [PUMP_PROGRAM_ID],
        transactionTypes: ["ANY"],
        webhookType: "raw",
        authHeader
      })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) return res.status(response.status).json({ success: false, helius: result });
    return res.status(200).json({ success: true, webhookURL, webhook: result });
  } catch (error) {
    console.error("KEXIUM Helius webhook setup failed:", error);
    return res.status(502).json({ success: false, error: "Could not contact Helius" });
  }
}
