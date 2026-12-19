# KEXIUM — Raydium LaunchLab BUY/SELL Integration (Devnet)

**Status:** Implemented and exercised with user-confirmed Devnet transactions  
**Documentation scope:** Current CFX LaunchLab BUY/SELL path only. This is an implementation record, not a claim of production readiness or mainnet audit.

## 1. Summary

KEXIUM's CFX trade page uses Raydium LaunchLab's bonding-curve SDK to prepare BUY and SELL transactions for the CFX/SOL Devnet pool. The browser requests a quote or an unsigned transaction from KEXIUM's serverless API. For an actual trade, the connected Phantom wallet signs the transaction in the browser; the browser then submits it to Solana Devnet and waits for confirmation.

**The backend does not hold the user's private key and does not sign or submit the trade.** The user reviews and approves the transaction in Phantom.

## 2. Current Devnet deployment identifiers

| Item | Value |
|---|---|
| Network | Solana Devnet |
| Trade page | https://kexium-create-token-devnet.onrender.com/trade.html?token=C77hP7HRRnYwgYYi36mcia89ZWJCs4WsiuGtStG9kBdE |
| API route | `/api/launchlab-devnet-trade-prepare` |
| CFX mint | `C77hP7HRRnYwgYYi36mcia89ZWJCs4WsiuGtStG9kBdE` |
| CFX/SOL LaunchLab pool | `B58Tp7EhSZHV4ANubh5ZqgxtBsQauhu577ZD7R1SMpiB` |
| LaunchLab program (SDK Devnet constant) | `DRay6fNdQ5J82H7xV6uq2aV3mNrUZ1J4PgSKsWgptcm6` |
| LaunchLab global config previously verified | `7ZR4zD7PYfY2XxoG1Gxcy2EgEeGYrpxrwzPuwdUBssEt` |
| Quote asset | Wrapped SOL (WSOL) |
| WSOL mint | `So11111111111111111111111111111111111111112` |
| CFX decimals | 6 |
| BUY input decimals | 9 (SOL lamports) |
| Maximum slippage configured in trade builder | 1.00% |

The API currently restricts this route to the single CFX mint and pool above. It is not yet a generic multi-token trading endpoint.

## 3. Relevant source files

- `trade.html` — CFX trade UI, quote preview, Phantom wallet interaction, transaction submission and confirmation display.
- `api/launchlab-devnet-trade-prepare.js` — server-side pool verification, quote calculation and unsigned transaction preparation.
- `package.json` — runtime dependencies, including `@raydium-io/raydium-sdk-v2`, `@solana/web3.js`, and `bn.js`.

Repository: https://github.com/destiny0096/kexium  
Working branch at documentation time: `create-token-devnet`

## 4. BUY transaction lifecycle

1. The user opens the CFX trade page and connects Phantom.
2. The UI validates that a Phantom provider is available and reads the connected public wallet address.
3. The user enters a SOL amount. The UI requests an indicative preview from `POST /api/launchlab-devnet-trade-prepare` with `preview: true`.
4. The API validates the requested mint, pool, side, amount and wallet address; loads the Raydium SDK context; fetches current pool information; confirms that the pool contains the expected CFX and WSOL mints and is in the active funding stage; and verifies the pool's PlatformConfig account.
5. For BUY, the server calls Raydium LaunchLab's `buyToken` builder using the SOL input amount. The response provides the expected CFX output and quote metadata. Preview responses explicitly indicate that no transaction was sent.
6. When the user clicks BUY, the browser sends a non-preview request. The API builds a fresh VersionedTransaction, fetches a fresh recent blockhash/last-valid block height, serializes the unsigned transaction to base64, and returns it. The API response marks `transactionsSent: false`.
7. The browser deserializes the VersionedTransaction and passes it to Phantom's `signTransaction` method. The user reviews and approves it in Phantom.
8. The browser submits the signed serialized transaction to Solana Devnet using `sendRawTransaction`, then waits using `confirmTransaction` with the returned blockhash and last-valid block height.
9. Only after confirmation without an on-chain error does the UI display “BUY confirmed” and the Devnet Explorer link.

## 5. SELL transaction lifecycle

1. The user selects SELL and enters a CFX amount. The UI requests a preview with `preview: true`.
2. The API parses the CFX amount using the pool's CFX mint decimals and fetches fresh pool state, platform configuration and epoch information.
3. The indicative SOL output is calculated with Raydium's dedicated `Curve.sellExactIn` bonding-curve quote function. The implementation deliberately uses this curve quote for the displayed estimate; the transaction builder's `extInfo.outAmount` is a slippage-bound minimum and is not treated as the display quote.
4. For an actual SELL, the API calls Raydium LaunchLab's `sellToken` builder to create the unsigned VersionedTransaction.
5. The browser receives the unsigned transaction, asks Phantom to sign it, submits the signed transaction to Devnet and waits for confirmation.
6. The UI displays “SELL confirmed” and the Explorer link only after confirmation succeeds.

The user reported that Phantom showed CFX debited and SOL credited after successful SELL tests. That wallet balance change is user-observed test evidence; the application code itself waits for transaction confirmation before reporting success.

## 6. API behavior and validation

Endpoint: `/api/launchlab-devnet-trade-prepare`

- **GET:** reads the saved CFX pool via Raydium, checks the CFX/WSOL mint pair and returns pool/token information and token supply.
- **POST preview:** accepts `walletAddress`, `mint`, `poolId`, `side`, `amount`, and `preview: true`; returns an indicative quote and `transactionsSent: false`.
- **POST execution preparation:** accepts the same trade fields without preview; returns an unsigned serialized transaction, expected output, blockhash and last-valid block height. It does not submit the transaction.
- Only `buy` and `sell` sides are accepted.
- The mint and pool must exactly match the configured CFX Devnet mint and pool.
- Wallet addresses are parsed and checked as on-curve signing wallets.
- The pool's mint pair and active funding status are checked before building a trade.
- The pool's PlatformConfig account is checked to be owned by the LaunchLab program.
- Amounts must be positive decimal values and cannot exceed the supported decimal precision.
- BUY output is checked against the pool's verified real CFX reserve.
- API responses set `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
- A lightweight in-memory per-IP preparation limit allows up to 20 requests per minute per process key. This is not a substitute for a distributed rate limiter in a scaled production deployment.

## 7. Performance optimization

The trade-preparation API caches the wallet-bound Raydium SDK context and token metadata for 30 seconds. Concurrent requests for the same wallet can share the in-flight initialization promise. The cache is bounded when many wallets use the endpoint.

The cache intentionally does **not** freeze market/pool state. Each trade request still fetches fresh pool information, platform account data, epoch information and (for actual transaction preparation) a fresh blockhash. The actual transaction is freshly built for each request.

The user measured approximately 5–6 seconds on an initial preparation and approximately 3 seconds on a repeated preparation after the optimization. These are user-observed timings, not a formal benchmark or service-level guarantee.

## 8. Devnet test evidence

The following signatures were supplied by the user after KEXIUM displayed a successful Devnet confirmation. They are recorded as user-reported successful test transactions; this document does not independently attest to every explorer field.

| Test | Result reported | Signature |
|---|---|---|
| BUY | Confirmed | `4kupqrb1VgCXs3TQ1WWwz1HRFQ6XAP6c9TXwXVMDM9MnUUzHsQksLrzCeJC9ax4hUpmWXbTnDZtd2sRrQYqZDKFq` |
| BUY | Confirmed | `5nCTQ3xDizeWHJ4v1AFA5s9RvnGd6ua67uujHDQHgtXyT9o4LZVYBjNYUiTQAusUCB4HxaWi3QUHzb6Lrns1dArA` |
| SELL | Confirmed; user reported SOL received | `3JEQGC6N8VKehszqWLgFQS1m8Ww4UKobG8yhSyTqF7YZWrfmvxWXhAnB9YKSLcvPfNfuVopqY1iMvYiQRtHGEJ9X` |
| SELL | Confirmed; user reported selling 100,000 CFX and receiving SOL | `24bh19HqFtNem2PKJ9Q2DjE3zzh6rxpD92kPHPdLL8uiNQK7PY7EMxaTkLhaULeWSzH5MzkBYCMSuHYG9U9s7rdo` |

Explorer links:
- https://explorer.solana.com/tx/4kupqrb1VgCXs3TQ1WWwz1HRFQ6XAP6c9TXwXVMDM9MnUUzHsQksLrzCeJC9ax4hUpmWXbTnDZtd2sRrQYqZDKFq?cluster=devnet
- https://explorer.solana.com/tx/5nCTQ3xDizeWHJ4v1AFA5s9RvnGd6ua67uujHDQHgtXyT9o4LZVYBjNYUiTQAusUCB4HxaWi3QUHzb6Lrns1dArA?cluster=devnet
- https://explorer.solana.com/tx/3JEQGC6N8VKehszqWLgFQS1m8Ww4UKobG8yhSyTqF7YZWrfmvxWXhAnB9YKSLcvPfNfuVopqY1iMvYiQRtHGEJ9X?cluster=devnet
- https://explorer.solana.com/tx/24bh19HqFtNem2PKJ9Q2DjE3zzh6rxpD92kPHPdLL8uiNQK7PY7EMxaTkLhaULeWSzH5MzkBYCMSuHYG9U9s7rdo?cluster=devnet

Additional UI test: long wallet addresses and transaction signatures were adjusted to wrap within the trade information panels. The user confirmed the text now fits inside the boxes.

## 9. Runtime dependencies and external services

- Node.js application runtime.
- `@raydium-io/raydium-sdk-v2` version `0.2.88-alpha` as declared in the repository package manifest.
- `@solana/web3.js` version range `^1.98.4`.
- `bn.js` version range `^5.2.2`.
- Solana Devnet public RPC: `https://api.devnet.solana.com`.
- Raydium Devnet API hosts configured in the implementation:
  - `https://api-v3-devnet.raydium.io`
  - `https://owner-v1-devnet.raydium.io`
  - `https://transaction-v1-devnet.raydium.io`
  - `https://dynamic-ipfs-devnet.raydium.io/lock/cpmm/position`
- Phantom browser wallet provider for user-authorized signing.

No private keys, seed phrases or wallet secrets are stored by this integration. The current implementation is Devnet-specific and contains fixed CFX mint/pool constants; do not point it at mainnet or other tokens without a deliberate implementation and security review.

## 10. Known scope limits and next work

- This document covers the current CFX LaunchLab Devnet path only.
- It does not establish mainnet readiness, a security audit, production monitoring, or a formal load/performance test.
- The current API is not yet generalized for arbitrary tokens or pools.
- The current execution path checks for active LaunchLab funding status; graduation and migrated CPMM execution are separate work.
- Graduation detection, migrated-pool discovery, automatic route switching, and post-graduation BUY/SELL require implementation and Devnet testing.
- Production handover should include a complete environment-variable inventory, service ownership/transfer steps, RPC/provider limits, deployment instructions, monitoring, incident recovery, and a security review. Never place secret values in this document.

## 11. Maintenance checklist

Before changing this integration:
1. Preserve the current working Devnet BUY/SELL path.
2. Verify the target branch and inspect the current source files.
3. Make changes in a focused commit.
4. Test quote preview separately from transaction preparation.
5. Test BUY and SELL with Phantom on Devnet and retain Explorer signatures.
6. Confirm the UI reports success only after on-chain confirmation.
7. Update this document when behavior, endpoints, dependencies, addresses, or deployment details change.
