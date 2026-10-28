# CLAUDE.md — launchpad-platform-api

This repo is part of the **Launchpad** workspace (five sibling repos). Start with the canonical orientation:

* `../launchpad-platform-infra/CLAUDE.md` — rules, repo map, open issues
* `../launchpad-platform-infra/docs/architecture/08-claude-code-handoff.md` — full handoff
* `../launchpad-platform-infra/docs/architecture/07-requester-workflow-mcp-to-cloud.md` — how this repo fits the end-to-end flow

Key rules: commit locally, **never push** unless asked; automation first; the user's shell is fish; name exact repos/paths when asking the user to act; document gotchas in this repo's `docs/` without secrets.

## This repo specifically

* Entry: `src/index.ts` → `resolveConfig()` (env + optional Key Vault) → `createApp(config)`.
* Orchestration lives in `src/orchestrator.ts`; renderer is pure (`src/gitops/renderer.ts`) — unit-test it first.
* Commands: `npm install`, `npm run typecheck`, `npm run dev`, `npm test`. Node ≥ 20, ESM (`"type":"module"`), imports use `.js` suffixes.
* `libsodium-wrappers` must be loaded via `createRequire` (ESM entry is broken).
* Docs: `docs/{architecture,auth,local-dev,scaffold}.md`.
