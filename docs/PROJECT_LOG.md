# KEXIUM — Project Log and Technical Notes

Last updated: 2026-12-05

This file records the current implementation, important decisions, dependencies, verification, and planned work. Update it whenever a feature is added, changed, tested, or deliberately deferred. Never record secret values.

## Product direction

KEXIUM is a Solana-first, non-custodial token discovery and trading platform. The product direction is “Create. Trade. Discover. Connect.” The current priority is to complete the homepage and discovery experience without regressing existing working features. The trading terminal is deliberately being left untouched until the other sections are ready.

## Production and repository

- Production homepage: https://kexium-nine.vercel.app
- Repository: https://github.com/destiny0096/kexium
- Default branch: main
- Homepage and discovery UI: index.html
- Existing trading terminal: trade.html
- Serverless API routes: api/
- Important: do not modify trade.html as part of discovery work unless explicitly requested.

## Current discovery experience

### Trending
- Data source: GeckoTerminal Solana trending pools.
- Enrichment: DexScreener token endpoint is used to obtain market-cap and FDV fields when available.
- Ordering: highest 24-hour percentage change first.
- Visible data includes price, market cap, FDV, liquidity, 24-hour volume, and 24-hour change when supplied by providers.
- Refresh polling: approximately every 7 seconds while the page is visible.

### New Pairs
- Data source: GeckoTerminal Solana new pools.
- Enrichment: DexScreener market-cap and FDV lookup where available.
- Ordering: newest pool first.
- Same market metrics and token navigation as Trending.
- Refresh polling: approximately every 7 seconds while the page is visible.

### Token navigation and quick-buy panel
- Token names/avatars and OPEN links lead to the existing terminal using trade.html?token=<mint>.
- BUY NOW opens a homepage modal with amount entry and SOL quick amounts.
- Important limitation: swap execution is not connected. The panel explicitly indicates that swap execution is not connected; no transaction is signed or submitted and funds cannot be moved by this control. Do not describe it as a working swap.

### New Launches — Pump.fun
- Source: Pump.fun program activity on Solana, delivered through a Helius raw webhook.
- Pump.fun program: 6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P.
- Helius webhook forwards matching activity to the KEXIUM API route.
- API route: /api/new-launches
- Persistent storage: separate Neon project/database for launch records; table: pump_launches.
- The API deduplicates records by mint and returns recent launch records.
- DexScreener enriches records dynamically with market metrics when a pool is indexed. Very new launches may initially have no price, MC, FDV, liquidity, volume, or image; missing values must remain blank rather than fabricated.
- Homepage polls the New Launches endpoint approximately every 15 seconds while that category is visible.
- Expected timing: Helius webhook delivery and database insertion are event-driven, not on a fixed 15-second schedule. Once a launch has been received and stored, the visible homepage should normally pick it up on its next poll (up to about 15 seconds, plus network/provider delay). Helius delivery, chain finality, and metadata/provider indexing can add delay. Do not promise a guaranteed exact arrival time.
- The endpoint was live-tested successfully with HTTP 200 and real launch records in the database. At the time of the test, 30 launches were stored; some had market data and others did not yet have DexScreener data.
- Metadata image lookup exists, but images were not present in the tested sample. Do not claim all launch images are available.

## New Launches infrastructure and environment

Server-side environment variable names (values must never be committed or shown in documentation):
- HELIUS_RPC_URL
- HELIUS_WEBHOOK_SECRET
- HELIUS_WEBHOOK_SETUP_TOKEN
- DATABASE_URL

A one-time Helius webhook setup route exists at /api/setup-helius-webhook. The setup token was rotated after setup. Do not expose or reuse old setup links or tokens. The webhook is already active; do not create another webhook without first checking existing Helius webhook configuration.

Neon is a separate project dedicated to launch ingestion. Keep its database credentials server-side. Never put API keys, webhook secrets, database URLs, or setup tokens in client-side HTML or Git.

## Stability rules

1. Preserve working Trending and New Pairs behavior when adding new discovery features.
2. Keep per-category cached data so switching tabs does not blank the UI while a request is in progress.
3. A failed background refresh must not erase the last successful rows.
4. Do not invent token prices, market caps, volume, images, or lifecycle labels.
5. Treat provider fields as optional; show a neutral placeholder when data is unavailable.
6. Keep the existing trading terminal unchanged during homepage/discovery tasks.
7. Validate JavaScript syntax and test the production API/UI after each meaningful change.
8. Record the files changed, commit, deployment status, and test evidence in this log.

## Planned discovery filters — not implemented yet

The intended experience is an Axiom-style filter panel/drawer that lets each user narrow the tokens shown without changing the underlying feeds for everyone else.

Recommended filter groups:
- Market cap: minimum and maximum.
- Liquidity: minimum and maximum.
- 24-hour volume: minimum and maximum.
- 5-minute volume and 1-hour volume, only when reliable provider data is available.
- Age: e.g. under 5 minutes, under 1 hour, under 6 hours, under 24 hours.
- 24-hour price change: minimum and maximum percentage.
- Buy/sell activity or buy pressure, only after a dependable data source is connected.
- DEX/source selection, where the provider exposes it.
- Search by token name, symbol, or mint.
- Sort: newest, market cap, liquidity, volume, 24-hour change.

Filter behavior:
- Apply filters locally to the already-fetched category data first. This avoids extra provider requests and protects the live feeds.
- Keep category-specific sorting defaults when no custom sort is selected: Trending by 24-hour change; New Pairs by newest pool.
- Add Apply, Reset, and active-filter count/clear controls.
- Persist each user's filter settings in localStorage initially, so choices survive refresh on that device without requiring accounts or a new database table.
- Do not silently hide tokens because a metric is missing. Provide an “Include tokens with missing data” option or define clearly that a selected numeric filter excludes rows without that metric.
- On mobile, open filters in a bottom sheet or full-screen drawer; on desktop, use a compact side panel/popover.
- Keep the filter UI shared across Trending, New Pairs, and New Launches where fields overlap, but only show filters supported by each feed.
- Filters should not change the backend collection or global ranking; they only change the current user's visible list.

Suggested implementation order:
1. Inspect current discovery render/data structures in index.html.
2. Add a filter button and responsive filter drawer without changing API calls.
3. Implement pure local filter/sort functions and unit-style test cases for missing values and numeric boundaries.
4. Persist settings per device in localStorage.
5. Test each category independently, rapid tab switching, refresh failures, and mobile layout.
6. Only later add server-side filters if the dataset becomes too large for client-side filtering.

## Change log

### 2026-12-05 — Pump.fun New Launches
- Added a dedicated Neon database and pump_launches table for persisted launch records.
- Added Helius webhook ingestion for Pump.fun program activity.
- Added /api/new-launches GET/POST route for listing and ingesting launches.
- Added secure one-time webhook setup route; setup token rotated after activation.
- Added metadata image lookup with an allowlist of supported metadata gateways and retry throttling.
- Added New Launches category to the homepage, with market-data enrichment from DexScreener.
- Added approximately 15-second refresh while New Launches is visible.
- Verification: production API returned HTTP 200 and real stored launch records; frontend and API JavaScript syntax checks passed; production deployment reached READY.
- Limitations: DexScreener data and token metadata may not be indexed immediately; images were absent in the tested sample.

### 2026-12-05 — Discovery feed improvements
- Connected Solana Trending and New Pairs to GeckoTerminal.
- Added DexScreener enrichment for market cap and FDV.
- Added token image rendering with symbol fallback and per-category caching for instant category switching.
- Trending sorts by 24-hour percentage change; New Pairs sorts by newest pool.
- Increased visible-feed refresh cadence to approximately 7 seconds.
- Added market metrics and a BUY NOW panel. Swap execution remains intentionally disconnected.
- Fixed tiny price formatting and show MC and FDV as separate values.
- Verified the production UI and API during implementation; user confirmed the discovery experience and New Launches were working.


### 2026-12-05 — Custom discovery filters and faster New Launches refresh
- Added an expandable filter panel above Token Discovery.
- Users can enter their own numeric minimum and maximum values; no preset thresholds or artificial upper/lower limits are imposed by the UI.
- Added filters for token search, MC, FDV, liquidity, 24-hour volume, token age in minutes, and 24-hour percentage change.
- Added custom sorting by newest, MC, liquidity, volume, and 24-hour change, while preserving each tab's default ordering when no custom sort is selected.
- Filter settings are stored locally in the user's browser and applied to the currently loaded data; filters do not change shared feeds or provider requests.
- If a user sets a numeric filter for a metric that is missing on a token, that token is excluded for that filter because it cannot be verified against the requested condition.
- New Launches homepage polling changed from approximately 15 seconds to approximately 5 seconds while that tab is visible. Helius webhook ingestion remains event-driven; the faster poll only reduces the wait to display records already stored by the backend.
- Verification: all inline homepage JavaScript passed syntax compilation after the change. Production deployment and live browser behavior still require verification.
- Stability: no API routes or trade.html changes were made.

- Follow-up: the shared visible-tab discovery timer is now 5 seconds, so Trending and New Pairs also refresh on a 5-second timer; New Launches checks its backend every 5 seconds while selected. This is polling cadence, not a guarantee that upstream providers publish changed market data on every request.


### 2026-12-05 — Independent filters per discovery category
- Reworked Token Discovery filters so Trending, New Pairs, New Launches, Graduated, and Last Chance each maintain their own independent filter state.
- Applying or resetting filters in one category no longer changes the filter values used by another category.
- Each category's settings are saved separately in browser local storage and restored when the user returns to that tab. Existing legacy shared filter settings are migrated to Trending only.
- Reorganised the filter panel into Token, Market Cap & FDV, Liquidity & Volume, and Age & Performance groups, with responsive mobile layout.
- Reset action is explicitly scoped to the current tab.
- Verification: homepage inline JavaScript passed syntax compilation; four filter groups present; production deployment for commit `8ae7a371179b0c8033f15d84ca0f1cbe3c91e6ac` reached READY. `trade.html` blob SHA remains unchanged from the preserved baseline.

### 2026-12-05 — New Launches age precision
- Updated the homepage launch-age formatter to show seconds (`Xs ago`) for launches younger than one minute, then minutes, hours, and days as before.
- Change is display-only; it does not alter launch timestamps, webhook ingestion, database records, polling, or market feeds.
- Commit: `f6657b48c75f7bc97b378e9c8b1a002002511e14`.
- Token identity fields are sourced from Pump.fun's on-chain CreateEvent metadata; the homepage does not hard-code a `Token info` label. The UI fallback for a missing symbol is `TOKEN`.


### 2026-12-05 — New Launches card polish and image fallback repair
- New Launches now displays the token name only when its name and ticker are identical; distinct tickers remain visible beside the name.
- Separated the Pump.fun source badge from the launch age so the label no longer visually runs into the token title.
- The sort dropdown now labels its default as “Default — feed order”. This means KEXIUM keeps the category's normal feed ordering unless the user selects a custom sort.
- Fixed launch API enrichment so a missing DexScreener image cannot overwrite an image already saved from token metadata.
- Metadata image lookup retries missing images after 10 minutes rather than waiting 6 hours, allowing newly indexed metadata to appear sooner. Image availability still depends on the creator's metadata URI and image being reachable; symbol initials remain the fallback.
- Files changed: index.html, api/new-launches.js. No changes to trade.html, webhook configuration, database schema, or launch ingestion event decoding.
- Commits: homepage `af9946620e9d1bd76bf9e5dcab2bba9edba1850c`; API `649d07e1d8becadfb8e2fbaf8bddca54608d669e`.
- Validation: pending production deployment and live verification.

- Follow-up validation: homepage inline JavaScript syntax passed after a small avatar fallback expression correction (commit `524da5626b7193ba17f163fa4af7b742900c58d1`). API route syntax check: passed. Trade page SHA: `40694261701be3bf4a44b01b108b0bd7264b8a67`.

- Production verification: homepage commit `524da5626b7193ba17f163fa4af7b742900c58d1` reached Vercel `READY` and carries the `kexium-nine.vercel.app` production alias. Homepage inline JS and API route syntax checks passed. The preserved `trade.html` blob SHA is `40694261701be3bf4a44b01b108b0bd7264b8a67` (unchanged).



### 2026-12-05 — New Launches profile images and missing change display
- Investigated recent production launch records. Recent rows had valid metadata URIs but image_url remained null; some metadata URIs use the j7m.io gateway, which was not in the API's metadata-host allowlist. Other records may depend on Pump.fun's own token image index or may not have a creator-supplied image.
- Added a server-side fallback to Pump.fun's documented `frontend-api-v3.pump.fun/coins-v2/{mint}` endpoint to retrieve `image_uri`, then fall back to the launch metadata JSON. This endpoint is called only for missing images and is server-side (not from the browser).
- Added j7m.io metadata support and narrowly scoped support for Pump.fun's legacy Google Cloud Storage metadata path.
- Missing image retries are now eligible after 60 seconds (instead of 10 minutes), with a maximum of 10 retry candidates per API request to bound work. Creator metadata with no image or an unavailable image still cannot produce a real profile picture.
- New Launches now shows a neutral `0.00%` placeholder when the provider has not reported 24-hour change data. It is grey and carries a tooltip clarifying that the value is not yet reported; real provider changes remain green/red and unchanged.
- Files changed: `api/new-launches.js`, `index.html`. No changes to webhook event decoding, DB schema, Trending/New Pairs, filters, or `trade.html`.
- Verification: pending syntax checks and production deployment.



### 2026-12-05 — New Launches image recovery and pre-market token navigation
- Expanded metadata image retrieval to support the known Pump.fun metadata hosts observed in live launch records (`meta.uxento.io`, `m.rapidlaunch.io`, `j7m.io`, Filebase IPFS, and existing IPFS/Arweave gateways). The metadata parser now recognises `image`, `image_url`, `image_uri`, `imageUri`, `properties.image`, and image file entries.
- IPFS metadata requests now try multiple public gateways. Image lookup attempts are rotated by oldest metadata-check time so the first ten failing launches do not permanently starve later rows.
- Removed image retrieval from the Helius POST path. Launches are stored immediately and image enrichment happens on GET, avoiding slow metadata fetches delaying webhook acknowledgements.
- Added mint-specific GET support to `/api/new-launches?mint=<address>`, so the Trade page can retrieve the exact New Launch record.
- Clicking a newly detected token without an indexed live pool now opens a pre-market waiting screen (token name/symbol and available image, automatic retry every 15 seconds, manual retry, Discovery link, and Pump.fun link) instead of a generic “could not load live token” alert. Existing indexed-token trading logic is unchanged.
- Added short CDN caching to the New Launches GET route and removed browser cache bypass for that feed to reduce repeated function executions.
- Files changed: `api/new-launches.js`, `index.html`, `trade.html`. No changes to webhook secret, event decoder, database schema, discovery filters, or swap execution.
- Verification: pending syntax checks, production deployment, and live endpoint checks.


- Post-deployment validation found and corrected a duplicate top-level Pump.fun image helper declaration in the API ES module (the duplicate was tolerated by a sloppy-mode syntax check but prevented module initialization in Vercel's strict ES-module runtime). The pre-market fallback also now appears if GeckoTerminal itself errors while searching a mint, not only when it returns an empty list.
- Final verification: API and all three Trade page inline scripts pass syntax checks; production deployment and API smoke tests pending.


- Additional live metadata hosts found in the latest 100 launch records were added to the strict allowlist: `goshtek-metadata.bigfatmanwithhair.workers.dev`, `cdn.tokencdn.xyz`, `gg.sc`, and `api.vortexdeployer.com`. Image metadata retries are now spaced at five minutes after a failed lookup to avoid repeatedly spending function time on permanently unavailable metadata.
- Trade token selection now also checks DexScreener's `/tokens/v1/solana/{mint}` feed before falling back to GeckoTerminal. This matches the discovery API's feed and handles new tokens that have a pool in the v1 feed but are not yet returned by DexScreener's `/latest/dex/tokens/{mint}` route. The same fallback is used for live market refresh.
- Verification: strict-mode API syntax and all Trade page inline script syntax passed. Production smoke tests of the New Launches feed and mint-specific API returned HTTP 200; Trade page served the pre-market UI code. New fallback deployment pending.

- Trade's DexScreener v1 fallback now explicitly normalizes the chain identifier to `solana` when that field is omitted by the response, since the endpoint itself is Solana-scoped. Commit: `f56140afa0e0395ef22d493f55d622c7f5ebf016`. Trade inline script strict-mode syntax: passed.


### 2026-12-05 — Production verification of New Launches fixes
- Latest production deployment for commit `8bab715d1f1a0bedfb470fb09532384bbe236513` reached `READY` and carries the `kexium-nine.vercel.app` alias.
- Production `/api/new-launches?mint=...` smoke tests returned HTTP 200 and populated real image URLs for four launch records whose metadata used previously unsupported hosts: `cdn.tokencdn.xyz`, `api.vortexdeployer.com`, `gg.sc` (image hosted by replicate.delivery), and `goshtek-metadata.bigfatmanwithhair.workers.dev`.
- A real 0.00%-placeholder record (`4EJeNctzK9mj9D7GVSZZ1EBvV7dNUbiRZzKWYpCipump`) has a stored pair address but no reported 24h change or market metrics. Trade now checks the same Solana-scoped DexScreener v1 token feed used by Discovery before GeckoTerminal, then presents the pre-market waiting state rather than the previous generic alert if no pair can be loaded.
- Production Trade HTML contains both the pre-market waiting screen and the DexScreener v1 fallback. Strict-mode syntax checks passed for the API module and all Trade inline scripts.
- No schema migration, webhook secret change, filter change, Trending/New Pairs feed change, or swap execution change was made.


### 2026-12-05 — New Launches feed freshness and age display
- Increased the New Launches query from the latest 50 to the latest 100 rows so busy launch periods do not make the visible list span only a few minutes.
- New Launches age labels now update locally every second (1s, 2s, 3s...) without making an API request each second. Feed polling remains every five seconds to avoid multiplying Vercel function invocations.
- Reduced New Launches CDN cache lifetime from five seconds to two seconds while retaining the five-second client polling cadence.
- Database investigation found 1,436 launch records overall, but the newest stored launch timestamp was 2026-12-05 10:27:06 UTC; no rows were stored in the most recent ten minutes at the time of inspection. Vercel runtime logs showed recent Helius POST deliveries only through approximately 10:23 UTC. This indicates a separate interruption/stall in incoming Helius webhook delivery, not a 10-minute filter in the UI. The code changes above cannot create launches while Helius is not delivering them; webhook delivery must be checked before claiming end-to-end real-time capture is restored.
- Latest 100 database records: 44 had image URLs, with IPFS metadata accounting for most missing images. Metadata resolution and Pump.fun API fallback remain enabled; no image is fabricated when the launch metadata/provider has no usable picture.
- Verification: homepage/API script syntax and production deployment pending.
