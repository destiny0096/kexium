# KEXIUM Documentation

This branch contains documentation only. It is not a deployment branch.

- [Technical Build History and Architecture](BUILD_HISTORY_AND_ARCHITECTURE.md) — product architecture, confirmed stack, LaunchLab/CPMM lifecycle, KGT2 Devnet evidence and engineering lessons.
- [Source Architecture, API and Data Map](API_AND_DATA_MAP.md) — inspected server routes, handler map, discovery/lifecycle flow, observed database objects, source-observed environment-variable names and integrations.
- [Deployment and Environment Runbook](DEPLOYMENT_RUNBOOK.md) — verified Render service configuration, branch bindings, build/start commands, health checks, safe release and rollback process.
- [Operations and Acquisition Handover](OPERATIONS_AND_ACQUISITION_HANDOVER.md) — production protection rules, branch/service separation, ownership transfer and outstanding acquisition checks.
- [Mainnet Readiness Gate](MAINNET_READINESS_CHECKLIST.md) — explicit Devnet-only status and the evidence required before any mainnet launch.

## Network status — important

**KEXIUM has NOT switched to Solana Mainnet. The work documented here, including the KGT2 create/trade/graduation/CPMM lifecycle, was performed on Solana Devnet.** No mainnet launch, mainnet token creation, mainnet liquidity deployment, or mainnet trading is claimed.

Do not change RPC endpoints, cluster settings, program configuration, wallet flows, or production service settings to mainnet unless the owner explicitly authorizes a separately planned migration after the readiness gates are passed.

## Important limitations

The source/API map is a verified partial map, not a full repository-wide audit. Database schema/migrations, all environment variables, all frontend route dependencies, every handler contract and complete test results still require further inspection. Secret values are intentionally excluded.

**Production safety rule:** do not merge this branch into `create-token-devnet` or connect it to a Render service as part of publishing or reviewing these documents.
