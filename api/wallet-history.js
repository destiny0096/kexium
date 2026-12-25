const DEFAULT_HEADERS = { "content-type": "application/json" };

export async function fetchMultiProviderSignaturePage({
  endpoints = [], address, before = null, limit = 1000,
  fetchImpl = fetch, timeoutMs = 12000, cooldownUntil = new Map()
} = {}) {
  const uniqueEndpoints = [...new Set(endpoints.filter(Boolean))];
  const settled = await Promise.all(uniqueEndpoints.map(async endpoint => {
    const host = (() => { try { return new URL(endpoint).host; } catch { return endpoint; } })();
    const coolingUntil = cooldownUntil.get(endpoint) || 0;
    if (coolingUntil > Date.now()) return { host, error:"provider cooldown", cooldown:true };
    try {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: DEFAULT_HEADERS,
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "getSignaturesForAddress",
          params: [address, { limit, ...(before ? { before } : {}), commitment: "confirmed" }]
        }),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!response.ok) {
        const error = new Error("HTTP " + response.status);
        error.status = response.status;
        error.retryAfter = Number(response.headers?.get?.("retry-after") || 0);
        throw error;
      }
      const payload = await response.json();
      if (payload?.error) throw new Error(payload.error.message || "JSON-RPC error");
      if (!Array.isArray(payload?.result)) throw new Error("Invalid signature-history response");
      cooldownUntil.delete(endpoint);
      return { host, rows: payload.result };
    } catch (error) {
      const status = Number(error?.status || 0);
      const rateLimited = status === 429 || /429|rate.?limit|too many requests/i.test(String(error?.message || error));
      const cooldownMs = status === 401 || status === 403 ? 10 * 60 * 1000
        : rateLimited ? Math.max(90000, Number(error?.retryAfter || 0) * 1000) : 15000;
      cooldownUntil.set(endpoint, Date.now() + cooldownMs);
      return { host, error: String(error?.message || error).slice(0, 160) };
    }
  }));

  const successful = settled.filter(item => Array.isArray(item.rows));
  const failed = settled.filter(item => item.error);
  const merged = new Map();
  for (const provider of successful) {
    for (const row of provider.rows) {
      if (!row?.signature) continue;
      const previous = merged.get(row.signature);
      if (!previous || (!previous.blockTime && row.blockTime) ||
          (!previous.slot && row.slot)) merged.set(row.signature, row);
    }
  }
  const signatures = [...merged.values()].sort((a,b) =>
    Number(b.slot || 0) - Number(a.slot || 0) ||
    Number(b.blockTime || 0) - Number(a.blockTime || 0));
  return {
    signatures,
    successfulProviders: successful.map(item => item.host),
    failedProviders: failed.map(item => item.host),
    emptyProviders: successful.filter(item => item.rows.length === 0).map(item => item.host),
    providerResults: settled.map(item => item.error
      ? { provider:item.host, ok:false, error:item.error }
      : { provider:item.host, ok:true, signatures:item.rows.length })
  };
}


export function compareSignatureHistory(activityRows = [], multiProviderRows = []) {
  const activitySet = new Set(activityRows.map(row => row?.signature).filter(Boolean));
  const mergedSet = new Set(multiProviderRows.map(row => row?.signature).filter(Boolean));
  const additional = [...mergedSet].filter(signature => !activitySet.has(signature));
  return {
    activityTimelineSignatures: activitySet.size,
    multiProviderSignatures: mergedSet.size,
    additionalSignaturesRecovered: additional.length,
    sampleAdditionalSignatures: additional.slice(0, 5)
  };
}
