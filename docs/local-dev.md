# Local development

## Install and type-check

```bash
npm install
npm run typecheck
```

**This is the first real validation this code has had** — it was written
in a sandbox that couldn't reach `registry.npmjs.org` to install
dependencies or run `tsc`. Expect to fix a handful of type errors here;
the code was written carefully against the documented shapes of
`@modelcontextprotocol/sdk`, `@octokit/rest`, and `jose`, but "written
carefully by hand" and "actually compiled" are not the same claim, and
this README isn't going to pretend otherwise.

## Configure

```bash
cp .env.example .env
# fill in real values — see each field's comment in .env.example
```

## Run

```bash
npm run dev
# or, after `npm run build`:
npm start
```

```bash
curl http://localhost:3000/healthz
# {"status":"ok"}
```

## Call the MCP server by hand

The easiest way to exercise `/mcp` without writing a full MCP client is
the official inspector:

```bash
npx @modelcontextprotocol/inspector
```

Point it at `http://localhost:3000/mcp`, and add an `Authorization: Bearer
<token>` header using a token obtained per `docs/auth.md`'s client-
credentials example. From there you can call `scaffold_service` and
`get_service_status` interactively and see the raw JSON-RPC traffic —
useful both for debugging and for understanding what an MCP-capable agent
actually sends before wiring one up for the live demo (build order step
8).

## Unit-testing the renderer

`gitops/renderer.ts` is pure functions with no I/O, so it's the cheapest
thing in this repo to test without touching GitHub or Azure at all:

```ts
import { buildChartValues } from "../src/gitops/renderer.js";

const values = buildChartValues(
  { app: "catalog-service", resources: [], port: 8080 },
  {
    resource_group_name: "catalog-service-rg",
    namespace: "catalog-service",
    identity_client_id: "11111111-2222-3333-4444-555555555555",
    identity_principal_id: "...",
    storage_account_name: null,
    storage_primary_blob_endpoint: null,
    keyvault_name: null,
    keyvault_uri: null,
  },
  "abc1234",
  "launchpadacrxxxxxx.azurecr.io",
  "00000000-0000-0000-0000-000000000000",
);

console.assert(values.secretProviderClass.enabled === false);
```

Run it with `npm test` once you've added a few cases like this under
`src/**/*.test.ts` (the `test` script in `package.json` already globs for
that pattern via Node's built-in test runner — no extra test framework
dependency needed for something this small).
