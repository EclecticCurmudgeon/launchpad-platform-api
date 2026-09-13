# `scaffold_service`, step by step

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
