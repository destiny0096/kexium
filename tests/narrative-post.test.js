import test from "node:test";
import assert from "node:assert/strict";
import {
  isLaunchAnnouncementText,
  parseXIdentity,
  extractOfficialXIdentity,
  mergeOfficialXIdentity,
  selectOriginalLaunchPost,
  extractMintSearchStatusCandidates
} from "../api/narrative-post.js";

test("recognizes common launch announcement language", () => {
  assert.equal(isLaunchAnnouncementText("We're live — contract address below"), true);
  assert.equal(isLaunchAnnouncementText("Launching today on Solana"), true);
  assert.equal(isLaunchAnnouncementText("Introducing our new community"), true);
  assert.equal(isLaunchAnnouncementText("Our community is growing"), false);
});

test("parses an exact X status URL into an official handle and post ID", () => {
  assert.deepEqual(parseXIdentity("https://x.com/TokenOfficial/status/1234567890123"), {
    handle: "TokenOfficial",
    postId: "1234567890123"
  });
});


test("extracts official X identity from DexScreener Solana pair profile metadata", () => {
  const mint = "5kqi4kDq56H9UfHq14jXtmy189zpyxaYdXCQ4qHvDtHW";
  assert.deepEqual(
    extractOfficialXIdentity({
      pairs: [{
        chainId: "solana",
        baseToken: { address: mint },
        info: {
          socials: [{ platform: "twitter", handle: "cot__gg" }]
        }
      }]
    }),
    { handle: "cot__gg" }
  );
});

test("extracts X identity from token metadata social objects", () => {
  assert.deepEqual(
    extractOfficialXIdentity({ socials: [{ type: "twitter", url: "https://x.com/TokenOfficial" }] }),
    { handle: "TokenOfficial", postId: "" }
  );
  assert.deepEqual(
    extractOfficialXIdentity({ twitter_handle: "@TokenOfficial" }),
    { handle: "TokenOfficial" }
  );
});

test("canonical metadata exact post is not discarded when frontend already supplied a profile", () => {
  assert.deepEqual(
    mergeOfficialXIdentity("TokenOfficial", "", { handle: "TokenOfficial", postId: "1234567890123" }),
    { handle: "TokenOfficial", postId: "1234567890123" }
  );
});

test("canonical metadata handle wins over a conflicting stale frontend handle", () => {
  assert.deepEqual(
    mergeOfficialXIdentity("OldHandle", "1234567890123", { handle: "OfficialHandle", postId: "" }),
    { handle: "OfficialHandle", postId: "" }
  );
});

test("requested exact post is retained when metadata only has the same profile", () => {
  assert.deepEqual(
    mergeOfficialXIdentity("TokenOfficial", "1234567890123", { handle: "TokenOfficial", postId: "" }),
    { handle: "TokenOfficial", postId: "1234567890123" }
  );
});


test("prefers an exact X post URL even when a profile URL appears first in metadata", () => {
  assert.deepEqual(
    extractOfficialXIdentity({
      socials: [
        { type: "twitter", url: "https://x.com/TokenOfficial" },
        { type: "twitter", url: "https://x.com/TokenOfficial/status/2110049811584192954" }
      ]
    }),
    { handle: "TokenOfficial", postId: "2110049811584192954" }
  );
});

test("does not select a generic launch announcement for an unrelated token", () => {
  const selected = selectOriginalLaunchPost([
    { id: "1111111111111", text: "We're live! New project launching today", pinned: true }
  ], {
    mint: "MintAddressThatDoesNotAppear",
    symbol: "ABC",
    name: "Alpha Beta",
    narrative: "A completely different token description"
  });
  assert.equal(selected, null);
});

test("selects a token-specific launch post over a generic pinned announcement", () => {
  const selected = selectOriginalLaunchPost([
    { id: "1111111111111", text: "We're live! New project launching today", pinned: true, published: "2026-01-01" },
    { id: "2222222222222", text: "Introducing Alpha Beta ($ABC)! Contract address MintAddressThatDoesNotAppear is live now.", published: "2026-01-02" }
  ], {
    mint: "MintAddressThatDoesNotAppear",
    symbol: "ABC",
    name: "Alpha Beta",
    narrative: "A completely different token description"
  });
  assert.equal(selected?.id, "2222222222222");
});


test("finds exact X status URLs embedded in token metadata text", () => {
  assert.deepEqual(
    extractOfficialXIdentity({
      socials: [{ type: "twitter", url: "https://x.com/TokenOfficial" }],
      description: "Official launch post: https://x.com/TokenOfficial/status/2110049811584192954"
    }),
    { handle: "TokenOfficial", postId: "2110049811584192954" }
  );
});


test("uses a later exact-mint post to identify an earlier official coin launch announcement", () => {
  const mint = "5kqi4kDq56H9UfHq14jXtmy189zpyxaYdXCQ4qHvDtHW";
  const selected = selectOriginalLaunchPost([
    {
      id: "2125018210936230248",
      text: "Our coin is Crypto of Thrones on Solana. Official CA: " + mint + ". All official links: cot.gg/official-links.",
      published: "2026-11-23T12:00:00.000Z"
    },
    {
      id: "2124000000000000001",
      text: "⏳ $COIN arrives this Friday: today. The hour stays secret, to keep bots and snipers out. Link Discord to your game account and have your Solana wallet ready.",
      published: "2026-11-20T12:00:00.000Z"
    },
    {
      id: "2123000000000000001",
      text: "Our game community is growing. Join Discord for updates.",
      published: "2026-11-21T12:00:00.000Z"
    }
  ], {
    mint,
    symbol: "COT",
    name: "Crypto of Thrones",
    narrative: "Crypto of Thrones is a medieval strategy game on Solana."
  });
  assert.equal(selected?.id, "2124000000000000001");
  assert.equal(selected?.identityAnchor, "official-account-mint-post");
});

test("extracts only exact-mint status URLs from the official X account search results", () => {
  const mint = "5kqi4kDq56H9UfHq14jXtmy189zpyxaYdXCQ4qHvDtHW";
  const xml = `<rss><channel>
    <item><title>Official CA: ${mint}</title><link>https://x.com/cot__gg/status/2125018210936230247</link><description>Crypto of Thrones ${mint}</description></item>
    <item><title>Same mint from an impostor</title><link>https://x.com/fake_cot/status/2125018210936230248</link><description>${mint}</description></item>
    <item><title>Official account, wrong token</title><link>https://x.com/cot__gg/status/2125018210936230249</link><description>another mint</description></item>
    <item><title>Official profile only</title><link>https://x.com/cot__gg</link><description>${mint}</description></item>
  </channel></rss>`;
  assert.deepEqual(extractMintSearchStatusCandidates(xml, "cot__gg", mint), [
    { id: "2125018210936230247", url: "https://x.com/cot__gg/status/2125018210936230247" }
  ]);
});

test("rejects profile pagination cursors instead of treating them as post IDs", () => {
  const mint = "5kqi4kDq56H9UfHq14jXtmy189zpyxaYdXCQ4qHvDtHW";
  const cursor = "DAAHCgABHX-YYNg__-wLAAIAAAATMjEyNTAxODIxMDkzNjIzMDI0NwgAAwAAAAIAAA";
  const xml = `<rss><channel><item><title>Official CA: ${mint}</title><link>https://www.teapawt.org/cot__gg?cursor=${cursor}</link><description>Official CA: ${mint}</description></item></channel></rss>`;
  assert.deepEqual(extractMintSearchStatusCandidates(xml, "cot__gg", mint), []);
});

test("accepts an exact-mint permalink from an official-account mirror", () => {
  const mint = "5kqi4kDq56H9UfHq14jXtmy189zpyxaYdXCQ4qHvDtHW";
  const xml = `<rss><channel><item><title>Official CA: ${mint}</title><link>https://www.teapawt.org/cot__gg/status/2125018210936230247</link><description>Official CA: ${mint}</description></item></channel></rss>`;
  assert.deepEqual(extractMintSearchStatusCandidates(xml, "cot__gg", mint), [
    { id: "2125018210936230247", url: "https://x.com/cot__gg/status/2125018210936230247" }
  ]);
});
