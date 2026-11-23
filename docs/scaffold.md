# Scaffold and decommission: implementation notes

What `scaffold_service` and `decommission_service` do, and how to run them, is
on the process pages in launchpad-platform-infra:
[scaffold a service](../../launchpad-platform-infra/docs/processes/scaffold-service.md) and
[decommission a service](../../launchpad-platform-infra/docs/processes/decommission-service.md).
This page is for working on the code: where things live and the GitHub/Entra
behaviour the code works around.

| Concern | Code |
|---|---|
| scaffold flow (repos, credentials, settings, first build, `ci`) | `src/orchestrator.ts` `scaffoldService` |
| repo layout (`split` / `single`) | `src/repoLayout.ts` |
| pipelines (Azure DevOps or GitHub Actions) | `src/appPipelines.ts`, [azure-devops.md](./azure-devops.md) |
| decommission | `src/decommission.ts` |
| template repos, workflow dispatch, repo secrets | `src/github/templates.ts` |
| federated credentials | `src/azure/federatedCredentials.ts` |
| one running scaffold/decommission per app | `src/jobs.ts` (`APP_WIDE`) |

Behaviour worth knowing: no automatic rollback; running `scaffold_service`
again with the same name **resumes**; every decommission step is idempotent,
so a failed run is fixed by re-running; names starting `launchpad` are
refused.

## Gotcha: repo creation from a template is asynchronous

`POST /repos/{owner}/{repo}/generate` returns as soon as the repo object
exists, before GitHub has copied the template's files. A write in that window
fails with `Reference already exists` (with a misleading docs link to the
contents API), intermittently.

Fix: `waitForRepoReady` (`src/github/templates.ts`) polls the default branch
until it exists (up to 30 s) before the first write.

## Gotcha: the Actions API lags behind a new workflow file

Even after the branch exists, Actions can take a few seconds to resolve a
workflow given by **filename**; dispatching or listing runs returns
`Not Found`. A push still triggers the workflow; only the API lags.

Fix: `dispatchWorkflowAndGetRunId` and `waitForRunMatchingCommit` retry
through 404s in that window. A 404 after that means the filename really is
wrong.

## Gotcha: the per-run `GITHUB_TOKEN` doesn't reach other repos

An app's Terraform clones modules from the private `launchpad-platform-infra`;
the per-run token only covers the app's own repo, so `terraform init` fails
with `could not read Username for 'https://github.com'`.

Fix: each GitHub-pipelines app repo gets the `launchpad-module-reader` GitHub
App's id (variable `MODULE_READER_APP_ID`) and key (secret
`MODULE_READER_PRIVATE_KEY`); the workflow mints a 1-hour installation token.
Setup: [auth.md](./auth.md#cross-repo-git-access-for-generated-infra-repos-own-terraform).
If it still fails, check the secret landed in the repo's Actions settings.

## Gotcha: a new federated credential isn't usable immediately

Creating it succeeds at once, but a login can fail with `AADSTS700213` for a
short time. `ensureFederatedCredentialForRepo` waits 60 s after creating or
updating a credential before anything triggers that repo's workflow, and the
environment pipelines retry Terraform on that error only.

## Gotcha: Graph returns 409 on concurrent credential deletes

Two credential deletes on one app within a second can return
`409 Directory_ConcurrencyViolation`. `graphRequest` retries 409, 429 and 503
with backoff.

## Gotcha: libsodium-wrappers' ESM entry point is broken

`ERR_MODULE_NOT_FOUND` for `libsodium-wrappers/dist/modules-esm/libsodium.mjs`
is a packaging bug in the library. `src/github/templates.ts` loads it with
`createRequire` (its CommonJS build). Reapply that if an upgrade brings the
error back.
