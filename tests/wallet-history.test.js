import test from "node:test";
import assert from "node:assert/strict";
import { fetchMultiProviderSignaturePage } from "../api/wallet-history.js";

function response(result, status = 200) {
  return new Response(JSON.stringify({ result }), {
    status, headers: { "content-type":"application/json" }
  });
}

test("multi-provider history does not let one empty RPC hide another provider's signatures", async () => {
  const result = await fetchMultiProviderSignaturePage({
    endpoints:["https://rpc-a.example","https://rpc-b.example"],
    address:"wallet",
    fetchImpl:async url => url.includes("rpc-a")
      ? response([])
      : response([
          { signature:"sig-new", slot:30, blockTime:300 },
          { signature:"sig-old", slot:20, blockTime:200 }
        ])
  });
  assert.equal(result.signatures.length, 2);
  assert.deepEqual(result.signatures.map(row => row.signature), ["sig-new","sig-old"]);
  assert.equal(result.successfulProviders.length, 2);
  assert.equal(result.emptyProviders.length, 1);
});

test("multi-provider history deduplicates signatures and sorts newest first", async () => {
  const result = await fetchMultiProviderSignaturePage({
    endpoints:["https://rpc-a.example","https://rpc-b.example"],
    address:"wallet",
    fetchImpl:async url => response(url.includes("rpc-a")
      ? [{signature:"shared",slot:10,blockTime:100},{signature:"older",slot:8,blockTime:80}]
      : [{signature:"shared",slot:10,blockTime:100},{signature:"newer",slot:12,blockTime:120}])
  });
  assert.deepEqual(result.signatures.map(row => row.signature), ["newer","shared","older"]);
});

test("provider failures are reported and are not mistaken for empty history", async () => {
  const result = await fetchMultiProviderSignaturePage({
    endpoints:["https://rpc-a.example","https://rpc-b.example"],
    address:"wallet",
    fetchImpl:async url => url.includes("rpc-a") ? response([]) : response({}, 429)
  });
  assert.equal(result.successfulProviders.length, 1);
  assert.equal(result.failedProviders.length, 1);
  assert.equal(result.emptyProviders.length, 1);
  assert.deepEqual(result.signatures, []);
});

test("provider cooldowns prevent repeated calls to a rate-limited RPC", async () => {
  const cooldowns = new Map();
  let calls = 0;
  const result = await fetchMultiProviderSignaturePage({
    endpoints:["https://rpc-a.example","https://rpc-b.example"],
    address:"wallet",
    cooldownUntil:cooldowns,
    fetchImpl:async url => {
      calls++;
      return url.includes("rpc-a") ? response([],429) : response([]);
    }
  });
  assert.equal(calls,2);
  assert.equal(result.successfulProviders.length,1);
  assert.equal(result.failedProviders.length,1);
  assert.ok(cooldowns.get("https://rpc-a.example") > Date.now());
  await fetchMultiProviderSignaturePage({
    endpoints:["https://rpc-a.example","https://rpc-b.example"],
    address:"wallet",
    cooldownUntil:cooldowns,
    fetchImpl:async () => { calls++; return response([]); }
  });
  assert.equal(calls,3, "the cooling provider must be skipped on the next scan");
});

test("history comparison reports signatures recovered beyond the Activity timeline feed", async () => {
  const { compareSignatureHistory } = await import("../api/wallet-history.js");
  const result = compareSignatureHistory(
    [{signature:"sig-a"},{signature:"sig-b"},{signature:"sig-b"}],
    [{signature:"sig-c"},{signature:"sig-b"},{signature:"sig-a"},{signature:"sig-d"}]
  );
  assert.equal(result.activityTimelineSignatures, 2);
  assert.equal(result.multiProviderSignatures, 4);
  assert.equal(result.additionalSignaturesRecovered, 2);
  assert.deepEqual(result.sampleAdditionalSignatures, ["sig-c","sig-d"]);
});
