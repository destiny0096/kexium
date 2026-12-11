import test from "node:test";
import assert from "node:assert/strict";
import {
  isLaunchAnnouncementText,
  parseXIdentity,
  extractOfficialXIdentity,
  mergeOfficialXIdentity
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
