# KEXIUM — Source Architecture, API and Data Map

**Inspection date:** 2026-12-21  
**Source branch inspected:** `create-token-devnet` unless a route is explicitly marked as isolated integration  
**Repository:** https://github.com/destiny0096/kexium

> This map is source-derived from the inspected `server.js`, `package.json`, and selected API handlers. The GitHub code-search index did not provide a complete file inventory in this inspection, so this is a verified partial map, not a claim that every endpoint or data table has been enumerated.

## 1. Application entry point

The application entry point is `server.js`. It uses Express and mounts existing API-handler modules behind Express routes. The server:
- Disables the Express `x-powered-by` header.
- Enables proxy awareness with `trust proxy`.
- Parses JSON request bodies with an 8 MB limit.
- Exposes `/healthz`.
- Starts the Shrine live launch/migration stream when a database URL is configured.
- Starts the J7Tracker feed integration through its own module.
- Proxies X/Twitter-hosted images and videos through KEXIUM with host validation and timeouts.

The package scripts are:
- `npm start` → `node server.js`
- `npm test` → `node --test`

## 2. Registered HTTP routes

These routes are explicitly registered in the inspected `server.js`:

| Route | Handler / purpose | Source branch |
|---|---|---|
| `GET/POST/etc. /api/new-launches` | New-launch discovery feed | `create-token-devnet` |
| `/api/token-lifecycle` | Active / graduated token lifecycle data | `create-token-devnet` |
| `/api/setup-helius-webhook` | Helius webhook setup integration | `create-token-devnet` |
| `/api/narrative-post` | Narrative post lookup / processing | `create-token-devnet` |
| `/api/launchlab-devnet` | LaunchLab Devnet token/pool creation flow | `create-token-devnet` |
| `/api/launchlab-devnet-prepare` | LaunchLab Devnet preparation flow | `create-token-devnet` |
| `/api/launchlab-devnet-trade-prepare` | LaunchLab trade preparation | production-connected source and isolated branch variant |
| `/api/launchlab-devnet-graduation` | LaunchLab graduation status / migration handling | `create-token-devnet` |
| `/api/cpmm-devnet-trade-prepare` | Post-graduation CPMM trade preparation | `create-token-devnet` |
| `/api/launchlab-devnet-platform-prepare` | LaunchLab platform preparation | `create-token-devnet` |
| `/api/token-metadata-upload` | Upload token image and JSON metadata | `create-token-devnet` |
| `/api/token-metadata-latest` | Latest token metadata helper | `create-token-devnet` |
| `GET /api/j7-feed-status` | J7 feed connection/authentication status | `create-token-devnet` |
| `GET /api/narrative-media` | Validated proxy for `pbs.twimg.com` images | `create-token-devnet` |
| `GET /api/narrative-video` | Validated byte-range proxy for `video.twimg.com` MP4/HLS | `create-token-devnet` |
| `GET /healthz` | Render health endpoint; returns service health JSON | `create-token-devnet` |

The `app.all` wrappers preserve the existing Vercel-style handler interface while running under Express. Individual handlers may enforce their own HTTP methods, validation, rate limits and response codes.

## 3. Trading route architecture

### LaunchLab Devnet

The inspected isolated handler `api/launchlab-devnet-trade-prepare.js`:
- Connects to Solana Devnet RPC.
- Uses Raydium SDK v2 and Devnet API host configuration.
- Restricts requests to an explicit allowlist of known test mint/pool pairs.
- Verifies the on-chain pool mint pair and active funding state.
- Validates wallet public keys and BUY/SELL side.
- Parses amounts into base units using BN.js.
- Reads the LaunchLab platform configuration and current epoch.
- For SELL, checks the wallet's parsed token-account balances and uses `associatedOnly: false` when invoking the Raydium SDK SELL builder.
- Serializes a versioned transaction for wallet signing.
- Applies a per-IP preparation limit in the inspected handler.

The handler separates transaction preparation from user signing and submission. A quote or prepared transaction is not equivalent to an executed trade. The user signs and submits through Phantom.

### CPMM after graduation

The server mounts `/api/cpmm-devnet-trade-prepare` for the graduated route. The KGT2 test reported a successful post-graduation BUY and SELL through Raydium CPMM on Devnet. A full line-by-line source audit of the CPMM handler and its UI caller remains open; do not infer its complete internal behavior from the route name alone.

## 4. Discovery and lifecycle data flow

The inspected server and lifecycle handler show the following components:
- Shrine Socket.IO feed at `https://sol.shrine.trade` supplies new-token and migration events.
- Shrine metadata is fetched through `/metadata?mint=...` using a paced queue; the worker retries HTTP 429 responses after a delay.
- PumpData's `/events/since.json` feed is used for recent Pump.fun create and graduation/migration events.
- Neon Postgres stores launch records in `pump_launches`.
- Lifecycle queries distinguish active and graduated launches, and return price, market cap, liquidity, volume, launchpad and pair information where available.
- The source contains launchpad normalization for Pump.fun, Meteora DBC, Bonk, StonkFun/Raydium LaunchLab, Raydium LaunchLab, Bags, Believe, Jupiter Studio, Moonshot, Boop and Orca labels.
- Last Chance live price updates are subscribed for a bounded rolling set of recent mints and batched into database updates.

This is a description of the inspected implementation, not a guarantee that every provider is always available or every launchpad has identical data coverage.

## 5. Database objects observed in source

The inspected code directly references the following database objects:

### `pump_launches`

The lifecycle/discovery table. Observed columns include:
- `mint`, `name`, `symbol`, `description`
- `metadata_uri`, `image_url`, `created_at`, `creator`
- `source`, `launchpad_name`, `pair_address`
- `graduated_at`, `lifecycle_status`, `graduation_progress`
- `lifecycle_checked_at`, `metadata_checked_at`, `updated_at`
- `token_supply`, `token_decimals`
- `price_usd`, `market_cap_usd`, `fdv_usd`, `liquidity_usd`, `volume_24h_usd`

The server conditionally adds four columns at startup with `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`: `graduated_at`, `launchpad_name`, `token_supply`, and `token_decimals`.

### `kexium_integrations`

The J7Tracker integration stores a refresh credential encrypted at rest:
- `integration` (primary key)
- `encrypted_secret`
- `updated_at)

The J7 module uses AES-256-GCM with a 12-byte random IV and authentication tag. The encryption key is read from an environment variable; the refresh cookie is encrypted before persistence. Never put the key or refresh cookie in source control or documentation.

**Important:** This is not a complete database schema. No complete migration history, index list, foreign-key map, backup configuration or restore test was inspected. Those must be obtained from the actual Neon project and repository migrations before acquisition.

## 6. Environment variable inventory — names only

The following names are explicitly referenced in the inspected source. Their values are intentionally not included.

| Variable | Observed purpose |
|---|---|
| `DATABASE_URL` | Neon Postgres connection; required by Shrine persistence and J7 integration storage |
| `PINATA_JWT` | Authenticates token image and metadata uploads to Pinata |
| `J7_FEED_HOST` | Optional J7 feed host override; source default is `https://nyc.j7tracker.io` |
| `J7_REFRESH_ENCRYPTION_KEY` | 32-byte hex key used for AES-256-GCM encryption of J7 refresh credentials |
| `J7_REFRESH_TOKEN` | Initial J7 refresh cookie used to bootstrap the encrypted stored session |

This is a source-observed list, not a verified complete list of variables configured in Render. Before acquisition, compare it against the environment-variable *names* configured on each service. Do not export or commit secret values.

## 7. External services and integrations observed

| Provider / service | Observed use |
|---|---|
| Solana Devnet RPC | Read pool/token state and prepare Devnet transactions |
| Raydium SDK v2 / Devnet APIs | LaunchLab and CPMM quote/transaction construction |
| Neon serverless Postgres | Discovery/lifecycle persistence and encrypted integration credential storage |
| Shrine | Live launch/migration Socket.IO events, metadata and token price updates |
| PumpData | Recent Pump.fun launch and migration event feed |
| Pinata | Public IPFS image and metadata uploads |
| J7Tracker | X/Twitter post stream and authenticated session refresh |
| X media hosts | Original post image/video retrieval via KEXIUM proxy |

Helius webhook code remains mounted, but the user has previously reported that the Helius service was halted. Its current production operational status and whether any live path still depends on it must be verified before a buyer is told it is active.

## 8. Security and operational observations

- The narrative image proxy only accepts HTTPS URLs on `pbs.twimg.com`.
- The video proxy only accepts HTTPS URLs on `video.twimg.com` and MP4/M3U8 paths; it forwards byte-range requests.
- The J7 refresh secret is encrypted before database persistence.
- The inspected LaunchLab trade preparation handler uses a mint/pool allowlist and request throttling.
- API request bodies are capped at 8 MB at the Express layer.
- A complete security review is still required for every endpoint, wallet input, origin/CSRF policy, rate limit, external URL fetch, metadata upload and transaction instruction.

## 9. Outstanding source-audit tasks

- Inspect every handler and every frontend page that calls it; map request/response contracts.
- Enumerate all environment-variable names across the full source tree and compare with Render configuration.
- Inspect Neon schema, indexes, migrations, backups and restore process.
- Audit CPMM transaction preparation and post-graduation UI route selection line by line.
- Document static asset serving, frontend navigation and page-to-API dependencies.
- Run the repository test suite in a safe isolated environment and record exact results.
