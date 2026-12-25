const DEFAULT_HEADERS = { "content-type": "application/json" };

export async function fetchMultiProviderSignaturePage({
  endpoints = [], address, before = null, limit = 1000,
  fetchImpl = fetch, timeoutMs = 12000
} = {}) {
  const uniqueEndpoints = [...new Set(endpoints.filter(Boolean))];
  const settled = await Promise.all(uniqueEndpoints.map(async endpoint => {
    const host = (() => { try { return new URL(endpoint).host; } catch { return endpoint; } })();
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
      if (!response.ok) throw new Error("HTTP " + response.status);
      const payload = await response.json();
      if (payload?.error) throw new Error(payload.error.message || "JSON-RPC error");
      if (!Array.isArray(payload?.result)) throw new Error("Invalid signature-history response");
      return { host, rows: payload.result };
    } catch (error) {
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
