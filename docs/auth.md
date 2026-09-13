# Entra ID auth

Service-to-service only in the MVP: a caller (an MCP-capable agent) gets a
bearer token directly from Entra ID using its own app registration's
credentials (client-credentials flow), and presents it to this API. This
API never handles a credential itself — only validates a token someone
else already obtained.

## One-time Entra ID setup

1. **Register an app for this API** (the resource/audience):
   ```bash
   az ad app create --display-name "launchpad-platform-api" \
     --identifier-uris "api://launchpad-platform-api"
   ```
   Use its `identifierUris` value as `PLATFORM_API_AUDIENCE`.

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

## Deferred, not forgotten: interactive user sign-in

Once the service-to-service path is proven, the fast-follow is an OAuth2
authorization-code (or device-code, for a CLI-style agent) flow so a
human operator's own Entra identity — not a shared app credential —
authorizes each bootstrap request. That's a genuinely different auth flow
(3-legged, not 2-legged), not a small tweak to `entraAuth.ts`, which is why
it's scoped out of the MVP rather than half-built here.
