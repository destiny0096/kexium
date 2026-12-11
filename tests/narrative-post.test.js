import test from "node:test";
import assert from "node:assert/strict";
import {
  isLaunchAnnouncementText,
  parseXIdentity,
  extractOfficialXIdentity,
  mergeOfficialXIdentity,
  selectOriginalLaunchPost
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
