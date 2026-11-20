# Architecture

platform-api is one Node.js (TypeScript, ESM) process. It serves three
things on one port:

| Path | Who calls it | What it is |
|---|---|---|
| `/mcp` | agents (client-credentials token) and the portal (signed-in user's token) | the MCP server, Streamable HTTP transport |
| `/portal/` | browsers, through oauth2-proxy | the React portal (static files) |
| `/portal/api/*` | the portal's chat tab | chat turns, streamed as server-sent events |
| `/healthz` | the kubelet | liveness, unauthenticated, no data |

Everything an app can do is an MCP tool. The portal's forms call those
same tools over `/mcp`, and the chat drafts calls to them. So there is one
implementation of every operation.

## The parts

```
src/
  index.ts               start: resolveConfig() then createApp(config).listen()
  config.ts              every setting, validated once with zod (fails fast);
                         secrets come from Key Vault when AZURE_KEY_VAULT_URI is set
  http/app.ts            Express: /healthz, /portal, chat routes, /mcp + sessions
  auth/
    entraAuth.ts         middleware: verify the Entra token (signature, issuer, audience, expiry)
    authorize.ts         pure: may this verified caller use the API?
  mcp/
    server.ts            builds the McpServer, registers every tool group
    tools/*.ts           one file per group: zod input schema + thin handler
    tools/jobResponse.ts the two response shapes (json, jobStarted)
    toolDocs.ts          generates docs/mcp-api/tools.md from the registered tools
  orchestrator.ts        scaffold_service and get_service_status
  environments.ts        create/promote/destroy environment, deploy, update_service
  decommission.ts, envSettings.ts, secrets.ts, costs.ts, appLogs.ts, activity.ts
                         the other operations, one module each
  jobs.ts                in-memory job registry for long operations
  repoLayout.ts, appPipelines.ts, naming.ts
                         rules shared by operations (which repos, which pipeline system, names)
  github/, azureDevOps/, azure/, cluster.ts, argocd.ts
                         backend clients: GitHub, Azure DevOps, Graph and Key Vault,
                         the Kubernetes API, ArgoCD
  chat/                  the portal's chat tab (Claude drafts tool calls; the user runs them)
  util/log.ts            structured JSON log lines
  testing/config.ts      a complete fake config for tests
```

**Layering rule:** a tool handler validates input (zod) and calls one
operation function. The operation holds the logic and calls backend
clients. Backend clients only talk to their system. Operations never
import from `mcp/`, so the same function serves MCP, the chat and tests.

## Request lifecycle

### A quick tool (`get_service_status`)

```mermaid
sequenceDiagram
  participant C as Agent / portal
  participant E as Express (/mcp)
  participant A as entraAuth + authorize
  participant T as StreamableHTTPServerTransport
  participant S as McpServer (tool)
  participant O as operation (orchestrator.ts)
  participant G as GitHub / ArgoCD
  C->>E: POST /mcp initialize (Bearer token)
  E->>A: verify token against Entra's keys, check caller
  A-->>E: launchpadAuth = {kind: app | user}
  E->>T: new transport + server for this session
  T-->>C: 200, mcp-session-id
  C->>E: POST /mcp tools/call (mcp-session-id)
  E->>A: verify again (every request)
  E->>T: existing session's transport
  T->>S: validate arguments against the zod schema
  S->>O: getServiceStatus(config, appName)
  O->>G: read gitops manifests, repos, live sync
  O-->>S: status object
  S-->>C: {content:[{type:"text", text: JSON}]}
```

Every request is authenticated, not just the first. The session map lives
in memory, so a restart ends sessions and clients reconnect.

### A long operation (`create_environment`)

```mermaid
sequenceDiagram
  participant C as Caller
  participant S as Tool handler
  participant J as jobs.ts
  participant O as createEnvironment steps
  participant P as GitHub Actions / Azure DevOps
  C->>S: tools/call create_environment
  S->>S: validate (zod), then cheap checks (names, app exists)
  S->>J: startJob(kind, body)
  J-->>S: job {id, status: running}
  S-->>C: {jobId, status, message} (immediately)
  J->>O: body(ctx) in the background
  O->>P: dispatch the pipeline, ctx.run(...)
  O->>O: ctx.step("...") as it goes
  P-->>O: conclusion
  O-->>J: result (or throws: job failed + error)
  C->>S: get_job {jobId} / get_job_activity
  S-->>C: steps, runs, result or error
```

Checks that can fail fast (invalid name, confirmation mismatch, app not
scaffolded) run **before** `startJob`, so the caller gets the error
directly instead of a job that fails later. Jobs are in memory (decision J1):
a restart loses the tracking but not the work, which continues in
GitHub/Azure DevOps, and `get_service_status` shows the outcome.

### A chat turn

The chat tab posts to `/portal/api/chats/:id/turn` (user tokens only). The
server sends the conversation to Claude, with the API's own MCP tools
(listed in-process, `chat/tools.ts`) as tool definitions, and streams the
reply as server-sent events. Tool calls are **never executed by the
server**. They end the turn, the browser shows each one as a prefilled
form, and the user runs it over `/mcp` with their own token. `set_secret`
is never offered to the model.

## Why it's built this way

* **Plain async functions, not a workflow engine.** An operation is
  a sequence of awaited steps. The long-running state lives in the systems
  that do the work (GitHub Actions, Azure DevOps, Terraform state, the
  gitops repo), so every operation is written to be **re-runnable**: it
  reuses what exists and continues. That makes a durable engine
  unnecessary at this scale.
* **One MCP server per session.** `createLaunchpadMcpServer` is cheap. A
  fresh server per session keeps sessions independent, and the same
  factory serves the chat's in-process client and the tests.
* **Schemas are the contract.** zod schemas both validate input and
  generate the JSON Schema agents see, and `tools.md` is generated from
  them. Descriptions are written for an agent reading them cold.
* **Backends are called as identities, not with stored keys where
  possible.** Workload identity in AKS for Azure, Graph and Azure DevOps.
  Short-lived GitHub App tokens for gitops writes and module reads.
  `GITHUB_TOKEN` (a PAT) is the one remaining long-lived secret: GitHub
  Apps can't create repos in a personal account.
