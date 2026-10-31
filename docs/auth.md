# Entra ID auth

Service-to-service only in the MVP: a caller (an MCP-capable agent) gets a
bearer token directly from Entra ID using its own app registration's
credentials (client-credentials flow), and presents it to this API. This
API never handles a credential itself — only validates a token someone
else already obtained.

## Where the secrets below actually come from now

Everything under "One-time Entra ID setup" below still describes the real
one-time setup — an app registration has to exist, and (for the
orchestrator app) it still needs a Graph permission admin-consented by a
human once. What changed is **how the resulting secret values get into
this app's hands**: `launchpad-platform-infra//cluster/identity.tf` now
creates the `launchpad-orchestrator` app registration and its client
secret as code, and writes the secret directly into a Key Vault — nobody
runs `az ad app credential reset` and copies a value into `.env` anymore.
Set `AZURE_KEY_VAULT_URI` (see `.env.example`) and this app fetches it
(and `GITHUB_TOKEN`/`PLATFORM_INFRA_READ_TOKEN`/`ARGOCD_AUTH_TOKEN`)
automatically at startup. Full picture, including exactly which steps are
still manual and why: `launchpad-platform-infra/docs/secrets.md`.

## One-time Entra ID setup

1. **Register an app for this API** (the resource/audience):
   ```bash
   az ad app create --display-name "launchpad-platform-api"
   ```
   A bare custom identifier URI like `api://launchpad-platform-api` is
   rejected by most tenants' default policy — it has to contain a
   verified domain, your tenant ID, or the app's own ID. Set it as a
   second step, scoped to your tenant ID:
   ```bash
   PLATFORM_API_APP_ID=$(az ad app list --display-name "launchpad-platform-api" --query "[0].appId" -o tsv)
   TENANT_ID=$(az account show --query tenantId -o tsv)
   az ad app update --id "$PLATFORM_API_APP_ID" \
     --identifier-uris "api://$TENANT_ID/launchpad-platform-api"
   ```
   Use the resolved `api://<tenant-id>/launchpad-platform-api` string as
   `PLATFORM_API_AUDIENCE` — not the bare literal shown in `.env.example`,
   which is a placeholder.

2. **Register an app for each caller** (e.g. the MCP-capable agent):
   ```bash
   az ad app create --display-name "launchpad-agent-caller"
   az ad sp create --id <the app's appId>
   az ad app credential reset --id <the app's appId>   # client secret
   ```
   Add its `appId` to `PLATFORM_API_ALLOWED_CLIENTS` (comma-separated if
   more than one caller).

3. **The caller obtains a token** (this is what the agent/caller does, not
   this API):
   ```bash
   curl -s -X POST \
     "https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/token" \
     -d "client_id=<caller-app-id>" \
     -d "client_secret=<caller-secret>" \
     -d "scope=api://launchpad-platform-api/.default" \
     -d "grant_type=client_credentials"
   ```
   The resulting `access_token` is the `Authorization: Bearer <token>`
   header sent to this API.

## What `entraAuth.ts` actually checks

- Signature, via Entra ID's published JWKS (fetched live, cached by
  `jose`'s `createRemoteJWKSet` — no key material stored anywhere in this
  repo).
- `aud` matches `PLATFORM_API_AUDIENCE`.
- `iss` matches this tenant's v1 or v2 issuer (Entra ID issues either
  depending on how the resource app was registered — both are accepted
  rather than guessing which one applies).
- The caller's client ID (`azp` on v2 tokens, `appid` on v1 tokens) is in
  `PLATFORM_API_ALLOWED_CLIENTS` — an allow-list, not just "any token this
  tenant issues," since plenty of unrelated apps in the same tenant could
  otherwise mint a technically-valid token.

A request failing any of these gets `401` (bad/missing/unverifiable token)
or `403` (verifiable token, but the caller isn't on the allow-list) — never
a silent pass-through.

## Federated credentials for generated repos (scaffold_service's own Graph auth)

Separate from everything above, which is about *callers authenticating to
this API*: `scaffold_service` also needs to add a federated credential to
`launchpad-app-workflows` (the shared identity every generated repo's
GitHub Actions workflow uses) for each new `<app>-src`/`<app>-infra` repo
it creates, so that repo's very first workflow run can log in via OIDC.

This can't be a single credential set up once, ahead of time, covering
"any future repo": Entra federated credentials require an *exact* match
against the token's `sub` claim, and Azure doesn't support a wildcard
subject like `repo:<owner>/*:...` — a literal `*` character will never
match a real token. It also can't be created before the repo exists,
because (at least on this account) GitHub's OIDC subject claim embeds the
repo's and owner's numeric IDs, not just their names — see
`launchpad-platform-infra`'s `docs/cluster.md` ("Gotcha: GitHub may
present an ID-based subject") for where that was first discovered. So
this has to run per-repo, right after that repo is created — which is
exactly what `src/azure/federatedCredentials.ts`'s
`ensureFederatedCredentialForRepo` does, called from `orchestrator.ts`
right after each `createRepoFromTemplate`.

For this API to call Microsoft Graph and manage `launchpad-app-workflows`'s
federated credentials, it needs its own outbound identity — everything
else in this file is about *validating* a token someone else already has;
this is the one place this API itself holds a credential and calls out.
That's a deliberate, narrowly-scoped exception to OIDC-everywhere: unlike
a GitHub Actions job, a long-running local process has no equivalent
issuer that can vouch for it, so a stored secret is the honest trade-off
here (see the POC's decision to accept this rather than require hosting
this API in Azure with a Managed Identity just to avoid one secret).

### One-time setup

```bash
# launchpad-app-workflows already exists (see the two template repos'
# docs/workflow.md) — this looks up its Graph OBJECT id, which is
# different from the appId/client ID already in APP_AZURE_CLIENT_ID.
APP_WORKFLOWS_OBJECT_ID=$(az ad app show --id "$APP_AZURE_CLIENT_ID" --query id -o tsv)

# Register this API's own outbound identity. Its only job is calling
# Microsoft Graph on scaffold_service's behalf.
ORCHESTRATOR_APP_ID=$(az ad app create --display-name "launchpad-orchestrator" --query appId -o tsv)
az ad sp create --id "$ORCHESTRATOR_APP_ID"
ORCHESTRATOR_SP_ID=$(az ad sp show --id "$ORCHESTRATOR_APP_ID" --query id -o tsv)

# Make it an owner of launchpad-app-workflows — this is what
# Application.ReadWrite.OwnedBy actually scopes access to (this app and
# nothing else Entra-wide, not Application.ReadWrite.All).
az ad app owner add --id "$APP_AZURE_CLIENT_ID" --owner-object-id "$ORCHESTRATOR_SP_ID"

# Grant + admin-consent Application.ReadWrite.OwnedBy — looked up by name
# via Microsoft Graph's own service principal rather than a hardcoded
# permission GUID:
GRAPH_SP_ID=$(az ad sp list --filter "appId eq '00000003-0000-0000-c000-000000000000'" --query "[0].id" -o tsv)
OWNED_BY_PERM_ID=$(az ad sp show --id "$GRAPH_SP_ID" --query "appRoles[?value=='Application.ReadWrite.OwnedBy'].id" -o tsv)
az ad app permission add --id "$ORCHESTRATOR_APP_ID" --api 00000003-0000-0000-c000-000000000000 --api-permissions "${OWNED_BY_PERM_ID}=Role"
az ad app permission admin-consent --id "$ORCHESTRATOR_APP_ID"

# The secret platform-api itself will use to call Graph:
az ad app credential reset --id "$ORCHESTRATOR_APP_ID"   # note the client secret
```

**Carry forward:** `ORCHESTRATOR_APP_ID` → `.env`'s
`ORCHESTRATOR_AZURE_CLIENT_ID`, the secret from the last command →
`ORCHESTRATOR_AZURE_CLIENT_SECRET`, `APP_WORKFLOWS_OBJECT_ID` → the
same-named `.env` variable.

## Interactive user sign-in (the portal, Phase 5)

A person signs in through **oauth2-proxy** in front of
`portal.launchpad.grot.io` (Entra authorization-code flow for the
`launchpad-portal` app; only assigned users can sign in). oauth2-proxy
forwards the user's delegated access token for this API in
`X-Forwarded-Access-Token`; `entraAuth.ts` verifies it exactly like a
bearer token (signature, issuer, audience), then `auth/authorize.ts` accepts
it only if it was issued to `PORTAL_CLIENT_ID`, carries scope
`Platform.Operate`, and the user's `oid` is in `PLATFORM_API_ALLOWED_USERS`.
Agent (client-credentials) tokens are unchanged: no scope, app id in
`PLATFORM_API_ALLOWED_CLIENTS`. Each portal tool call is logged with the
user's name. Infra side: `launchpad-platform-infra/cluster/portal.tf`;
process page: `launchpad-platform-infra/docs/processes/portal.md`.

## Cross-repo git access for generated infra repos' own Terraform

A third, unrelated auth path from the two above: every generated
`<app>-infra` repo's `plan-apply.yml` needs to `git clone`
`launchpad-platform-infra` (for the shared `storage`/`keyvault` Terraform
modules), which is a *different, private* repo from the one the workflow
is running in. The GITHUB_TOKEN GitHub Actions hands a workflow run
automatically is scoped only to that run's own repo — it can't reach any
other repo, private or not, even one owned by the same account.

**One-time setup (since 2026-10-29: a GitHub App, not a PAT):**

1. Create a GitHub App `launchpad-module-reader` on `EclecticCurmudgeon`:
   webhook inactive, Repository permissions **Contents: Read-only** only,
   installable only on this account. Note its App ID; generate a private
   key (`.pem`).
2. Install it on `launchpad-platform-infra` only.
3. Store both in the platform Key Vault as `module-reader-app-id` and
   `module-reader-private-key` (needs Key Vault Secrets Officer briefly;
   see `launchpad-platform-infra/docs/secrets.md`).

From there it's automatic: `scaffold_service` sets each generated
`<app>-infra` repo's `MODULE_READER_APP_ID` Actions variable and encrypts
the key into its `MODULE_READER_PRIVATE_KEY` Actions secret
(`setRepoSecret` in `src/github/templates.ts`), right after creating the
repo and before dispatching `plan-apply.yml`. That workflow mints a 1-hour
installation token with `actions/create-github-app-token`, and its
"Configure git for private module access" step points all `github.com` git
traffic at it for the run. The private key doesn't expire, unlike the
fine-grained PAT (`PLATFORM_INFRA_READ_TOKEN`) this replaced, which expired
mid-demo. See `launchpad-app-infra-template`'s `docs/terraform.md`.
