export function isVerifiedCpmmPair(pool, mint, quoteMint, expectedProgramId) {
  if (!pool || !mint || !quoteMint || !expectedProgramId) return false;
  if (String(pool.programId || "") !== String(expectedProgramId)) return false;
  const pair = [String(pool.mintA?.address || ""), String(pool.mintB?.address || "")];
  return pair.includes(String(mint)) && pair.includes(String(quoteMint));
}

export function resolveGraduationStage(launchLabStatus, cpmmPool) {
  const status = Number(launchLabStatus);
  if (status === 0) {
    return { stage: "funding", graduated: false, graduationPending: false };
  }
  if (cpmmPool?.verified === true && typeof cpmmPool.poolId === "string" && cpmmPool.poolId.length > 0) {
    return { stage: "graduated", graduated: true, graduationPending: false };
  }
  return { stage: "graduation_pending", graduated: false, graduationPending: true };
}
