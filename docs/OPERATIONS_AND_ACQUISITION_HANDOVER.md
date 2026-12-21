# KEXIUM — Operations, Change Control and Acquisition Handover

**Last updated:** 2026-12-21  
**Documentation branch:** `docs/kexium-build-handover`

## 1. Non-negotiable production protection

**Do not break the working KEXIUM platform.**

The following are protected unless the owner explicitly authorizes a specific change:
- Production-connected Git branch: `create-token-devnet`
- Render service: `kexium-create-token-devnet`
- Production URL: https://kexium-create-token-devnet.onrender.com
- Production Trade URL: https://kexium-create-token-devnet.onrender.com/trade.html
- Existing CFX Devnet mint: `C77hP7HRRnYwgYYi36mcia89ZWJCs4WsiuGtStG9kBdE`
- Existing CFX LaunchLab pool: `B58Tp7EhSZHV4ANubh5ZqgxtBsQauhu577ZD7R1SMpiB`

### Never do these without explicit approval

- Do not merge `trade-graduation-integration` into `create-token-devnet`.
- Do not change the production Render service's connected branch.
- Do not redeploy production as part of a test or documentation task.
- Do not edit production environment variables, secrets, domains, start/build commands or health checks casually.
- Do not replace the existing CFX mint/pool configuration with KGT/KGT2 test values.
- Do not run migrations or destructive database operations against production without a verified backup and explicit approval.
- Do not expose seed phrases, private keys, JWTs, RPC credentials or other secrets in Git, chat, logs or buyer-facing documents.

## 2. Safe branch and service separation

| Environment | Branch | Render service | Rule |
|---|---|---|---|
| Production-connected KEXIUM | `create-token-devnet` | `kexium-create-token-devnet` | Protected; no casual changes |
| Graduation test | `graduation-test-devnet` | `kexium-graduation-test-devnet` | Test only |
| Trade/graduation integration | `trade-graduation-integration` | `kexium-trade-graduation-integration` | Test only |
| Documentation | `docs/kexium-build-handover` | None | Documentation only; never connect to a service |

The documentation branch was created from the production-connected branch so the documents can be reviewed without changing the application source. It must remain disconnected from Render deployment configuration. Do not merge this branch into the production branch merely to publish the documentation.

## 3. Known Devnet test assets

### Existing CFX test

- Mint: `C77hP7HRRnYwgYYi36mcia89ZWJCs4WsiuGtStG9kBdE`
- LaunchLab pool: `B58Tp7EhSZHV4ANubh5ZqgxtBsQauhu577ZD7R1SMpiB`

### KGT2 graduation test

- Mint: `AVa4vTzmMKGzLfK9CQiPWWNjCsYzTcsFMgaoMTaT7jBx`
- LaunchLab pool: `EW5SETa4HdNRt52sFFtH5eFid38WgrrZbumi9A4B5LNb`
- CPMM pool: `532qtCuPdzWFChx4M2Sa81oq3VbJEyLw9Y8So335jH9i`
- Test funding target: 0.01 SOL
- Network: Solana Devnet

Never substitute these Devnet addresses into production configuration.

## 4. Safe change procedure

For any future code change:

1. **Identify the target.** Confirm repository, branch, Render service and whether the task is production or test-only.
2. **Start isolated.** Create a dedicated test branch from a known-good commit and use a separate test service.
3. **Read before editing.** Inspect the existing handler, caller, UI and tests. Avoid broad replacements.
4. **Keep scope narrow.** Change only the files required for the task.
5. **Test the exact behavior.** Run automated tests and a real Devnet test where appropriate.
6. **Verify the deployed commit.** Confirm the test service is running the intended commit and inspect logs/health.
7. **Regression-check protected flows.** Verify the existing working CFX flow has not been changed. Do not use production transactions as a test.
8. **Record evidence.** Save commit SHA, deployment ID, test inputs, transaction signatures, Explorer links and known limitations.
9. **Review before promotion.** Explain the exact diff, risk, rollback and expected outcome. Obtain owner approval before merging or deploying to production.

## 5. Rollback expectations

Before any production release, record:
- Last known-good production commit SHA.
- Current Render deployment ID.
- Current service settings and health endpoint.
- Database backup/snapshot status, if a database change is involved.
- Exact rollback method and person authorized to execute it.

If a deployment causes an issue:
1. Stop further changes.
2. Do not attempt multiple speculative fixes in production.
3. Roll back to the last known-good deployment/commit using the approved Render procedure.
4. Verify the production homepage, wallet connection and protected CFX flow.
5. Record the incident and root cause before retrying in an isolated branch.

## 6. Secrets and ownership transfer

The acquisition handover must transfer control securely, not disclose secrets in documentation.

Transfer checklist:
- GitHub repository ownership/admin access.
- Render workspace ownership and service access.
- Domain registrar and DNS ownership, if/when a final domain is attached.
- Database owner/admin access, backups and restore instructions.
- RPC/provider accounts and billing ownership, if used.
- Metadata/image storage account ownership.
- Wallet/program authority documentation and key custody arrangements, where applicable.
- Environment variable inventory (names, purpose, service, rotation instructions), with values transferred through a secure secret manager or provider UI.
- Third-party integration inventory, license terms and account dependencies.
- Deployment, rollback, monitoring and incident runbooks.

Never commit credentials or paste them into this handover. Rotate credentials after a change of control and remove former operators' access according to an agreed transition plan.

## 7. Operational unknowns to close before acquisition

The following need a source/configuration audit before this document can be called a complete technical handover:
- Full list of Render services, IDs, regions, deploy branches, build/start commands and health checks.
- Complete environment variable names and which services consume them.
- Database provider, schema, migration process, backup schedule and restore test.
- Full API endpoint and frontend route inventory.
- All market-data, launchpad, wallet, metadata and social-data providers, with current status and fallbacks.
- Domain and DNS status.
- Monitoring, alerting, log retention and incident ownership.
- License and open-source dependency review.
- Independent on-chain verification of all listed test signatures.
- Security review of transaction construction, wallet input validation, API rate limits and authorization boundaries.

## 8. Current status statement

**Network status: DEVNET ONLY — KEXIUM has NOT switched to Solana Mainnet.** The KGT2 lifecycle and all signatures listed in this handover are Devnet evidence. There has been no authorized mainnet migration, no mainnet token launch, and no mainnet trading claim. Keep the platform on its current Devnet configuration until the owner explicitly approves a separately tested migration.

See [Mainnet Readiness Gate](MAINNET_READINESS_CHECKLIST.md) for required pre-launch checks.


As of the date above, the KGT2 Devnet test was reported by the user as successful through:
- LaunchLab BUY and SELL.
- Funding completion and graduation.
- CPMM route recognition.
- Post-graduation CPMM BUY and SELL.

This is evidence of a successful Devnet test cycle, not proof of mainnet readiness, production security, audited code, or guaranteed operation under load.

**Operating principle:** preserve the known-good production system, prove changes in isolation, and promote only after review and explicit approval.
