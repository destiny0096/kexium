import test from "node:test";
import assert from "node:assert/strict";
import { decodeWalletSwap, calculateFifoLedger, SOL_MINT } from "../api/wallet-pnl-ledger.js";

const OWNER = "Wallet111111111111111111111111111111111";
const TOKEN = "TokenMint111111111111111111111111111111";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const JUPITER = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";

function tx({ preTokenBalances = [], postTokenBalances = [], programId = JUPITER, system = false } = {}) {
  const instructions = [{ programId }];
  if (system) instructions.push({ program: "system", parsed: { type: "transfer", info: { source: OWNER, destination: "UnrelatedDestination111111111111111111111" } } });
  return {
    transaction: { message: { instructions } },
    meta: { err: null, preTokenBalances, postTokenBalances, innerInstructions: [] }
  };
}
function balance(mint, amount, owner = OWNER) {
  return { mint, owner, uiTokenAmount: { uiAmountString: String(amount), decimals: 6 } };
}

test("decodes a Jupiter USDC-to-token swap from owner balance deltas", () => {
  const decoded = decodeWalletSwap({
    tx: tx({ preTokenBalances: [balance(USDC, 100)], postTokenBalances: [balance(USDC, 90), balance(TOKEN, 10)] }),
    owner: OWNER, blockTime: 1000, feeSol: 0.000005
  });
  assert.equal(decoded?.venue, "Jupiter");
  assert.equal(decoded?.side, "buy");
  assert.equal(decoded?.mint, TOKEN);
  assert.equal(decoded?.quoteMint, USDC);
  assert.equal(decoded?.quoteAmount, 10);
});

test("does not mistake an ordinary token transfer for a swap", () => {
  const decoded = decodeWalletSwap({
    tx: tx({ postTokenBalances: [balance(TOKEN, 10)] , programId:"11111111111111111111111111111111"}),
    owner: OWNER, blockTime: 1000
  });
  assert.equal(decoded, null);
});

test("does not treat an ambiguous swap with multiple non-quote assets as a trade", () => {
  const decoded = decodeWalletSwap({
    tx: tx({ postTokenBalances: [balance(TOKEN, 10), balance("OtherMint111111111111111111111111111111", 2)],
      preTokenBalances: [balance(USDC, 100)], postTokenBalances: [balance(USDC, 90), balance(TOKEN, 10), balance("OtherMint111111111111111111111111111111", 2)] }),
    owner: OWNER, blockTime: 1000
  });
  assert.equal(decoded, null);
});


test("accepts native SOL when the wallet transfer is routed to a DEX instruction account", () => {
  const destination = "PoolVault1111111111111111111111111111111";
  const fixture = {
    transaction: { message: { instructions: [
      { programId:JUPITER, accounts:[OWNER,destination] },
      { program:"system", parsed:{ type:"transfer", info:{ source:OWNER, destination, lamports:1000000000 } } }
    ]}},
    meta:{ err:null, preTokenBalances:[], postTokenBalances:[balance(TOKEN,10)], innerInstructions:[] }
  };
  const decoded = decodeWalletSwap({ tx:fixture, owner:OWNER, blockTime:1000, solDelta:-1.000005, feeSol:0.000005 });
  assert.equal(decoded?.quoteMint,SOL_MINT);
  assert.equal(decoded?.quoteAmount,1);
});

test("does not use native SOL movement when the transaction also has an unrelated system transfer", () => {
  const decoded = decodeWalletSwap({
    tx: tx({ postTokenBalances: [balance(TOKEN, 10)], system:true }),
    owner: OWNER, blockTime: 1000, solDelta:-1, feeSol:0.00001
  });
  assert.equal(decoded, null);
});


test("decodes an Axiom-routed Pump.fun buy while excluding a separate tip and account rent", () => {
  const pumpFun = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
  const curve = "PumpCurveVault111111111111111111111111111";
  const tip = "AxiomTip11111111111111111111111111111111";
  const swapSol = 0.460908295;
  const tipSol = 0.004655639;
  const rentSol = 0.002729124;
  const fixture = {
    transaction: { message: { instructions: [
      { programId: "FLASHX8DrLbgeR8FcfNV1F5krxYcYMUdBkrP1EPBtxB9" },
      { program: "system", parsed: { type: "transfer", info: {
        source: OWNER, destination: curve, lamports: Math.round(swapSol * 1e9)
      } } },
      { program: "system", parsed: { type: "transfer", info: {
        source: OWNER, destination: tip, lamports: Math.round(tipSol * 1e9)
      } } },
      { program: "system", parsed: { type: "createAccount", info: {
        source: OWNER, newAccount: "NewTokenAccount1111111111111111111111111",
        lamports: Math.round(rentSol * 1e9)
      } } }
    ]}},
    meta: { err: null, preTokenBalances: [], postTokenBalances: [balance(TOKEN, 16038269.182219)],
      innerInstructions: [{ index: 0, instructions: [
        { programId: pumpFun, accounts: [OWNER, curve, TOKEN] }
      ]}] }
  };
  const totalOutflow = swapSol + tipSol + rentSol;
  const decoded = decodeWalletSwap({
    tx: fixture, owner: OWNER, blockTime: 1798290005,
    solDelta: -totalOutflow, feeSol: 0
  });
  assert.equal(decoded?.venue, "Pump.fun");
  assert.equal(decoded?.side, "buy");
  assert.equal(decoded?.mint, TOKEN);
  assert.equal(decoded?.tokenAmount, 16038269.182219);
  assert.equal(decoded?.quoteMint, SOL_MINT);
  assert.ok(Math.abs(decoded?.quoteAmount - swapSol) < 1e-9);
});

test("keeps ambiguous external SOL transfers from being counted as a swap when their amount is unavailable", () => {
  const fixture = tx({
    postTokenBalances: [balance(TOKEN, 10)],
    system: true
  });
  const decoded = decodeWalletSwap({
    tx: fixture, owner: OWNER, blockTime: 1000, solDelta: -1, feeSol: 0.00001
  });
  assert.equal(decoded, null);
});

test("FIFO ledger calculates realised, unrealised and hourly P&L from verified lots", () => {
  const start = 3600000, end = 10800000;
  const events = [
    { side:"buy", mint:TOKEN, tokenAmount:10, quoteMint:USDC, quoteAmount:10, blockTime:3600, feeSol:0, solPriceUsd:100 },
    { side:"sell", mint:TOKEN, tokenAmount:4, quoteMint:USDC, quoteAmount:8, blockTime:7200, feeSol:0, solPriceUsd:100 }
  ];
  const result = calculateFifoLedger(events, {
    currentHoldings:new Map([[TOKEN,6]]),
    currentPrices:new Map([[TOKEN,2]]),
    historicalPrices:new Map([[TOKEN,[
      {time:start,close:1},{time:7200000,close:1.5},{time:end,close:2}
    ]]]),
    startTime:start,endTime:end
  });
  assert.equal(result.trades,2);
  assert.equal(result.realizedWindowUsd,4);
  assert.equal(result.unrealizedWindowUsd,6);
  assert.equal(result.totalUsd,10);
  assert.equal(result.incomplete,false);
  assert.equal(result.points.length,3);
  assert.equal(result.points[2].profitLoss,10);
});


test("subtracts wallet-paid Solana network fees from hourly trading P&L", () => {
  const start = 3600000, end = 10800000;
  const events = [
    { side:"buy", mint:TOKEN, tokenAmount:10, quoteMint:USDC, quoteAmount:10, blockTime:3600, solPriceUsd:100 },
    { side:"sell", mint:TOKEN, tokenAmount:4, quoteMint:USDC, quoteAmount:8, blockTime:7200, solPriceUsd:100 }
  ];
  const result = calculateFifoLedger(events, {
    currentHoldings:new Map([[TOKEN,6]]),
    currentPrices:new Map([[TOKEN,2]]),
    historicalPrices:new Map([[TOKEN,[
      {time:start,close:1},{time:7200000,close:1.5},{time:end,close:2}
    ]]]),
    networkFees:[{blockTime:7200,feeSol:0.01,solPriceUsd:100}],
    startTime:start,endTime:end
  });
  assert.equal(result.feesWindowUsd,1);
  assert.equal(result.realizedWindowUsd,3);
  assert.equal(result.totalUsd,9);
  assert.equal(result.points[1].profitLoss,6);
  assert.equal(result.points[2].profitLoss,9);
});

test("marks a sell with missing acquisition history as incomplete, never zero-cost profit", () => {
  const result = calculateFifoLedger([
    { side:"sell", mint:TOKEN, tokenAmount:5, quoteMint:USDC, quoteAmount:50, blockTime:7200, feeSol:0, solPriceUsd:100 }
  ], { currentHoldings:new Map(), currentPrices:new Map(), historicalPrices:new Map(),
    startTime:3600000,endTime:10800000 });
  assert.equal(result.incomplete,true);
});
