# Architecture

```
src/
  config.ts            Loads + validates every env var once, at startup,
                        with a zod schema — fails fast with a clear error
                        rather than a confusing failure three calls deep
                        into a scaffold_service run.
  types.ts              Shared shapes (Descriptor, TerraformOutputs, ...)
                        used across the orchestrator, renderer, and tools
                        without those modules importing each other.
  orchestrator.ts        The actual scaffold_service / get_service_status
                        logic — plain async functions, no framework.
  auth/
    entraAuth.ts          Express middleware validating Entra ID bearer
                        tokens (JWKS-based, no shared secret to manage).
  github/
    client.ts             Octokit factory.
    templates.ts           Every GitHub interaction: generate-from-
                        template, commit a file, set a repo variable,
                        dispatch + poll a workflow, download an artifact.
  gitops/
    renderer.ts            The generic renderer — pure functions, no I/O.
    commit.ts               Commits the renderer's output into
                        launchpad-gitops.
  mcp/
    server.ts              Builds the McpServer and registers both tools.
    tools/
      scaffoldService.ts     Zod input schema + thin wrapper calling
                          orchestrator.scaffoldService.
      getServiceStatus.ts     Same, for the read path.
  http/
    app.ts                 Express app: health check, and /mcp wired to
                        the Streamable HTTP transport behind Entra auth.
  index.ts                Loads config, builds the app, starts listening.
```

## Why a plain async function, not a workflow engine

`scaffold_service` is a single long-running async function that awaits
each step in sequence (create repo → commit descriptor → wait for build →
create infra repo → apply → download outputs → render → commit to
GitOps). A real production version of this — at the scale the master
roadmap's Phase 3 describes — would likely want a durable workflow engine
(so a crash mid-bootstrap doesn't silently lose an in-flight request), but
that's real infrastructure this MVP doesn't need to prove the pattern
works. If `scaffold_service` throws partway through, the caller gets a
clear error naming which step failed and (via GitHub) which run to go look
at — repos already created are left in place rather than being rolled
back, since partial-failure cleanup is exactly the kind of complexity
worth deferring until the pattern is proven.

## Why the renderer has no I/O

`gitops/renderer.ts` takes a `Descriptor`, a `TerraformOutputs`, and an
image tag, and returns plain objects — no GitHub calls, no Azure calls, no
file writes. This mirrors the ArgoCD/Helm rendering target design doc's
core finding: rendering is pure data-merging, not a service that needs its
own deploy/versioning lifecycle. It also means the renderer is the
easiest thing in this repo to unit test in isolation (see `local-dev.md`).

## Why one Octokit call per GitHub operation, not a bulk/batch API

GitHub's REST API doesn't offer a bulk "create repo + set variables + commit
a file" operation — each of those is a separate authenticated call, which
is why `templates.ts` has one function per operation rather than one big
"do everything" function. `orchestrator.ts` is where those individual
calls get sequenced into the actual bootstrap flow.

## Chat panel (Phase 6)

`src/chat/` serves the portal's Chat tab at `/portal/api/*` (signed-in
portal users only). Each turn sends the stored conversation plus the new
user message to Claude (`@anthropic-ai/sdk`, `CHAT_MODEL`, default
`claude-sonnet-5`, effort `CHAT_EFFORT`) with the API's own MCP tools as
tool definitions (listed in-process, `src/chat/tools.ts`), and streams the
reply to the browser as server-sent events. Tool calls are **never run
here**: they end the turn and the browser shows them as draft forms; the
user runs or skips each, and the results are sent back as `tool_result`s
(`src/chat/turn.ts`). Conversations are append-only JSON blobs per user
(`src/chat/store.ts`, storage from `launchpad-platform-infra/cluster/chat.tf`).
Chat is off unless `ANTHROPIC_API_KEY` (Key Vault `anthropic-api-key`) and
the storage settings are present. Process page:
`launchpad-platform-infra/docs/processes/chat.md`.
