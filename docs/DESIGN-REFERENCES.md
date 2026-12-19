# KEXIUM Design References

**Status:** Design reference archive — separate from implementation and technical build records.  
**Branch:** `create-token-devnet`

This document records the original KEXIUM visual direction so the design decisions remain available in the repository. The original high-resolution mockup images remain preserved in the ChatGPT Library; this file captures their structure and design intent in Git.

## 1. Core visual system

- Dark, near-black / charcoal interface.
- Purple is the primary KEXIUM brand and action colour.
- Green is reserved for positive market movement, live status, and progress.
- Cyan may be used sparingly for secondary highlights.
- Rounded panels and cards, subtle neon glow, crisp high-contrast typography.
- Dashboard-first navigation: users should reach key tools without scrolling through a long landing page.
- Responsive desktop and mobile layouts.
- Clear separation between navigation, market data, token research, and trading actions.

## 2. Main KEXIUM dashboard

**Reference:** KEXIUM Neon Crypto Dashboard; KEXIUM Neon Solana Trading Dashboard.

### Navigation
- Home
- Discover
- Create Token
- Trade
- Live Trading
- Auto Trading
- Portfolio
- Wallet Tracker
- Callouts / Social
- Top Traders
- KEXIUM AI
- Watchlist and Alerts
- Profile and Settings

### Dashboard content
- Global token / wallet / pair search.
- Wallet connection control.
- Quick-access cards for Discover, Trade, Create Token, Portfolio, and Wallet Tracker.
- Market overview with SOL price, market cap, 24-hour volume, and active traders.
- Market trend / sentiment summary.
- Trending tokens and new launches.
- Top traders, social activity, and recent market activity.

### Design intent
The dashboard is a control centre, not a long marketing page. Important actions and live information should be visible in a compact, well-spaced grid.

## 3. Discovery and Last Chance

**Reference:** Narrative Token Discovery Dashboard.

### Discovery navigation / sections
- Trending
- New Pairs
- New Launches
- Graduated
- Last Chance

### Token list
Each row should make it easy to identify and open a token, with:
- Token image, name, and ticker.
- Market cap, volume, and relevant price movement.
- Graduation / bonding-curve progress where applicable.
- Clear selection state and live-update indication.
- Direct actions to open the token or continue to trading.

### Token detail layout
- Token identity and contract address.
- Key metrics: price, market cap, liquidity, 24-hour volume, holders, and graduation progress.
- Tabs for Overview, Narrative, Holders, Trades, Chart, and About.
- Main content area for token information and narrative.
- Right-side information panels for price chart, holder growth, top holders, and token metadata.

### Design intent
The discovery list and selected-token detail should work together in a dense but readable research workspace. The reference's example figures and token names are mockup content, not live market data.

## 4. Narrative analytics page

**Reference:** KEXIUM Narrative Analytics Dashboard.

### Header and metrics
- Token avatar, name, ticker, and contract copy action.
- Tags for token stage / trend status.
- Trade action.
- Price, market cap, liquidity, 24-hour volume, holders, and graduation progress.

### Narrative workspace
- Narrative overview and AI-updated timestamp.
- Summary of the token's story and community positioning.
- Narrative strength and stage.
- Mindshare rank and acceleration.
- Reasons the narrative matters.
- Key themes and recent relevant mentions.

### Supporting panels
- Price chart with timeframe controls.
- Holder-growth chart.
- Top holders.
- Token information: mint, creation time, launchpad, bonding-curve progress, decimals, supply, and token program.
- Social links.

### Design intent
Narrative analytics should be tied to the selected token and relevant token-related posts, rather than becoming a generic feed of unrelated social posts.

## 5. Design status and implementation boundary

These references define intended visual direction; they do not prove that every pictured feature is implemented or operational. Example prices, balances, token names, trader counts, and charts shown in mockups are illustrative only.

The Create Token and Discovery implementation records will be maintained in their own stage documents. The overall Trade page is still in progress and is intentionally **not documented here**. Its final technical and product documentation will be created only after the user confirms the page is complete.

## 6. Original visual assets

The source mockups are retained separately in the ChatGPT Library under these names:

- KEXIUM Neon Crypto Dashboard.png
- KEXIUM Neon Solana Trading Dashboard.png
- Narrative Token Discovery Dashboard.png
- KEXIUM Narrative Analytics Dashboard.png

This Git document is the durable design brief. The mockup images remain the visual source references until they are added as binary repository assets in a later asset commit.
