# CLAUDE.md — launchpad-platform-api

Part of the **Launchpad** workspace (five sibling repos). Start with the canonical orientation:

* `../launchpad-platform-infra/CLAUDE.md`: rules, repo map, current state
* `../launchpad-platform-infra/docs/how-launchpad-works.md`: how the platform works end to end
* `../launchpad-platform-infra/docs/architecture/08-claude-code-handoff.md`: handoff, backlog, gotcha ledger

## This repo specifically

* Entry: `src/index.ts` → `resolveConfig()` (env + optional Key Vault) → `createApp(config)`.
* Long operations run as jobs (`src/jobs.ts`); orchestration in `src/orchestrator.ts`, `src/decommission.ts`, `src/environments.ts`.
* Commands: `npm install`, `npm run typecheck`, `npm run dev`, `npm test`. ESM (`"type":"module"`), imports use `.js` suffixes.
* `libsodium-wrappers` must be loaded via `createRequire` (its ESM entry is broken).
* `BASE_DOMAIN` is required (app URLs, ArgoCD links, chat prompt).
* Docs: `docs/README.md` (start with `docs/mcp-api/`).
