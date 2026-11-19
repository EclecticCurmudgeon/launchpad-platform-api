# Azure DevOps pipelines (evolution Phase 3, step A5)

Apps can run their operations as Azure DevOps pipelines (organization and
project `grot-launchpad`) instead of GitHub Actions; every repo stays on
GitHub. platform-api decides **per app**, on every operation:

| An app runs on | When |
|---|---|
| Azure DevOps | `AZURE_DEVOPS_ORG_URL` and `AZURE_DEVOPS_PROJECT` are set, the pipeline `<app>-create-environment` exists, and `<app>-infra/pipelines/create-environment.yaml` has the app name filled in |
| GitHub Actions | otherwise (every app until it is cut over, step A6) |

`src/appPipelines.ts` is that switch; the operations call it instead of a
system directly.

| Operation | GitHub | Azure DevOps |
|---|---|---|
| create / reconcile environment | `create-environment.yml` | `<app>-create-environment`; a new environment is provisioned first (`provision-pipelines`, `add_env`) and gets the app's `APP_LOCATION` as `location` |
| promote | `promote.yml` (or create-environment) | `<app>-promote` (or `<app>-create-environment`) |
| destroy environment | `destroy-environment.yml` | `<app>-destroy-environment` |
| environment settings | push runs `apply-settings.yml` | push, then platform-api queues `<app>-apply-settings` |
| deploy | `build-push.yml` with `commit` | `<app>-build` with `commit` |
| update_service | waits for the push's build, then any create-environment hand-off | the same, with `<app>-build` / `<app>-create-environment` runs |
| scaffold_service | `pipelines: github` | `pipelines: azure-devops`, below; without `pipelines`, `NEW_APP_PIPELINES` decides |
| decommission_service | destroys environments | destroys environments in Azure DevOps, then `provision-pipelines action=destroy` (step `delete-pipelines`) |

GitHub input names (`image_tag`) become the callers' parameter names
(`imageTag`); empty values are left out so the callers' defaults apply.

## scaffold_service into Azure DevOps

`scaffold_service` takes `pipelines: azure-devops | github` (the portal's
New app form shows it as a dropdown). Without it, `NEW_APP_PIPELINES`
decides. A resumed scaffold whose repos already have no GitHub workflows
started on Azure DevOps and stays there (asking for `github` then fails).
The job's first steps say which was used. With Azure DevOps (split layout;
in the single layout, repo `<app>`, steps 1 and 2 are one repo and one
commit that also adds `infrastructure/`, and provisioning gets
`repo_layout=single`):

1. Both repos from the templates, as before, but no federated credentials,
   repo variables or secrets (the pipelines read the `launchpad-platform`
   variable groups); only `APP_LOCATION` on `<app>-infra` if a location was
   given.
2. One commit per repo: the template's `pipelines/*.yaml` (at `TEMPLATE_REF`)
   with `replace-me-app-name` filled in, and the GitHub workflows removed.
   This comes before step 3: defining a pipeline creates the environments
   its YAML names (ledger 74).
3. `provision-pipelines` (`target=app`, `add_env=ci`): the five pipelines,
   environment `<app>-ci` with its lock, all authorizations.
4. One commit to `<app>-src` with `descriptor.yaml`. This push runs
   `<app>-build`; scaffold waits for it, since the free tier runs one job
   at a time (ledger 73).
5. `<app>-create-environment` for `ci` with that commit as the image.

In GitHub mode both repos still get the filled-in callers (no GitHub workflows
removed), so a later cut-over only provisions and removes them.

## Identity

platform-api calls Azure DevOps as `launchpad-orchestrator` with an Entra
token (workload identity in AKS, its client secret locally; no PAT). It is a
project **Reader** in the organization (`scripts/setup-azure-devops.sh`,
prerequisite P12) with **View builds**, **Queue builds** and **Edit queue build
configuration** (Azure DevOps requires it to pass runtime parameters) on the project's
pipelines (`azure-devops/platform` in launchpad-platform-infra). It dispatches
`provision-pipelines.yml` in launchpad-platform-infra with its GitHub token,
at `PLATFORM_INFRA_REF`.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `AZURE_DEVOPS_ORG_URL` | unset | e.g. `https://dev.azure.com/grot-launchpad`; unset = GitHub only |
| `AZURE_DEVOPS_PROJECT` | unset | `grot-launchpad` |
| `NEW_APP_PIPELINES` | `github` | where `scaffold_service` puts a new app when the call doesn't say (`pipelines`) |
| `PLATFORM_INFRA_REF` | `main` | ref `provision-pipelines.yml` runs at |
| `TEMPLATE_REF` | `main` | ref of the templates the callers are copied from |

In the cluster these come from the `platform-api-config` ConfigMap, set by
Terraform in launchpad-platform-infra `cluster/platform-api.tf`. The variables are
`azure_devops_org_url`, `azure_devops_project` and `new_app_pipelines` (currently
`azure-devops`). After changing one, plan and apply the cluster, then run
`kubectl rollout restart deploy/platform-api -n launchpad-platform`, because the pod
reads them at start. In the pod, platform-api signs in to Azure DevOps with
workload identity (verified 2026-11-18).

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Azure DevOps refused launchpad-orchestrator (HTTP 203)` | it isn't in the organization: run `scripts/setup-azure-devops.sh --apply` (P12) |
| HTTP 403 queuing a run | Terraform's View/Queue builds grant is missing: `provision-pipelines target=platform` |
| HTTP 500 `TF215106` "needs Edit queue build configuration" | the third permission is missing (ledger 68): `provision-pipelines target=platform` |
| HTTP 400 "Could not find /pipelines/templates/…" | the app's callers pin a platform tag older than the templates (ledger 69): pin the templates at a newer tag, then re-run |
| `... pipeline <app>-... not found` | `provision-pipelines target=app app=<app>` |
| scaffold: `templates have no pipelines/*.yaml at "main"` | the templates' `main` predates step A3; set `TEMPLATE_REF=develop` (testing) or release |
| a run waits on "needs permission" | the environment wasn't provisioned; re-run provision with `add_env` |
