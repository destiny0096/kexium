# KEXIUM Portfolio — Technical Build & Handover Notes

**Scope:** Dedicated, read-only Solana Mainnet portfolio page.  
**Frontend:** `portfolio.html`  
**Backend/data API:** `api/wallet-intelligence.js`  
**Documented source branch:** `feature/wallet-tracker`  
**Documentation branch:** `docs/portfolio-architecture`

This document describes the implementation as it exists in the inspected source. It is an engineering handover, not a claim that every metric is fully available for every wallet.

## 1. Product boundary and safety

Portfolio is the connected user's own asset dashboard. Wallet Tracker is a separate experience for monitoring external addresses. Portfolio does not initiate swaps, sign transactions, custody assets, or transfer funds.

The page connects to Phantom (or the injected Solana provider) to obtain the public wallet address. The backend queries public Solana data and returns a read-only view. The page identifies the network as **Solana Mainnet**; this Portfolio network label does not switch token creation or trading networks.

The page is deliberately separate from the Wallet Tracker activity timeline. Portfolio activity is rendered from the connected wallet's own recent signatures and transaction details.

## 2. Page layout and components

The page is a standalone HTML document with inline CSS and JavaScript. It uses a dark purple/near-black palette, compact typography, responsive grids, and no frontend framework.

The UI is organized into these areas:

1. **Header and wallet controls** — menu, refresh, Phantom connect, connected address and network label.
2. **Summary cards** — Total Portfolio Value, Unrealized P&L, 24H Value Change, Total Invested and Token Holdings.
3. **Asset Allocation** — donut-style allocation, selectable asset slices, SOL/token split, largest position and pricing coverage.
4. **Performance** — selectable 24H, 7D and 30D stored-history ranges, current value, SVG chart, point tooltips and history quality notes.
5. **Holdings** — asset, balance, price, value, 24H change, valuation confidence and local Hide/Restore controls.
6. **Recent Activity** — latest five signatures, transaction classification when decoded, SOL movement where available, and Solscan transaction links.
7. **Top Assets** — largest priced token positions.
8. **Unpriced Assets** — token positions without a usable quote.
9. **Portfolio Insights** — counts for token assets, quotes, thin liquidity, unpriced assets and values excluded from the marked total.

The layout adapts for tablet and mobile widths. On mobile, the sidebar becomes an off-canvas menu and the main sections stack vertically.

## 3. Wallet connection and refresh lifecycle

The frontend checks `window.solana` and `window.phantom?.solana`. On connect it calls the provider's `connect()` method and reads the public key. It does not request signing permission.

The main loading sequence is:

1. Request `GET /api/wallet-intelligence?portfolio=1&address=<public-key>`.
2. Validate the response and render current balances/positions.
3. Independently start the historical chart request.
4. Independently start the 24H P&L request.
5. Independently start the Total Invested request.
6. Save the selected public address in browser local storage for reconnect convenience.

A manual refresh repeats the same flow. If Phantom is already connected at page startup, its public key is loaded automatically. Otherwise, a previously used valid public address is shown as a reconnect hint; it is not treated as a live wallet authorization.

While the page is visible, the frontend refreshes the wallet every 15 minutes. A busy guard prevents overlapping primary wallet refreshes. Request counters prevent older asynchronous P&L/history/investment responses from overwriting the currently selected wallet's UI.

## 4. Backend wallet data pipeline

The main backend function is `buildWalletResponse(address, options)` in `api/wallet-intelligence.js`.

It concurrently requests:

- Native SOL balance through Solana JSON-RPC.
- Recent signatures through `getSignaturesForAddress`.
- Token accounts for the supported SPL Token and Token-2022 programs.

If the primary signature lookup returns an empty list, the backend cross-checks alternate configured RPC providers before accepting the empty result. This is a recovery path for RPC indexing inconsistencies; it avoids adding that extra work to every successful normal request.

Token accounts are parsed and grouped by mint. Positive balances are retained as positions. Token prices are requested through the pricing helper, using Jupiter Price API V3 with a DexScreener fallback.

For each token position, the response includes the balance, token metadata, quote, spot value, liquidity information and valuation confidence. The backend distinguishes:
- **Spot value:** balance multiplied by the available spot price.
- **Estimated exit value:** a conservative value only when observed pool liquidity exists; it is capped at 25% of observed liquidity.
- **Valuation confidence:** high, medium, low or unverified according to observed liquidity depth.

A spot quote without observed pool depth is not automatically treated as a reliable exit value. Missing quotes and unvalued positions remain visible in the page but are excluded from the marked total when no defensible value exists.

Transaction details are decoded for a limited recent sample using a concurrency-limited worker. The response includes source-status fields so the UI/backend can distinguish a valid empty result from a provider failure or incomplete source coverage.

The primary Portfolio request uses a smaller signature window (100) to keep page load lighter. The broader Total Invested calculation separately requests up to 1,000 signatures.

## 5. Summary metrics and their rules

### Total Portfolio Value

The frontend computes:

- Native SOL value = SOL balance × SOL/USD quote.
- Token value = sum of token positions with a usable estimated exit value or valid spot-value fallback.
- Total = SOL value + included token values.

The UI also reports how many token positions have a market quote and flags partial valuation when SOL pricing, token pricing, or liquidity confidence is incomplete. This is an estimate of marked value, not a promise of executable liquidation proceeds.

### Token Holdings

The count is the number of visible SPL/Token-2022 token positions returned by the wallet data API. Native SOL is shown as its own row and contributes to total value/allocation, but it is not counted as an SPL token holding.

### Unrealized P&L

The current implementation is intentionally conservative:
- If there are **no current token positions**, it displays **$0.00**, because there is no open token position with unrealized token P&L.
- If token positions remain open, it displays an unavailable marker and explains that verified purchase cost basis is required.

It does not manufacture an unrealized profit/loss from current balances alone. This is not yet a complete mark-to-market unrealized P&L calculation for open token positions.

### Total Invested

The frontend calls `/api/wallet-intelligence?investment=1&address=...`. The backend's `calculateTotalInvested(address)` reconstructs the acquisition cost of **currently held token positions**, rather than summing all historical deposits or all-time spending.

The method:
1. Verifies current token balances and full supported token-program coverage.
2. If no SPL token positions remain, returns a complete **$0.00** remaining token cost basis. Native SOL is portfolio value, not token cost basis.
3. Retrieves transaction signatures and requires a complete enough history.
4. Fetches transaction details with limited concurrency, trying parsed JSON first and raw JSON as a fallback.
5. Decodes swaps and orders events by block time.
6. Uses stablecoin quote amounts directly and historical SOL/USD candles for SOL-quoted buys.
7. Tracks token acquisition lots using FIFO.
8. Reduces lots for sells/outflows.
9. Treats transfers, gifts and airdrops with unknown acquisition origin as unknown-cost lots.
10. Reconciles reconstructed token quantities against current on-chain balances.

If any transaction details, historical prices, opening balances or acquisition origins cannot be verified, it returns no numeric estimate and provides a reason. It caches complete calculations briefly and coalesces concurrent calculations per address.

### 24H Value Change card

The card calls `/api/wallet-intelligence?pnl=1&period=24H&provider=memecoin&address=...`. The backend's Memecoin API handler requests the provider's one-day Solana wallet P&L aggregate and returns the provider's total USD P&L and coverage status. The UI displays the aggregate when the returned status is usable; otherwise it shows an unavailable marker.

This metric is a provider-reported 24-hour trading P&L aggregate. It is **not** the same as the historical portfolio-value change calculated from KEXIUM's stored snapshots. It may not be available for every wallet/provider coverage scenario. Provider notes are intentionally not repeated in the card UI.

### SOL 24H change in Holdings

After the holdings table is rendered, `loadSol24hChange()` requests Jupiter Price API V3 for the wrapped-SOL mint. It reads `priceChange24h` as a percentage and displays the signed percentage. The request has an 8-second abort timeout. On request failure or missing data it changes the cell to an em dash rather than leaving an endless Loading state.

The SOL row's Display value is **Native** because native SOL is not an SPL token and therefore has no Hide/Restore action.

## 6. Historical Performance chart and snapshot storage

The chart is backed by KEXIUM's own stored portfolio snapshots, not a fabricated chart and not a reconstruction from the current balance.

### Snapshot write path

After the main wallet response is built, the API calls `persistWalletSnapshot(data)`. It writes to the configured Neon database when `WALLET_SNAPSHOT_DATABASE_URL` is available.

A snapshot is written only when SOL balance and SOL price are valid. It records:
- wallet address and capture time;
- SOL balance, SOL price and SOL value;
- token value and total portfolio value;
- priced/unpriced token counts;
- pricing source and complete/partial valuation status;
- small source metadata describing pricing coverage.

Snapshots are throttled to at most one per wallet per 15 minutes. The wallet registry is updated with first/last-seen timestamps.

### Snapshot read path

The frontend calls `/api/wallet-intelligence?history=1&period=24H|7D|30D&address=...`. The API reads the matching window from `wallet_pnl_snapshots`, including the closest baseline snapshot before the window.

A full-period change is considered reliable only when:
- a baseline exists no more than 30 minutes before the period start;
- there are at least two snapshots;
- every snapshot used for the comparison has complete valuation coverage.

If those conditions are not met, the chart can still show available recorded points, but the API withholds the full-period change and explains the missing coverage.

The SVG chart includes grid/axis labels, a highlighted current value, interactive points/tooltips, and visual distinction for partial-quality points. When no historical points exist but a current portfolio value is available, it shows a single current-value marker and explicitly labels that no historical trend is available. It does not draw a fake line from one point.

### Practical limitation

Snapshots are currently collected when Portfolio loads/refreshes, with a 15-minute minimum interval per wallet. The frontend also refreshes every 15 minutes while the page is visible. There is no guarantee of continuous snapshots while the page is closed or while a free web service is asleep. Therefore 24H/7D/30D ranges become meaningful only after enough time and sufficiently complete snapshots have accumulated.

## 7. Asset Allocation, holdings and activity details

### Asset Allocation

Allocation uses positive marked values only. SOL is included as the native asset when its value is available. Token positions are included only when a defensible display value exists. The chart displays the five largest allocation entries and groups any remainder into Other assets. Selecting a legend item temporarily changes the donut's center readout. The panel also shows SOL share, token share, largest position concentration and priced-token coverage. Unpriced/unvalued positions are explicitly excluded and counted.

### Holdings table

- **Balance:** on-chain token amount.
- **Price:** available current USD quote.
- **Value:** estimated exit value when available; otherwise a valid spot value; otherwise Unpriced.
- **24H:** token rows currently show an em dash; the SOL row has a live Jupiter 24H price-change lookup.
- **Valuation:** explains deep, moderate, low-liquidity, spot-only or no-quote status.
- **Display:** Hide/Restore is a local presentation preference only.

Hide/Restore preferences are stored in browser local storage under a key scoped to the wallet address. Hiding an asset does not change the on-chain balance or move tokens. A Show hidden control allows hidden positions to be restored. The current table/summary views use the visible set; the underlying API response and chain balances remain unchanged.

### Recent Activity

The page takes the latest five signatures from the wallet response. If a transaction detail was decoded, its type is used to label Swap, Received or Sent; otherwise the row is labelled On-chain activity. A SOL delta is shown when it is meaningful. Each row links directly to the transaction on Solscan.

A genuinely empty signature result is rendered differently from a signature-provider failure. This avoids presenting a provider outage as if the wallet had no history.

## 8. API route reference

All routes below are handled by `api/wallet-intelligence.js` and are GET requests.

| Request | Purpose |
|---|---|
| `?portfolio=1&address=...` | Main Portfolio balances, token positions, recent signatures and transaction sample. |
| `?investment=1&address=...` | Verified remaining token acquisition cost (FIFO). |
| `?history=1&period=24H|7D|30D&address=...` | Stored historical portfolio snapshots and coverage. |
| `?pnl=1&period=24H&provider=memecoin&address=...` | Memecoin provider's 24H wallet P&L aggregate. |
| `?transaction=1&address=...&signature=...` | On-demand details for a specific wallet transaction. |
| `?before=...&address=...&limit=...` | Older signature page using a cursor. |
| `?summary=1&address=...` | Cached wallet summary path used by the shared wallet-intelligence API. |

The same handler contains additional provider diagnostic routes and a protected snapshot collector route. Those are backend operations, not normal Portfolio UI calls.

## 9. Data sources and configuration

The inspected implementation references these providers/configuration points:

- Solana JSON-RPC endpoints configured in the backend for native balance, token accounts, signatures and transaction details.
- Jupiter Price API V3 for current token/SOL quotes and the SOL 24H percentage.
- DexScreener fallback for token pricing/liquidity context.
- Historical pool-series lookup for historical SOL/USD pricing used by Total Invested reconstruction.
- Memecoin API for the current 24H Value Change card.
- Neon database through `WALLET_SNAPSHOT_DATABASE_URL` for historical snapshots.
- `WALLET_SNAPSHOT_CRON_TOKEN` for the protected optional snapshot collector route.
- Optional provider credentials referenced by the broader wallet-intelligence handler include `MEMECOIN_API_KEY`, `COINSTATS_API_KEY`, `ZERION_API_KEY` and `SOLSCAN_API_KEY`. The normal Portfolio frontend path described above specifically requests Memecoin for the 24H card; diagnostic/alternate provider branches are not the normal card path.

Never put provider secrets in frontend code. Keep them in the service's environment configuration.

## 10. Reliability and non-fabrication rules

The Portfolio implementation follows these principles:

- Read-only connection; no signing or custody.
- Do not treat a spot quote as proof of executable liquidity.
- Do not include unpriced/unvalued positions in marked totals.
- Label partial valuation instead of silently presenting it as complete.
- Do not invent missing historical chart points.
- Do not claim complete 24H/7D/30D performance without adequate snapshot coverage.
- Do not show a made-up Total Invested amount when transaction history/cost basis is incomplete.
- Do not show a made-up Unrealized P&L for open token positions.
- Distinguish empty activity from provider failure.
- Keep Hide/Restore local and presentation-only.
- Keep Portfolio work separate from Wallet Tracker activity timeline and trading flows.

## 11. Known limitations / follow-up work

1. Unrealized P&L is currently zero only when there are no token positions; open-position unrealized P&L still requires a fully verified cost-basis and valuation calculation.
2. Token-row 24H percentage change is not currently populated; only the native SOL row has the dedicated 24H price-change lookup.
3. Historical chart quality depends on snapshot age, completeness and continued snapshot collection. A fresh wallet or infrequently opened Portfolio may not yet have a complete range.
4. The 24H Value Change card uses Memecoin API's provider aggregate and is separate from snapshot-based chart performance.
5. Total Invested intentionally returns unavailable when the full acquisition trail cannot be reconstructed. Transfers from unknown origins are not assigned invented cost.
6. Activity detail coverage depends on RPC transaction availability; rows can still link to Solscan when detail decoding is missing.

## 12. Main source locations

- `portfolio.html`
  - HTML structure and all visible Portfolio sections.
  - Inline CSS, responsive layout and chart styling.
  - Wallet connect, page rendering, local Hide/Restore, SOL 24H fetch, chart rendering and the three independent metric loaders.
- `api/wallet-intelligence.js`
  - Solana wallet response construction and pricing.
  - Transaction detail parsing and swap decoding.
  - Total Invested FIFO reconstruction.
  - 24H P&L provider handler and other P&L reconstruction paths.
  - Neon snapshot persistence and historical curve reads.
  - API route dispatch.

**Operational protection:** this document is a source-code handover only. It does not authorize changes to the protected production service, production branch, trading flows or the CFX bonding curve.
