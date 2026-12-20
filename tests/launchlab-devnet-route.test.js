import test from "node:test";
import assert from "node:assert/strict";
import { isVerifiedCpmmPair, resolveGraduationStage } from "../api/launchlab-devnet-route.js";

const mint = "TokenMint";
const wsol = "WrappedSol";
const program = "RaydiumCpmmProgram";
const pool = {
  programId: program,
  mintA: { address: mint },
  mintB: { address: wsol }
};

test("keeps a token on LaunchLab while its pool is funding", () => {
  assert.deepEqual(resolveGraduationStage(0, null), {
    stage: "funding", graduated: false, graduationPending: false
  });
});

test("only reports graduation after a verified CPMM pool is supplied", () => {
  assert.deepEqual(resolveGraduationStage(2, {
    poolId: "VerifiedPool", verified: true
  }), {
    stage: "graduated", graduated: true, graduationPending: false
  });
});

test("holds trading in graduation-pending state when CPMM verification is absent", () => {
  assert.deepEqual(resolveGraduationStage(2, null), {
    stage: "graduation_pending", graduated: false, graduationPending: true
  });
  assert.deepEqual(resolveGraduationStage(2, {
    poolId: "UnverifiedPool", verified: false
  }), {
    stage: "graduation_pending", graduated: false, graduationPending: true
  });
});

test("accepts a verified CPMM pool containing the selected token and WSOL", () => {
  assert.equal(isVerifiedCpmmPair(pool, mint, wsol, program), true);
});

test("rejects CPMM pools with a wrong mint, quote asset, or program", () => {
  assert.equal(isVerifiedCpmmPair(pool, "DifferentMint", wsol, program), false);
  assert.equal(isVerifiedCpmmPair(pool, mint, "DifferentQuote", program), false);
  assert.equal(isVerifiedCpmmPair(pool, mint, wsol, "DifferentProgram"), false);
  assert.equal(isVerifiedCpmmPair(null, mint, wsol, program), false);
});
