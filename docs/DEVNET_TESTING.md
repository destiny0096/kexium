# KEXIUM Raydium LaunchLab Devnet

## Scope
This branch provides a Devnet-only LaunchLab token-creation flow. Mainnet is not enabled. No KEXIUM service receives or stores a user's wallet seed phrase or private key.

## Components
- `api/launchlab-devnet.js`: read-only check of the Devnet LaunchLab program and WSOL GlobalConfig.
- `api/launchlab-devnet-prepare.js`: validates the wallet and Pinata metadata, builds the LaunchLab transaction sequence, and returns serialized transactions. It never submits transactions.
- `api/token-metadata-upload.js`: uploads the selected logo and token metadata JSON to public IPFS using the server-side Pinata JWT.
- `api/token-metadata-latest.js`: recovers the latest KEXIUM metadata file from the configured Pinata account for this single-owner Devnet test.
- `create-token.html`: token form, preview, wallet connection and launch controls.
- `create-token-storage.js`: IPFS upload UX and session-scoped persistence of public metadata URIs.
- `create-token-launch.js`: obtains a prepared transaction sequence and asks Phantom to sign and submit each transaction sequentially.

## Permanent token metadata storage
- Configure `PINATA_JWT` as a secret environment variable on the Devnet Render service. Never put this JWT in browser code, GitHub, screenshots or chat.
- The upload route accepts PNG/JPG/WEBP logos up to 5 MB, uploads both the image and a Metaplex-style metadata JSON file to Pinata public IPFS, and returns the image and metadata URIs.
- The browser sends only the selected image and form fields to KEXIUM. The JWT stays on the server.
- A successful metadata upload is not a token launch. The returned metadata URI is used in the LaunchLab initialization transaction.
- The metadata recovery endpoint selects the newest KEXIUM metadata file in the configured Pinata account. This is only suitable for the current single-owner Devnet test. Before multi-user production, replace this with per-user/per-launch upload IDs and authorization so one user's metadata can never be selected for another user.

## KEXIUM Devnet PlatformConfig
- Raydium permits one PlatformConfig per platform-admin wallet on a cluster. Its PDA is derived from the LaunchLab program and the admin wallet. The wallet used during this Devnet test becomes the admin and fee-wallet authority for this Devnet configuration.
- The admin and fee-wallet addresses are the connected Phantom public key. The platform lock-NFT wallet and Token-2022 transfer-fee authority are also set to that wallet. The vesting wallet is the default public key.
- Devnet test economics are deliberately set to zero: platform trade fee = 0, creator fee = 0, and migration LP split = 0% platform / 0% creator / 100% burn. This avoids collecting fees or allocating migrated LP to the test platform. Do not copy these test economics into a production launch without a separate decision.
- The configured CPMM account is verified against the Raydium Devnet CPMM program before a setup transaction is prepared. If the expected account is absent or owned by another program, no transaction is returned.
- The PlatformConfig creation transaction is separate from token creation. The user reviews it in Phantom and must approve it. No server endpoint signs or submits it.
- Raydium supports rotating the fee wallet and other platform authorities through its admin update path. Record the admin wallet, fee wallet, PlatformConfig PDA, and update procedure in the buyer handover. Do not share wallet secrets.

## Devnet transaction flow
1. The browser confirms Phantom is connected and reads the public wallet address.
2. The user prepares and separately approves the KEXIUM Devnet PlatformConfig transaction if the wallet does not already have one.
3. The server validates the wallet address and public Pinata metadata URL, checks the Devnet GlobalConfig and wallet-derived KEXIUM PlatformConfig, and reads the wallet's Devnet SOL balance.
3. The server creates an ephemeral mint keypair in memory, builds the LaunchLab transaction sequence with the pinned Raydium SDK, and partially signs only the mint-keypair signer slots.
4. The server returns base64 serialized transactions and the mint/pool addresses. The ephemeral mint secret key is never returned or persisted.
5. The browser deserializes each VersionedTransaction, checks its blockhash, requests the user's Phantom signature, submits it to Solana Devnet, and waits for confirmation before moving to the next transaction.
6. The launch is create-only. No initial buy is included. The user can make a separate buy later after inspecting the launched token.

The preparation endpoint is rate-limited and does not send transactions. The browser sends transactions only after the user explicitly presses **Approve & Create Token** and approves each prompt in Phantom. If a multi-transaction sequence partially succeeds and then fails, stop and inspect the confirmed transaction(s) before attempting any new launch.

## Safety
- Phantom is the only signer for the user's wallet. KEXIUM requests transaction signatures only after the user presses the approval button.
- No wallet secret, seed phrase, or private key is requested, transmitted, logged, or stored.
- The server-generated mint keypair is ephemeral and used only to sign the new mint's required transaction signer slot(s).
- All endpoints in this flow are hard-coded to Solana Devnet. Do not enable Mainnet by changing a browser-supplied parameter.
- Devnet SOL has no real-world value. Mainnet launch fees, rent and economic settings must be reviewed separately before any production release.
- The exact wallet debit can include network fees and account rent. The Phantom confirmation screen is the final amount the user must review.

## Test procedure
1. Open the Devnet Create Token page and connect Phantom to Solana Devnet.
2. Run the read-only Raydium Devnet config check.
3. Confirm the saved token name/symbol match the recovered IPFS metadata.
4. Press **Prepare Devnet Launch**. This only builds transactions and displays the mint/pool addresses; it does not sign or submit.
5. Review the summary. Press **Approve & Create Token** only when the details are correct.
6. Approve each transaction in Phantom. Wait for each transaction to confirm before the next approval.
7. Verify the mint and transaction signatures on Solana Explorer with the Devnet cluster selected.

## SDK and licensing
- Raydium SDK is pinned to `@raydium-io/raydium-sdk-v2@0.2.88-alpha`. Raydium's current LaunchLab documentation says to use this version or later before the 2026-12-21 fee-vault migration. Recheck Raydium's current docs before production deployment.
- The npm package declares GPL-3.0. This is a material third-party licensing item for KEXIUM's planned acquisition. Keep it recorded in the buyer handover and obtain qualified legal review of the intended distribution/licensing model before selling or distributing a proprietary build. Do not claim KEXIUM is free of copyleft obligations.

## References
- Raydium LaunchLab code demos: https://docs.raydium.io/products/launchlab/code-demos
- Raydium SDK package: https://www.npmjs.com/package/@raydium-io/raydium-sdk-v2
- Pinata Files API: https://docs.pinata.cloud/api-reference/endpoint/list-files
