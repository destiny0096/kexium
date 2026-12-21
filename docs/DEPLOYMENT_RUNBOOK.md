# KEXIUM — Deployment and Environment Runbook

**Inspection date:** 2026-12-21  
**Repository:** https://github.com/destiny0096/kexium  
**Hosting provider:** Render  
**Runtime:** Node.js web services

## 1. Protected production-connected service

Verified from Render service configuration:

| Setting | Value |
|---|---|
| Service | `kexium-create-token-devnet` |
| Service ID | `srv-dcfse4vb9u1s73cqbu1g` |
| Repository | `https://github.com/destiny0096/kexium` |
| Branch | `create-token-devnet` |
| Runtime | Node |
| Build command | `npm install` |
| Start command | `npm start` |
| Plan | Free |
| Region | Frankfurt |
| Instances | 1 |
| Auto deploy | Enabled, on commit |
| Health check path | Not configured in inspected service settings |
| URL | https://kexium-create-token-devnet.onrender.com |
| Render dashboard | https://dashboard.render.com/web/srv-dcfse4vb9u1s73cqbu1g |

**Protection:** do not push application changes to `create-token-devnet`, change its service settings, or trigger a production deploy as part of documentation or isolated testing. Because auto-deploy is enabled, a commit pushed to the connected branch can trigger deployment.

## 2. Isolated trade/graduation integration service

Verified from Render service configuration:

| Setting | Value |
|---|---|
| Service | `kexium-trade-graduation-integration` |
| Service ID | `srv-dcjtn9c0916s73c1ivl0` |
| Repository | `https://github.com/destiny0096/kexium` |
| Branch | `trade-graduation-integration` |
| Runtime | Node |
| Build command | `npm install` |
| Start command | `npm start` |
| Plan | Free |
| Region | Frankfurt |
| Instances | 1 |
| Auto deploy | Enabled, on commit |
| Health check path | `/healthz` |
| URL | https://kexium-trade-graduation-integration.onrender.com |
| Render dashboard | https://dashboard.render.com/web/srv-dcjtn9c0916s73c1ivl0 |

Test pages:
- Trade: https://kexium-trade-graduation-integration.onrender.com/trade.html
- KGT2 trade: https://kexium-trade-graduation-integration.onrender.com/trade.html?token=AVa4vTzmMKGzLfK9CQiPWWNjCsYzTcsFMgaoMTaT7jBx
- Create Token: https://kexium-trade-graduation-integration.onrender.com/create-token.html

## 3. Earlier isolated graduation test service

Verified service identity and branch from the available Render service listing and prior service inspection:

- Service: `kexium-graduation-test-devnet`
- Service ID: `srv-dcjq6j3ncjis73ar45cg`
- Branch: `graduation-test-devnet`
- URL: https://kexium-graduation-test-devnet.onrender.com

Its current full configuration was not re-read as part of this runbook. Confirm it in Render before relying on its plan, region, commands or environment.

## 4. Build and start procedure

The repository package scripts define:
```bash
npm install
npm test
npm start
```

- `npm install` installs the dependencies declared in `package.json`.
- `npm test` runs Node's built-in test runner.
- `npm start` launches `server.js`.

No production deployment is needed to run documentation updates. Before any code change, run tests in a local or isolated test environment and record output. The test command's existence does not establish that tests pass or that coverage is comprehensive.

## 5. Health verification

The server source registers:
- `GET /healthz` → JSON response with `ok: true` and `service: "kexium"`.

The isolated trade integration Render service is configured to use `/healthz` as its health check. The protected production-connected service currently has no health-check path configured in the Render settings snapshot inspected for this document.

A successful health response confirms that the Express process responds. It does not prove wallet connection, token creation, LaunchLab trading, graduation, CPMM trading, discovery feed freshness or database health.

## 6. Environment variables and secret handling

Source-observed variable names are documented in [Source Architecture, API and Data Map](API_AND_DATA_MAP.md). The current documentation intentionally excludes all values.

For each Render service:
1. Open the service's Environment page.
2. Record variable *names*, purpose and whether required/optional.
3. Do not copy values into GitHub, this document, tickets or chat.
4. Transfer secrets using Render's secure environment interface or an approved secret manager.
5. Rotate credentials at ownership transfer and verify the new operator can deploy.

The inspected source names include `DATABASE_URL`, `PINATA_JWT`, `J7_FEED_HOST`, `J7_REFRESH_ENCRYPTION_KEY` and `J7_REFRESH_TOKEN`. Confirm the actual configured set per service; do not assume the same variables exist in every environment.

## 7. Safe test and release procedure

1. Confirm the target branch and target Render service before editing.
2. For trading, lifecycle or wallet work, use a dedicated test branch and test Render service.
3. Never point the production service at a test branch.
4. Keep Devnet mints/pools and RPC settings isolated from production settings.
5. Run `npm test` and record the result.
6. Deploy the test branch only to its matching isolated service.
7. Verify the deployed commit, health endpoint, relevant API behavior and browser flow.
8. Verify real Devnet transaction signatures on Explorer/RPC where applicable.
9. Document known limitations and rollback instructions.
10. Obtain explicit owner approval before any merge or production deployment.

## 8. Rollback preparation

Before a production change, capture:
- Current production branch head commit SHA.
- Current live Render deployment ID.
- Current service configuration (excluding secret values).
- Database backup/snapshot and restore test if schema/data is affected.
- Last known-good application URL and smoke-test results.

If the new release fails, stop further edits and roll back to the recorded known-good deployment using Render's deployment controls. Then verify the homepage, wallet connection, Create Token flow and protected CFX route. Do not use the production CFX asset for experimental transactions.

## 9. Acquisition transfer checklist

- GitHub repository ownership, admin permissions and recovery arrangements.
- Render workspace ownership and service access.
- Service-to-branch map and deploy permissions.
- Domain registrar, DNS and certificate ownership.
- Neon project ownership, database schema, backups and restore test.
- Pinata account ownership and IPFS content continuity.
- RPC and data-provider accounts, plan limits and billing ownership.
- J7Tracker integration ownership and secure session rotation.
- Environment-variable inventory and secure secret transfer.
- Dependency inventory, licenses and update policy.
- Monitoring, alerting, logs and incident response.
- Written rollback and business continuity procedures.

## 10. Explicit non-goals of this runbook

This document does not authorize production changes. It does not assert that mainnet is ready, that the application has passed a security audit, that all providers are currently healthy, or that the entire repository has been exhaustively reviewed.
