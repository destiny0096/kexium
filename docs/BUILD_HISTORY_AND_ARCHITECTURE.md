# KEXIUM — Technical Build History and Architecture

**Document status:** Working handover record  
**Last updated:** 2026-12-21  
**Repository:** https://github.com/destiny0096/kexium  
**Documentation branch:** `docs/kexium-build-handover`  
**Product positioning:** Create. Trade. Discover. Connect.

> This document records the known implementation history and the Devnet milestones demonstrated in the project. It is not a full independent security audit. Where a detail has not yet been inspected against the complete source tree or independently re-queried on-chain, it is labelled accordingly.

## 1. Executive summary

**Network status: DEVNET ONLY. KEXIUM has not switched to Solana Mainnet.** All token creation, LaunchLab bonding-curve trading, graduation and CPMM trading evidence in this document refers to Solana Devnet. No mainnet launch or mainnet transaction is claimed. Mainnet migration requires a separate owner-approved readiness process; see [Mainnet Readiness Gate](MAINNET_READINESS_CHECKLIST.md).

KEXIUM is a Solana-first token launch, discovery and trading platform. The current work has focused on creating tokens through Raydium LaunchLab, supporting bonding-curve trading, recognizing graduation, and routing graduated tokens to Raydium CPMM.

The December 21, 2026 KGT2 Devnet exercise demonstrated the following user-confirmed lifecycle:

1. Create a KGT2 test token and its LaunchLab pool.
2. Buy and sell while the token is on the LaunchLab bonding curve.
3. Increase curve funding to the configured 0.01 SOL target.
4. Observe the token as graduated and the route as Raydium CPMM.
5. Complete a CPMM BUY and a CPMM SELL.

The key engineering result is not merely a successful quote: the user reported Phantom-confirmed transaction signatures for both LaunchLab and post-graduation CPMM swaps.

## 2. Product and platform principles

- Solana-first; multichain is a later roadmap item, not a claim of current support.
- Non-custodial wallet flow: users connect their wallet and approve transactions in their wallet. KEXIUM should never request or store a seed phrase or private key.
- Keep testing on Devnet where possible.
- Keep infrastructure economical and avoid introducing paid dependencies without approval.
- Preserve working production functionality. Changes to production must be minimal, reviewed, and separately verified.
- Keep build, deployment, ownership, dependencies and operational steps documented for a future operator or acquirer.

## 3. Repository and runtime map

### Git branches

| Branch | Role recorded in project notes |
|---|---|
| `create-token-devnet` | Production-connected branch; treat as protected |
| `graduation-test-devnet` | Earlier isolated graduation testing |
| `trade-graduation-integration` | Isolated LaunchLab / graduation-aware trade integration |
| `docs/kexium-build-handover` | Documentation-only branch created for this handover; do not connect it to a Render service |

### Render services and URLs

| Service | Purpose | URL |
|---|---|---|
| `kexium-create-token-devnet` | Production-connected KEXIUM service on the protected branch | https://kexium-create-token-devnet.onrender.com |
| `kexium-trade-graduation-integration` | Isolated trade/graduation integration test service | https://kexium-trade-graduation-integration.onrender.com |

The production Trade page recorded for the protected service is https://kexium-create-token-devnet.onrender.com/trade.html.

**Do not change the production service's branch, environment variables, build/start commands, or deployment settings as part of documentation work.** The documentation branch is not a deployment target.

## 4. Technology confirmed from the repository

The `package.json` on `create-token-devnet` identifies:

- Node.js ES modules (`"type": "module"`)
- Express 5.1
- Solana Web3.js 1.98.x
- Raydium SDK v2 (`@raydium-io/raydium-sdk-v2`, pinned to `0.2.88-alpha`)
- BN.js for large integer / base-unit arithmetic
- Socket.IO client
- Neon serverless database client
- `node server.js` as the start command
- `node --test` as the test command

The isolated trade integration source imports Raydium SDK v2, Solana Web3.js and BN.js. It uses Solana Devnet RPC and Raydium Devnet API host configuration. It validates supported mint/pool pairs and prepares versioned transactions for the connected wallet; the browser wallet is responsible for signing and submitting them.

This is a source-level description of the inspected files, not a complete inventory of every frontend, backend, database or third-party integration in the repository. A full dependency and route inventory remains a handover task.

## 5. How the token lifecycle is implemented

### 5.1 Token and LaunchLab pool

The KGT2 test asset was created with:
- Name: KEXIUM Graduation Test 2
- Symbol: KGT2
- Supply: 1,000,000,000
- Decimals: 6
- Mint: `AVa4vTzmMKGzLfK9CQiPWWNjCsYzTcsFMgaoMTaT7jBx`
- LaunchLab pool: `EW5SETa4HdNRt52sFFtH5eFid38WgrrZbumi9A4B5LNb`
- Quote asset: wrapped SOL (WSOL), mint `So11111111111111111111111111111111111111112`
- Configured funding target used in the test: 0.01 SOL

The KGT2 metadata URI and image URI were supplied during the test setup. Do not place API tokens, JWTs, wallet secrets or private credentials in this document or in Git.

### 5.2 LaunchLab quotes and swaps

The isolated API handler inspected in the repository:
- Uses the Raydium SDK to load Devnet context.
- Validates that the requested mint and pool are registered as a supported test pair.
- Reads the pool state from chain and verifies the mint pair and active funding status.
- Parses token amounts into base units using integer arithmetic.
- Uses Raydium's LaunchLab BUY builder for BUY transactions.
- Calculates a SELL quote using Raydium's curve quote function and builds the SELL transaction with the SDK.
- Verifies the wallet's token balance before preparing a SELL.
- Serializes a versioned transaction for the connected wallet to sign.
- Explicitly returns `transactionsSent: false`; the API prepares the transaction and does not itself sign or submit it.

A debugging issue was encountered during SELL preparation: Raydium's SDK could pass a null token-account reference into versioned-message compilation when it only searched for an associated token account. The isolated integration was updated to check the wallet's token accounts and request non-associated-only account selection. The user subsequently reported successful LaunchLab SELL confirmation.

### 5.3 Graduation and CPMM route

During the KGT2 test, the dashboard reported:
- Funding progress: 100.00%
- Curve tokens sold: 100.00%
- SOL raised: 0.01 SOL
- State: GRADUATED
- Trading route: Raydium CPMM
- CPMM pool: `532qtCuPdzWFChx4M2Sa81oq3VbJEyLw9Y8So335jH9i`

The UI stated that the CPMM pool was verified. The user then reported a confirmed BUY and a confirmed SELL using the Raydium CPMM Devnet route. The precise implementation path for every CPMM endpoint should be source-audited and added to the API map before an external technical audit.

## 6. KGT2 test evidence

### 6.1 Token and pool identifiers

| Item | Identifier |
|---|---|
| KGT2 mint | `AVa4vTzmMKGzLfK9CQiPWWNjCsYzTcsFMgaoMTaT7jBx` |
| LaunchLab pool | `EW5SETa4HdNRt52sFFtH5eFid38WgrrZbumi9A4B5LNb` |
| Graduated CPMM pool | `532qtCuPdzWFChx4M2Sa81oq3VbJEyLw9Y8So335jH9i` |
| Devnet Explorer cluster | `devnet` |

### 6.2 User-confirmed transaction signatures

These signatures were supplied in the test conversation alongside Phantom confirmation messages. They are recorded as user-provided evidence; each should be independently checked on Solana Explorer/RPC before being represented to an investor or acquirer as independently audited evidence.

| Stage | Signature |
|---|---|
| LaunchLab BUY | `d5zM9DgABfhzsxaARVUhgRyLA49jDDRGdVqF6JTmRed6QmghP5XD9gFCQ5wfxXEjcrxwSXRXEFXLWkyLGZewJH2` |
| LaunchLab SELL | `Ahx94XxMiYy5AXGzd2MVBkL6SHm5RuG1jg8NgzmQ6dDH7Mqkwt3V92H7TWBVC2jCzrpa5NhumAh3fJfEmLCKVKg` |
| Later LaunchLab BUY | `3kwGuaiNizwghjHKMcAt92qqu2pBGKuQ4L9gYoLJchD3BDiLTTjYhVRmdFiBYr9RYrSYCFGQebr5TXAyUzaTCSuB` |
| Post-graduation CPMM BUY | `3Xnx39WZnvZgoSfWzYTJfNsq8rSLi9nqBUj7gbQEjrMirFYm7Cy8LXmA5QLbsuXsPDQyM1BCbeKBSE6xF75QfVyF` |
| Post-graduation CPMM SELL | `4NAG2SC7pxGXrTqxkNQhzH2UrbTje5us2d84GVQZNhyS6QBMadYcRSZ8oHDH4Nw2gWZ9Vq3nXWGitYRtv9ziBHM1` |

Explorer links:
- [LaunchLab BUY](https://explorer.solana.com/tx/d5zM9DgABfhzsxaARVUhgRyLA49jDDRGdVqF6JTmRed6QmghP5XD9gFCQ5wfxXEjcrxwSXRXEFXLWkyLGZewJH2?cluster=devnet)
- [LaunchLab SELL](https://explorer.solana.com/tx/Ahx94XxMiYy5AXGzd2MVBkL6SHm5RuG1jg8NgzmQ6dDH7Mqkwt3V92H7TWBVC2jCzrpa5NhumAh3fJfEmLCKVKg?cluster=devnet)
- [Later LaunchLab BUY](https://explorer.solana.com/tx/3kwGuaiNizwghjHKMcAt92qqu2pBGKuQ4L9gYoLJchD3BDiLTTjYhVRmdFiBYr9RYrSYCFGQebr5TXAyUzaTCSuB?cluster=devnet)
- [CPMM BUY](https://explorer.solana.com/tx/3Xnx39WZnvZgoSfWzYTJfNsq8rSLi9nqBUj7gbQEjrMirFYm7Cy8LXmA5QLbsuXsPDQyM1BCbeKBSE6xF75QfVyF?cluster=devnet)
- [CPMM SELL](https://explorer.solana.com/tx/4NAG2SC7pxGXrTqxkNQhzH2UrbTje5us2d84GVQZNhyS6QBMadYcRSZ8oHDH4Nw2gWZ9Vq3nXWGitYRtv9ziBHM1?cluster=devnet)

### 6.3 Graduation snapshots reported during testing

| Snapshot | Funding | Curve sold | SOL raised |
|---|---:|---:|---:|
| After initial BUY/SELL cycle | 9.96–9.98% | 29.78–29.81% | 0.000996–0.000998 |
| Later BUY | 29.91% | 62.06% | 0.002991 |
| Later BUY | 49.86% | 79.22% | 0.004986 |
| Two more BUYs | 99.74% | 99.93% | 0.009974 |
| Graduation | 100.00% | 100.00% | 0.01 |

These values are snapshots from the KEXIUM UI during the user's Devnet test, not a substitute for an on-chain event history export.

## 7. Important engineering lessons

1. **Use base units for token amounts.** Token decimals matter; calculations should use integer-safe arithmetic rather than JavaScript floating-point values.
2. **Do not confuse curve counters with vault balances.** The LaunchLab `realA` field observed in this integration is a cumulative sold counter, not the actual remaining token vault balance. Read and validate the actual token vault when checking available inventory.
3. **Handle token accounts correctly.** A wallet may hold a mint in a token account that is not its associated token account. SELL preparation must account for this.
4. **Separate quote, preparation, signing and submission.** A quote is indicative. The backend prepares a transaction; the connected wallet signs and submits it. A successful quote alone is not a successful swap.
5. **Treat graduation as a route transition.** Once the curve is complete, the UI and backend must stop using the LaunchLab funding-stage route and use the migrated CPMM pool.
6. **Keep experiments isolated.** Use a dedicated branch and Render service for risky trading changes.

## 8. What is not yet proven by this test

- Mainnet token creation, mainnet liquidity, or mainnet trading.
- Production-scale throughput, reliability, latency or cost.
- A third-party security audit.
- Economic viability or token price performance.
- Every supported launchpad and discovery provider.
- Independent archival verification of every signature in the evidence table.
- Full end-to-end coverage for every frontend route and every API endpoint.

## 9. Recommended next documentation work

- Build a complete route-by-route API inventory from the repository.
- Record all Render services, branch bindings, regions, health checks and deploy settings without copying secrets.
- Inventory environment variable names and document where each is configured; never publish values.
- Document database schema, migrations, backups and restore procedure.
- Document wallet connection, transaction signing and failure recovery.
- Add automated regression tests for LaunchLab BUY/SELL, graduation detection, CPMM BUY/SELL and wrong-network/wrong-mint handling.
- Export and independently verify the Devnet transaction metadata.
- Prepare a production rollback and incident-response runbook.
