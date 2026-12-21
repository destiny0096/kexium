# KEXIUM — Mainnet Readiness Gate

**Status: NOT ON MAINNET.**  
**Current network: Solana Devnet for the documented token lifecycle tests.**  
**Owner approval required:** Yes — for any mainnet migration, mainnet deployment, or mainnet transaction.

## 1. Current factual position

KEXIUM has demonstrated a user-reported end-to-end test lifecycle on Solana Devnet:

- Token creation and LaunchLab pool setup.
- LaunchLab bonding-curve BUY and SELL.
- Funding target completion and graduation.
- CPMM route recognition.
- Post-graduation CPMM BUY and SELL.

The KGT2 mint, LaunchLab pool, CPMM pool and transaction signatures recorded in the build history are Devnet artifacts. They must not be represented as mainnet assets or mainnet transaction evidence.

**No mainnet switch has occurred. No mainnet token launch, liquidity deployment, or trade is claimed by this documentation.**

## 2. Mainnet migration is a separate project milestone

Do not change any cluster selector, RPC URL, program ID, wallet network expectation, transaction builder, Render environment variable, or production service configuration to Mainnet as part of ordinary testing or documentation.

A mainnet migration may begin only after:
1. The owner explicitly authorizes planning and then separately approves execution.
2. A dedicated mainnet plan identifies every affected branch, service, environment variable, program, wallet and database.
3. The exact code/configuration diff and rollback plan are reviewed.
4. A mainnet-compatible test strategy is agreed, including safe transaction amounts and funding.
5. The production-protection rules in the operations handover are followed.

An instruction to document, test, or improve Devnet functionality is not authorization to switch networks.

## 3. Required readiness checks

### Network and program configuration
- [ ] Inventory every Devnet/Mainnet cluster setting, RPC endpoint, API host and environment variable.
- [ ] Verify official Mainnet program IDs and supported Raydium program/config addresses from authoritative sources at implementation time.
- [ ] Confirm all SDK versions and APIs support the intended Mainnet flows.
- [ ] Ensure Devnet mint/pool identifiers cannot be accidentally accepted by Mainnet routes, and vice versa.
- [ ] Add explicit cluster display and server-side cluster validation to all relevant screens and endpoints.

### Wallet and transaction safety
- [ ] Verify wallet network, owner address, mint, pool and token-account ownership before preparing each transaction.
- [ ] Simulate transactions where supported and show meaningful failure reasons.
- [ ] Validate slippage, minimum received, priority fees, compute budget and transaction expiry behavior.
- [ ] Confirm KEXIUM never asks for, receives, or stores a seed phrase or private key.
- [ ] Verify users sign and submit through their own wallet; document any backend signing authority separately if one is ever introduced.
- [ ] Test insufficient SOL, missing ATA, wrong mint, wrong pool, wrong cluster, stale quote, partial fill/failure and retry behavior.

### Token launch, curve and graduation
- [ ] Verify token metadata, image hosting, decimals, supply and authority settings.
- [ ] Verify launch parameters, fee configuration, curve math and funding target against Mainnet program behavior.
- [ ] Verify graduation detection and the exact liquidity migration behavior.
- [ ] Verify the CPMM pool and token pair on-chain before enabling the post-graduation route.
- [ ] Confirm UI route transitions cannot silently fall back to a wrong pool or cluster.

### Security and operations
- [ ] Complete a source review of API authorization, validation, rate limits, abuse controls and transaction construction.
- [ ] Review dependency vulnerabilities and licenses.
- [ ] Obtain an independent security review before meaningful user funds are exposed.
- [ ] Set up monitoring, alerting, log retention and incident response.
- [ ] Verify database backups and restore procedure.
- [ ] Verify secrets are stored in the provider's secure environment and establish rotation procedures.
- [ ] Prepare and test a rollback plan that does not assume on-chain transactions can be reversed.

### Product and user readiness
- [ ] Clearly label network and token status throughout the UI.
- [ ] Publish accurate fees, risks, support and user-facing transaction explanations.
- [ ] Test the complete user journey on a dedicated pre-production environment.
- [ ] Confirm support and incident ownership before opening access to users.
- [ ] Review applicable legal, regulatory, tax and geographic obligations with qualified advisers.

## 4. Go/no-go record

Do not mark Mainnet as ready until every required check has an evidence link, reviewer and date. Any accepted exception must be documented with its risk owner and mitigation.

| Approval item | Required record |
|---|---|
| Owner authorization | Explicit written approval and date |
| Code | Reviewed commit SHA and diff |
| Infrastructure | Exact service, branch and configuration inventory |
| Program configuration | Verified Mainnet IDs and source references |
| Security | Review report and remediation status |
| Tests | Test report and transaction evidence |
| Rollback | Tested procedure and responsible operator |
| Launch decision | Named approver and go/no-go date |

## 5. Non-negotiable protection

The currently working KEXIUM production-connected service, its branch and existing CFX Devnet bonding-curve flow must remain untouched during this readiness work. Mainnet preparation belongs on a dedicated isolated branch and service. Do not merge, redeploy, or change production configuration without explicit owner approval and a verified rollback plan.

**Current decision: NO-GO for Mainnet migration. Continue Devnet work only until the owner explicitly changes this decision after the readiness gate is satisfied.**
