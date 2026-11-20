# Errors and logging

## How a failure reaches the caller

1. **Schema:** the MCP SDK validates arguments against the tool's zod
   schema before the handler runs, and returns an `isError` result naming
   the field.
2. **Up-front checks in the handler or operation:** `validateAppName`,
   confirmations, "is this app scaffolded" (`scaffoldedAppRepos`), "does
   this environment exist". These `throw new Error("<what to do>")`. The SDK
   turns a thrown error into `isError: true` with the message as text.
3. **Inside a job:** the job body throws; `jobs.ts` marks the job `failed`
   with `error` = the message, and logs it. The caller sees that on
   `get_job`.

Write messages for the reader who has to act on them: name the object,
the rule, and the fix (`"shop" isn't scaffolded: found neither
shop-infra nor shop with infrastructure/main.tf.`). Never include tokens,
raw HTTP bodies from a backend, or stack traces.

**Backend errors.** Octokit and fetch errors carry a `status`. Operations
check for the expected ones (404 = absent) and rethrow the rest with
context. Long waits on pipelines have explicit timeouts with a message
that links to the run.

## Logging

`src/util/log.ts` writes one JSON object per line to stdout (errors to
stderr): `{ ts, level, msg, ...fields }`. In the cluster these go to the
pod's log (`kubectl logs -n launchpad-platform deploy/platform-api`).

| Event | Level | Fields |
|---|---|---|
| a refused token | warn | `reason` (never the token) |
| a portal user's tool call | info | `user`, `tool` |
| an MCP session started | info | `sessionId`, `appId` |
| each job step | info | `jobId`, `app`, `env` |
| a job succeeded / failed | info / error | `jobId`, `app`, `error` |
| commits made by the API | info | `repo`, `paths`, `commitSha` |

**Never log:** tokens, secret values (`set_secret` values, Key Vault
reads), private keys, or full request bodies. Log identifiers (app, env,
job id, run URL) instead. The platform's CI enforces the same rule for
workflows (`launchpad-platform-infra/scripts/check-log-hygiene.sh`).
