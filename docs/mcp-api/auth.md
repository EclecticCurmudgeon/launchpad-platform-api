# Authentication and authorization

Every request to `/mcp` and `/portal/api/*` carries an Entra ID access
token for this API. platform-api never handles a password or client
secret from a caller: it only verifies tokens that Entra issued. Setting
up the Entra apps is in [`../auth.md`](../auth.md).

## Two kinds of caller

| | Agent (`kind: "app"`) | Portal user (`kind: "user"`) |
|---|---|---|
| How it gets a token | client-credentials flow with its own app registration | signs in to the portal; oauth2-proxy forwards the delegated token |
| Where the token arrives | `Authorization: Bearer …` | `X-Forwarded-Access-Token` (or `Authorization`) |
| Token shape | no `scp` claim; `azp`/`appid` = the agent's app id | `scp` contains `Platform.Operate`; `azp` = the portal app; `oid` = the user |
| Allowed when | app id in `PLATFORM_API_ALLOWED_CLIENTS` | `azp` = `PORTAL_CLIENT_ID`, has the scope, and `oid` in `PLATFORM_API_ALLOWED_USERS` or a `groups` entry in `PLATFORM_API_ALLOWED_GROUPS` (the platform admins group) |
| Chat routes | refused (403) | allowed |

## The decision, in order

```mermaid
flowchart TD
  R[request] --> T{token in Authorization<br/>or X-Forwarded-Access-Token?}
  T -->|no| E1[401 missing_bearer_token]
  T -->|yes| V{signature from Entra's keys,<br/>issuer = this tenant v1 or v2,<br/>audience = PLATFORM_API_AUDIENCE,<br/>not expired?}
  V -->|no| E2[401 invalid_token]
  V -->|yes| K{scp claim?}
  K -->|none: app token| A{azp/appid in<br/>ALLOWED_CLIENTS?}
  K -->|present: user token| U{from the portal app,<br/>scope Platform.Operate,<br/>user or group allowed?}
  A -->|no| E3[403 caller_not_authorized]
  U -->|no| E3
  A -->|yes| OK[req.launchpadAuth = caller]
  U -->|yes| OK
```

`entraAuth.ts` does the verification (jose, Entra's JWKS endpoint for the
tenant). `authorize.ts` is a pure function of the verified claims and the
policy, so it's unit-tested without tokens. The reason for a refusal is
logged (`rejected token`, with the reason) but never returned to the
caller.

## What authorization does *not* do (yet)

Every allowed caller may call every tool. There are no per-tool roles. The
protections against mistakes are in the tools themselves: dry runs by
default (`decommission_service`), typed confirmations (`confirm` must equal
the app or `<app>-<env>`), `force` for ci, and pending removals that need
a second confirmation (`update_service`). Portal users' tool calls are
logged with their name (`portal action`).

## Tests

`src/auth/authorize.test.ts` covers the policy. `src/auth/entraAuth.test.ts`
signs real tokens with a local key (passed to the middleware as `keys`)
and checks every path above, including expired, wrong audience, wrong
tenant, unknown app, unknown user and a missing scope. See [testing.md](./testing.md).
