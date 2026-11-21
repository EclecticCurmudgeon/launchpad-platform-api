# `scaffold_service`, step by step

> **Current flow (platform v0.10.0):** `src/orchestrator.ts` `scaffoldService`
> and launchpad-platform-infra `docs/processes/scaffold-service.md`. An app
> has a **repo layout** (`repoLayout`: `split` = `<app>-src` + `<app>-infra`,
> `single` = one repo `<app>` with `infrastructure/`; `src/repoLayout.ts`,
> `docs/processes/app-repo-layout.md`) and **pipelines** (`pipelines`:
> Azure DevOps or GitHub Actions; [azure-devops.md](./azure-devops.md)). The
> step table below describes the original GitHub-only flow and is kept for
> its failure notes; the gotchas further down still apply.


## What each step does, and what happens if it fails

| # | Step | On failure |
|---|---|---|
| 1 | Create `<app>-src` from `launchpad-dotnet-app-template` | Throws immediately — nothing else has happened yet. |
| 2 | Set `<app>-src`'s repo variables (`ACR_NAME`, Azure IDs) | Throws — the repo exists but its build workflow can't run yet; safe to retry the whole call after fixing the underlying issue (e.g. a GitHub API rate limit). |
| 3 | Commit real `descriptor.yaml` into `<app>-src` | This commit is also what triggers the image build (a real push to `main`). |
| 4 | Wait for that build to complete | Throws with the run URL if it fails — check the Actions log in `<app>-src` directly; a broken Dockerfile or missing ACR permission are the two most common causes. |
| 5 | Create `<app>-infra` from `launchpad-app-infra-template` | Throws — the source repo and image already exist and are left in place. |
| 6 | Set `<app>-infra`'s repo variables | Same as step 2. |
| 7 | Dispatch `plan-apply.yml` with `apply: true` | Throws — check `<app>-infra`'s Actions tab; a Terraform error here is the single most likely failure point end to end (see that repo's `docs/identity.md` troubleshooting section). |
| 8 | Wait for the apply to complete | Same as step 7. |
| 9 | Download the `tf-outputs` artifact | Throws if the workflow didn't upload it — almost always means the workflow file in `<app>-infra` is out of date relative to what this API expects (see that repo's recent `docs/workflow.md` addition). |
| 10 | Render `values.yaml` + `instance.yaml` | Pure function — effectively can't fail unless the Terraform outputs are malformed. |
| 11 | Commit both files into `launchpad-gitops` | Throws — everything up to this point has already happened; re-running `scaffold_service` for the same app name at this point would try to recreate repos that already exist and fail at step 1. See "Retrying a failed run" below. |

There's no automatic rollback — a partially-bootstrapped app (repos exist,
Terraform hasn't run yet, say) is left exactly as far as it got. This is a
deliberate MVP simplification (see `architecture.md`), not an oversight.

## Retrying a failed run

Because steps 1 and 5 fail if the target repo already exists,
`scaffold_service` isn't safely re-runnable end-to-end for an app name
that's already partially bootstrapped. For the MVP, the practical recovery
path is: delete the partially-created repo(s) for that app name and run
`scaffold_service` again from scratch, rather than trying to resume from
the point of failure. Building real idempotency here (detect what already
exists, skip completed steps) is a reasonable Phase 3-adjacent
enhancement once this pattern is proven, not something worth the
complexity for a two-instance demo.

## Testing without an MCP client

The MCP endpoint is plain Streamable HTTP — you can drive it with `curl`
for testing before wiring up an actual MCP-capable agent. See
`local-dev.md` for a full worked example using the MCP Inspector, which is
easier than hand-rolling the JSON-RPC framing yourself.

## Decommissioning: `decommission_service`

The reverse of `scaffold_service` (`src/decommission.ts`). Inputs: `appName`,
`dryRun` (default `true`), `confirm` (must equal `appName` when `dryRun` is
false). It discovers what exists, then runs, in order, skipping anything
already gone:

1. Remove `applications/<app>/` from the GitOps repo (each environment's
   destroy removes its folder). The root Application (App-of-Apps) prunes
   the instance's Application; its `resources-finalizer` prunes the workloads.
2. Dispatch `<app>-infra`'s `plan-apply.yml` with `destroy=true` and wait
   (Terraform destroys everything in the app's state, so `enabled_resources`
   is passed empty).
3. Delete the two federated credentials on `launchpad-app-workflows`, by
   their deterministic names only.
4. Delete `<app>-infra`, then `<app>-src`.

The repo and credential of step 2 have to outlive it, hence the order.
Safety: names starting `launchpad` are refused; a `<app>-src` without a
matching `descriptor.yaml`, or an `<app>-infra` without `plan-apply.yml`,
blocks the whole run (not made by `scaffold_service`); an infra repo whose
workflow lacks the `destroy` input blocks it too, with instructions. Because
every step is idempotent, a failed run is fixed by re-running.

Verified 2026-10-29 on `inventory-service`: the destroy with empty
`enabled_resources` removed the whole resource group and purged the vault
(name reusable). The first run failed at step 3 with Graph's transient `409
Directory_ConcurrencyViolation` (two credential deletes on one app within a
second); `graphRequest` now retries that (and 429/503) with backoff, and the
re-run finished only the remaining steps.

Deliberately left behind: ACR images (no ACR credentials here), the emptied
`<app>.tfstate` blob (a re-scaffold of the same name reuses it), and the
empty namespace (ArgoCD's `CreateNamespace` never deletes namespaces).

## Gotcha: repo creation from a template is asynchronous

`POST /repos/{owner}/{repo}/generate` (what step 1 and step 5 call under
the hood) returns as soon as the repo *object* exists — it does not wait
for GitHub to finish copying the template's files and creating the
initial commit/branch, which happens in a background job a short time
later. Writing to the repo immediately after creation (step 1's
`descriptor.yaml` commit, in particular) can land inside that window and
collide with GitHub's own generation job, surfacing as:

```
Reference already exists - https://docs.github.com/rest/repos/contents#create-or-update-file-contents
```

This looks like a request/permissions problem because of which endpoint's
docs link gets attached to the error, but it isn't one — it's a timing
race, and it's intermittent (won't reproduce every time, which makes it
worse to debug live).

Fixed by `waitForRepoReady` in `src/github/templates.ts`: after creating a
repo from a template, poll `GET /repos/{owner}/{repo}/branches/{branch}`
until it stops 404ing (up to 30s) before doing anything else with the
repo. Both call sites in `orchestrator.ts` (source repo, infra repo) wait
on this before their first write.

If you hit this anyway (timeout exceeded, or an older build of this repo
without the fix): the run has already created the repo per the "no
automatic rollback" note above. Delete the partially-created repo for
that app name and retry the whole `scaffold_service` call — see
"Retrying a failed run" above.

## Gotcha: Actions API lags behind a freshly-created workflow file

A deeper layer of the same asynchrony as above: even once `waitForRepoReady`
confirms the branch exists, GitHub Actions itself can take a few more
seconds after repo creation before it will resolve a `workflow_id` given
as a **filename** (`build-push.yml`, `plan-apply.yml`) — the file is
already committed and present, but querying or dispatching it by name
returns:

```
Not Found - https://docs.github.com/rest/actions/workflow-runs#list-workflow-runs-for-a-workflow
```

(or the equivalent for `create-workflow-dispatch`) until Actions catches
up. This does not mean the workflow is missing or misnamed — the trigger
engine itself isn't affected by this lag (a push still runs the workflow
once Actions has it), only the query/dispatch-by-filename API surface is.

Both places this API is called retry through a 404 in this window instead
of failing on the first attempt: `dispatchWorkflowAndGetRunId`'s call to
`createWorkflowDispatch` (`src/github/templates.ts`), and
`waitForRunMatchingCommit`'s call to `listWorkflowRuns`
(`src/orchestrator.ts`). If you see this error on a build newer than this
fix, something else is wrong — check the workflow file's name in the
template actually matches what `orchestrator.ts` references
(`build-push.yml` / `plan-apply.yml`).

## Gotcha: the per-run GITHUB_TOKEN doesn't reach other repos

Step 7's `plan-apply.yml` run can fail at `terraform init` with:

```
fatal: could not read Username for 'https://github.com': No such device or address
```

This is `launchpad-app-infra-template`'s Terraform trying to `git clone`
the shared `storage`/`keyvault` modules out of `launchpad-platform-infra`
— a different, private repo from `<app>-infra` itself. GitHub Actions'
automatic per-run `GITHUB_TOKEN` is scoped only to the repo the workflow
is running in, so it can't authenticate that clone, private-repo-owned-by-
the-same-account or not.

Fixed by giving every generated `<app>-infra` repo the
`launchpad-module-reader` GitHub App's id (`MODULE_READER_APP_ID` variable)
and private key (`MODULE_READER_PRIVATE_KEY` secret, via `setRepoSecret`)
before dispatching `plan-apply.yml`; the workflow mints a short-lived
installation token from them. One-time setup: `docs/auth.md`'s "Cross-repo
git access for generated infra repos' own Terraform" section. (Until
2026-10-29 this was a fine-grained PAT, `PLATFORM_INFRA_READ_TOKEN`, which
expired.) If you hit this on a run *after* that's configured, check the
failing repo's Settings → Secrets and variables → Actions to confirm the
secret actually landed (an encryption/upload bug would fail silently from
Terraform's point of view — it'd just see a missing/wrong credential).

## Gotcha: a new federated credential isn't usable immediately

Creating the credential succeeds at once, but a GitHub OIDC login against
it can still fail with `AADSTS700213: No matching federated identity
record found` for a short time, even when the presented subject matches
the credential exactly. Seen live: credential created, `build-push.yml`'s
login failed 15 seconds later. `ensureFederatedCredentialForRepo` therefore
waits 60 s after creating or updating a credential, before anything
triggers that repo's workflow. Adds about 2 minutes per scaffold (one wait
for `-src`, one for `-infra`).

## Gotcha: libsodium-wrappers' ESM build is broken under plain Node

If you see `ERR_MODULE_NOT_FOUND` for
`libsodium-wrappers/dist/modules-esm/libsodium.mjs` when starting the
server, that's a packaging bug in `libsodium-wrappers` itself — its
published `import`-condition entry point references a companion file that
Node's native ESM resolver can't actually find, independent of anything in
this repo's own setup. `src/github/templates.ts` sidesteps it by loading
the package through `createRequire` (its CommonJS build, same API, no
resolution bug) instead of a normal `import`. If a future
`npm update` reintroduces this, that's the fix to reapply — not a reason
to suspect a broken local install.

## Gotcha: launchpad-app-workflows needs User Access Administrator too

Step 7's Terraform apply grants RBAC roles to the app's own managed
identity (Key Vault Secrets User, Storage Blob Data Contributor) as part
of provisioning it — that's a `Microsoft.Authorization/roleAssignments/write`
operation, which Contributor alone can't do. This is a one-time grant on
`launchpad-app-workflows` (the shared identity behind every generated
app's `plan-apply.yml`), not something scaffold_service can or should
paper over per-app. See `launchpad-app-infra-template`'s `docs/identity.md`
for the exact command — same underlying rule as the equivalent gotcha for
`launchpad-cluster-apply` in `launchpad-platform-infra`.
