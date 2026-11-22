# launchpad-platform-api

The orchestration logic and MCP server that ties every other Launchpad
repo together. This is the single entry point an MCP-capable agent (or a
human, via a manual `workflow_dispatch`-style test) calls to bootstrap a
brand-new application end to end — the thing that replaces the three
uncoordinated teams and months-long lead time described in the master
roadmap's "why now" section.

**Full documentation lives in [`docs/`](./docs/README.md).**

## What this does, in one pass (`scaffold_service`)

1. Generates `<app>-src` from `launchpad-dotnet-app-template` and
   `<app>-infra` from `launchpad-app-infra-template` via GitHub's
   generate-from-template API.
2. Writes the app's real `descriptor.yaml` into the source repo — this
   commit also triggers that repo's image build.
3. Waits for the image build to succeed.
4. Triggers the infra repo's Terraform apply (`workflow_dispatch`),
   passing the app's declared resources as input, and waits for it.
5. Downloads the apply's Terraform outputs (identity, storage, Key Vault)
   as a workflow artifact.
6. Runs the generic renderer — pure data-merging, no live Azure calls — to
   produce the shared chart's `values.yaml` for this instance.
7. Commits that `values.yaml`, a small `instance.yaml` and the
   environment's `application.yaml` into
   `launchpad-gitops/applications/<app>/<env>/`. ArgoCD's root Application
   (App-of-Apps) takes it from there.

`get_service_status` is the read path: reports what's committed for an
instance in `launchpad-gitops`, plus live ArgoCD sync/health status if
`ARGOCD_SERVER_URL`/`ARGOCD_AUTH_TOKEN` are configured.

## Stack

Node + TypeScript, Express, the official `@modelcontextprotocol/sdk`
(Streamable HTTP transport, so a remote MCP client can call this over
HTTP rather than needing a local stdio process), `@octokit/rest` for every
GitHub interaction, and `jose` for validating Entra ID bearer tokens.

## Auth

Every `/mcp` request requires a valid Entra ID bearer token (service-to-
service, client-credentials flow) from an allow-listed caller. See
[`docs/auth.md`](./docs/auth.md) — interactive user sign-in is a named,
deliberate fast-follow, not an oversight.

## Important: not compiled in the environment that generated this code

This code was written and hand-reviewed (bracket/brace balance checked
across every file) in a sandbox whose network egress does not allow
`registry.npmjs.org`, so `npm install` and `tsc` could not actually be run
against it there. **Run `npm install && npm run typecheck` yourself as the
first real validation step** — see
[`docs/local-dev.md`](./docs/local-dev.md). I'd rather say this plainly
than have you discover it the hard way.
