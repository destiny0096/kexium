import test from "node:test";
import assert from "node:assert/strict";
import walletIntelligence from "./wallet-intelligence.js";

function response(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" }
  });
}
function mockResponse() {
  const headers = {};
  let statusCode = 200;
  let payload;
  return {
    headers,
    setHeader(name, value) { headers[name.toLowerCase()] = value; return this; },
    status(code) { statusCode = code; return this; },
    json(value) { payload = value; return this; },
    get statusCode() { return statusCode; },
    get payload() { return payload; }
  };
}

test("wallet tracker bounds transaction parsing and returns partial wallet data", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let activeDetails = 0;
  let maxDetails = 0;
  let detailCalls = 0;
  const address = "11111111111111111111111111111111";

  globalThis.fetch = async (url, options = {}) => {
    if (String(url).includes("dexscreener.com")) return response([]);
    const method = JSON.parse(options.body).method;
    if (method === "getBalance") return response({ result: { value: 2_000_000_000 } });
    if (method === "getSignaturesForAddress") {
      return response({ result: Array.from({ length: 15 }, (_, i) => ({
        signature: "signature-" + i, slot: 100 + i, blockTime: 1_700_000_000 + i
      })) });
    }
    if (method === "getTokenAccountsByOwner") return response({ result: { value: [] } });
    if (method === "getTransaction") {
      detailCalls++;
      activeDetails++;
      maxDetails = Math.max(maxDetails, activeDetails);
      await new Promise(resolve => setTimeout(resolve, 5));
      activeDetails--;
      return response({ result: {
        meta: { preBalances: [1_000_000_000], postBalances: [1_100_000_000], fee: 5000, err: null },
        transaction: { message: { accountKeys: [address] } }
      } });
    }
    throw new Error("Unexpected RPC method: " + method);
  };

  const res = mockResponse();
  await walletIntelligence({ method: "GET", query: { address } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.sol, 2);
  assert.equal(res.payload.signatures.length, 15);
  assert.equal(res.payload.transactions.length, 10);
  assert.equal(res.payload.history.requested, 10);
  assert.equal(detailCalls, 10);
  assert.ok(maxDetails <= 3, "transaction RPC concurrency must not exceed three");
});

test("wallet tracker returns a JSON provider error when every core RPC source fails", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => { throw new Error("simulated RPC outage"); };
  const address = "Vote111111111111111111111111111111111111111";
  const res = mockResponse();
  await walletIntelligence({ method: "GET", query: { address } }, res);
  assert.equal(res.statusCode, 502);
  assert.match(res.payload.error, /providers are temporarily unavailable/i);
  assert.ok(res.payload.sourceStatus);
});

test("portfolio snapshot history rejects unsupported periods", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("history route must not call RPC providers"); };
  const res = mockResponse();
  await walletIntelligence({
    method:"GET",
    query:{ address:"11111111111111111111111111111111", history:"1", period:"2D" }
  }, res);
  assert.equal(res.statusCode,400);
  assert.equal(res.payload.ok,false);
  assert.equal(calls,0);
});

test("wallet tracker rejects invalid addresses without calling providers", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("should not be called"); };
  const res = mockResponse();
  await walletIntelligence({ method: "GET", query: { address: "not-a-wallet" } }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(calls, 0);
});


test("24H P&L does not present a zero-trade provider response as zero profit", async t => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.MEMECOIN_API_KEY;
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.MEMECOIN_API_KEY;
    else process.env.MEMECOIN_API_KEY = originalKey;
  });
  process.env.MEMECOIN_API_KEY = "test-key";
  globalThis.fetch = async () => response({
    data: {
      realized_usd: 0, unrealized_usd: 0, total_usd: 0,
      coverage: { transactions_read: 27, transactions_in_window: 0, trades: 0, complete: true },
      method: "Average cost"
    }
  });
  const res = mockResponse();
  await walletIntelligence({
    method: "GET",
    query: { address: "F2SuErm4MviWJ2HzKXk2nuzBC6xe883CFWUDCPz6cyWm", pnl: "1", period: "24H" }
  }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.pnlStatus, "no_trades");
  assert.equal(res.payload.summary, null);
  assert.deepEqual(res.payload.points, []);
  assert.equal(res.payload.coverage.transactionsRead, 27);
});

test("wallet valuation falls back to GeckoTerminal for thin-liquidity Solana pools", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const address = "11111111111111111111111111111111";
  const mint = "So11111111111111111111111111111111111111112";
  globalThis.fetch = async (url, options = {}) => {
    const target = String(url);
    if (target.includes("jup.ag/price/v3")) return response({});
    if (target.includes("jup.ag/tokens/v2/search")) return response([]);
    if (target.includes("dexscreener.com")) return response([]);
    if (target.includes("/networks/solana/tokens/") && target.endsWith("/pools?page=1")) {
      if (target.includes(encodeURIComponent(mint))) return response({ data: [{
        attributes: { base_token_price_usd: "0.0002", quote_token_price_usd: "1", reserve_in_usd: "85", address: "thin-pool" },
        relationships: { base_token: { data: { id: "solana_" + mint } } }
      }] });
      return response({ data: [] });
    }
    const body = JSON.parse(options.body);
    const method = body.method;
    if (method === "getBalance") return response({ result: { value: 1_000_000_000 } });
    if (method === "getSignaturesForAddress") return response({ result: [] });
    if (method === "getTokenAccountsByOwner") {
      const programId = body.params[1].programId;
      return response({ result: { value: programId.startsWith("Tokenkeg") ? [{
        account: { data: { parsed: { info: {
          mint, tokenAmount: { uiAmountString: "100000" }
        } } } }
      }] : [] } });
    }
    throw new Error("Unexpected request: " + target);
  };
  const res = mockResponse();
  await walletIntelligence({ method: "GET", query: { address } }, res);
  assert.equal(res.statusCode, 200);
  const position = res.payload.positions.find(row => row.mint === mint);
  assert.ok(position, "token position should be returned");
  assert.equal(position.priceSource, "GeckoTerminal");
  assert.equal(position.priceUsd, 0.0002);
  assert.equal(position.liquidityUsd, 85);
  assert.equal(position.valuationConfidence, "low");
  assert.ok(position.estimatedExitValueUsd <= 21.25);
});
