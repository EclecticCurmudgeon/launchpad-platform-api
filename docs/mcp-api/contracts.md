# Contracts

What a caller can rely on. The per-tool inputs are in the generated
[tools.md](./tools.md). This page covers what is common to all tools.

## Transport and sessions

* **Endpoint:** `POST /mcp` (and `GET /mcp` for a session's event stream),
  MCP Streamable HTTP. Send `Accept: application/json, text/event-stream`.
* **Session:** the `initialize` request creates one; the response's
  `mcp-session-id` header must be sent on every later request. Sessions
  are in memory: after a restart (or a deploy) the old id gets
  `400 unknown_or_missing_session` on GET, and a client must initialize
  again.
* **Auth:** every request, including `initialize`, needs a token
  ([auth.md](./auth.md)).

## Response shapes

Every tool returns one text content item holding JSON (or, for a few
messages, plain text):

| Kind | Shape | Tools |
|---|---|---|
| Result | the object or list itself (`get_service_status`, `list_apps`, `get_costs`, …) | read tools |
| Job started | `{ "jobId": "…", "status": "running", "message": "… started. Follow it with get_job …" }` | `scaffold_service`, `create_environment`, `promote`, `deploy`, `update_service`, `destroy_environment`, `update_environment_settings`, `decommission_service` (when not a dry run) |
| Error | `isError: true`, text = the message | any |

## The job object (`get_job { jobId }`)

```json
{
  "id": "uuid", "kind": "create_environment", "app": "shop", "env": "qa",
  "status": "running | succeeded | failed",
  "startedAt": "ISO time", "finishedAt": "ISO time (when done)",
  "steps": [{ "at": "ISO time", "message": "dispatched create-environment.yml (https://…)" }],
  "runs": [{ "system": "github | azure-devops", "repo": "shop-infra", "workflow": "create-environment.yml", "runId": 123, "url": "https://…", "conclusion": "success" }],
  "result": { "…": "the operation's return value, on success" },
  "error": "message, on failure"
}
```

* `get_job` without `jobId` lists recent jobs (optionally for `appName`).
* `get_job_activity { jobId }` shows what the job's current pipeline run is
  doing (stages and steps, and the failing step's log tail).
* An unknown id returns `{ jobId, found: false, message }`, not an error:
  the API may have restarted, and `get_service_status` shows the outcome.
* At most 200 jobs are kept. The oldest are dropped first.

## Errors

| Cause | What the caller sees |
|---|---|
| Arguments don't match the schema | `isError`, `MCP error -32602: Input validation error: Invalid arguments for tool <name>: <what> at <field>`. Nothing ran. |
| A rule the schema can't express (bad confirmation, app not scaffolded, environment doesn't exist, ci without `force`) | `isError`, a sentence that says what to do (e.g. `To destroy shop-qa, pass confirm="shop-qa".`). Nothing ran. |
| A failure inside a long operation | the job ends `failed` with `error`. The steps say how far it got, and `runs` link to the pipeline run. |
| Not authenticated / not allowed | HTTP 401 / 403 before MCP ([auth.md](./auth.md)) |

Messages are written for the person or agent who has to act on them:
they name the thing, the rule and the fix. Internal details (stack
traces, tokens, raw backend responses) never appear.

## Rules every tool follows

* **Names.** App: `^[a-z][a-z0-9-]*$`. Environment: `^[a-z][a-z0-9]{1,7}$`,
  except `shared` (reserved: `applications/<app>/shared/` holds app-wide values).
  `<app>-<env>` is the instance name everywhere (namespace, resource
  group, URL host).
* **Destructive actions need a typed confirmation.** `decommission_service`:
  `dryRun: false` and `confirm` = the app name. `destroy_environment`:
  `confirm` = `<app>-<env>`, plus `force: true` for ci. Removing a resource
  type: `update_service` with the shorter `resources` list only marks it
  pending; a second call with `env` and `confirmRemove` deletes it (and
  its data) from that environment.
* **Re-runnable.** `scaffold_service` resumes a half-finished app.
  `create_environment` reconciles an existing environment. Decommission
  is safe to repeat. Retrying after a failure is the expected recovery.
* **Secrets are write-only.** `list_secrets` returns names and state only;
  `set_secret` takes a value and never returns it. The chat never sees
  `set_secret`.
* **Additive changes only.** New inputs are optional, new output fields are
  added, and nothing is renamed without a deprecation note. A breaking change
  needs a new tool name.
