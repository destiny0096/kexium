# KEXIUM Wallet Tracker — Build Notes

**Branch:** `feature/wallet-tracker`  
**Base:** `create-token-devnet`  
**Status:** Phase 1 isolated implementation; not merged into production.

## Safety boundary

- This feature is developed on a dedicated Git branch and its own Render test service.
- It does not alter the protected `create-token-devnet` production branch/service, token-creation flow, CFX LaunchLab curve, or Trade page.
- Wallet tracking reads public Solana Mainnet account data only. This read-only data source does not switch KEXIUM token creation or trading from Devnet to Mainnet.
- Never request or store seed phrases, private keys, or wallet signing permissions.

## Phase 1 delivered in the standalone page

- Responsive purple desktop and mobile dashboard at `/wallet-tracker.html`.
- Add and select public Solana wallet addresses.
- Read-only live SOL balance, recent signatures, and parsed token-account count using Solana's public Mainnet JSON-RPC endpoint.
- Recent activity timeline with transaction status, slot, timestamp and Solscan transaction links.
- Seven-day transaction-count visualization. It is explicitly labelled activity, not portfolio P&L.
- Preliminary Wallet DNA based only on the observed recent signature sample. It does not claim to infer profitability, holding period or risk.
- Private display names, labels, notes, and Watch Groups persisted in the current browser's local storage.
- Per-wallet notification event preferences persisted locally.

## Explicit limitations / next implementation phases

- Browser-local watchlists do not yet sync across devices or user accounts.
- Notification preferences are stored, but no background monitoring or delivery engine is connected yet. Do not market them as live alerts.
- Historical portfolio valuation, realized/unrealized P&L, entry price, holding duration, and full Wallet DNA need a reliable indexed transaction history and historical token pricing source. These are not fabricated in the UI.
- Public Solana RPC may rate-limit requests. Production-grade monitoring needs provider selection, caching, backoff, and a durable background worker.
- The first pass reads the legacy SPL Token program. Token-2022 coverage and complete parsed transaction classification remain to be added.
- Wallet comparison is a UI entry point only; detailed comparative metrics need indexed data.

## Verification checklist

- [ ] Validate JavaScript syntax and responsive layout on desktop/mobile.
- [ ] Test a known public Mainnet wallet and an invalid address.
- [ ] Verify balance and token-account values against an independent explorer.
- [ ] Test local rename, notes, labels, groups and notification preference persistence.
- [ ] Exercise RPC errors, rate limits, empty wallets and failed transactions.
- [ ] Add account-backed storage and a background notification engine before claiming cross-device or instant notifications.
- [ ] Keep this branch and its test service separate until the owner explicitly approves any production integration.
