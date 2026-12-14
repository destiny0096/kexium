# KEXIUM Raydium LaunchLab Devnet

## Scope
This branch adds the first Devnet integration layer. It does not create tokens, sign transactions, submit transactions, upload metadata, or enable Mainnet.

## Components
- `api/launchlab-devnet.js`: read-only check of the Devnet LaunchLab program and the expected WSOL GlobalConfig.
- `GET /api/launchlab-devnet`: returns the program/config addresses and decoded fee/config fields only when the account exists.
- `POST /api/token-metadata-upload`: uploads the selected logo and a Metaplex-style token metadata JSON file to public IPFS using a server-side Pinata JWT. Returns the image and metadata URIs; it does not create a token.
- `create-token.html`: optional Phantom connection (public key only) and a read-only config-check button.

## Permanent token metadata storage
- Configure `PINATA_JWT` as a secret environment variable on the Devnet Render service. Never put this JWT in browser code, GitHub, screenshots or chat.
- The upload route accepts PNG/JPG/WEBP logos up to 5 MB, uploads both the image and metadata JSON to Pinata's public IPFS network, and returns `ipfs://` identifiers plus gateway URLs.
- The browser sends only the selected image and form fields to KEXIUM. The JWT stays on the server.
- If `PINATA_JWT` is absent or invalid, the page reports that storage is not configured/authenticated; it must not claim the upload succeeded.
- A successful metadata upload is not a token launch. The returned metadata URI is a prerequisite for the later LaunchLab transaction builder.

## Safety
- Phantom connection requests account access only. No `signTransaction`, `signAllTransactions`, or `sendTransaction` calls are made.
- The endpoint uses Solana Devnet RPC and never receives a wallet secret or private key.
- Token creation and transaction submission remain disabled.
- Do not put seed phrases, private keys, or wallet JSON files in KEXIUM, Render environment variables, or GitHub.

## Test procedure
1. Open the Create Token preview deployed from `create-token-devnet`.
2. In Phantom, select Solana Devnet. Use a separate test wallet.
3. Connect Phantom; confirm KEXIUM displays only the public wallet address.
4. Select **Check Raydium Devnet**. A successful response must show a verified program ID, GlobalConfig address, quote mint and fee rate.
5. If the endpoint reports that the GlobalConfig is missing, stop. Do not substitute a guessed config address or attempt a transaction. Re-check Raydium's current Devnet deployment and available GlobalConfig accounts.

## Next implementation stage
After permanent metadata upload is verified, implement a client-side transaction builder using the pinned Raydium SDK version. Generate the mint keypair locally in the browser, build the LaunchLab transaction sequence using the uploaded metadata URI, display a fee/transaction summary, and request explicit Phantom signatures. Verify the unsigned transaction contents and all account/program IDs before enabling submission. Add tests for invalid metadata, unsupported configs, insufficient Devnet SOL, rejected signatures, RPC errors and partial multi-transaction failures.

## References
- Raydium LaunchLab code demos: https://github.com/raydium-io/raydium-docs-v1/blob/main/products/launchlab/code-demos.mdx
- Raydium API hosts: https://github.com/raydium-io/raydium-docs-v1/blob/main/sdk-api/rest-api.mdx
