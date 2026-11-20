---
name: mcp-service
description: Build (or extend) a production-shaped MCP server over HTTP in TypeScript, with Entra ID / OIDC bearer-token auth, zod-validated tools, background jobs for long operations, a generated tool reference, and contract tests. Use when creating a new MCP service, adding tools or endpoints to one, or reviewing one against a checklist.
---

# Building an MCP service

A recipe distilled from a working platform API. It is independent of that
project: nothing here assumes Azure, GitHub or any particular domain. Copy
`templates/`, rename, and follow the steps.

## What you get

* `POST /mcp` with the MCP **Streamable HTTP** transport, one server per
  session, and every request authenticated.
* **Bearer-token auth** (any OIDC issuer; Entra ID shown), plus a pure
  authorization function you can unit-test.
* **Tools** with zod schemas that validate input and document it for
  agents.
* **Jobs** for long operations: return an id at once, poll with `get_job`.
* A **generated tool reference** (`npm run docs:tools`) that a test keeps
  current.
* **Contract and auth tests** that need no network.

## Layout (copy `templates/`)

```
package.json, tsconfig.json
src/
  index.ts                 load config, listen
  config.ts                zod-validated settings (fail fast at startup)
  http/app.ts              Express: /healthz, /mcp (+ sessions)
  auth/auth.ts             verify the token (jose), then authorize()
  auth/authorize.ts        pure: claims + policy -> caller | denied
  mcp/server.ts            createMcpServer(config): registers tool groups
  mcp/tools/example.ts     one tool group: schema + thin handler
  mcp/respond.ts           json(value), jobStarted(job)
  mcp/toolDocs.ts          renders docs/tools.md from the registered tools
  jobs.ts                  in-memory job registry
  testing/config.ts        complete fake config for tests
  mcp/server.test.ts       contract tests (in-process MCP client)
  auth/auth.test.ts        auth tests (locally signed tokens)
scripts/gen-tool-docs.ts   npm run docs:tools
```

Install: `npm install @modelcontextprotocol/sdk express zod jose` and
`npm install -D typescript tsx @types/express @types/node`. Node ≥ 20, ESM
(`"type": "module"`), and imports end in `.js`.

## Steps

1. **Config first.** Put every setting in the zod schema in `config.ts`,
   with defaults where safe. `loadConfig(env)` takes the environment as a
   parameter, so tests pass a fake one (`testing/config.ts`). Secrets come
   from the environment or a secret store, never from files in the repo.
2. **Auth.** Set `AUTH_ISSUER`, `AUTH_AUDIENCE`, `AUTH_JWKS_URL` and the
   allow-lists. `auth.ts` verifies signature, issuer, audience and expiry
   with jose. `authorize.ts` decides from the verified claims (see
   *Authorization patterns*). Errors: 401 `missing_bearer_token` /
   `invalid_token`, 403 `caller_not_authorized`. Log the reason; don't
   return it.
3. **Operations before tools.** Write each operation as a plain async
   function `(config, input) => result` in its own module, with no MCP
   imports. Validate business rules there and `throw new Error("<what to
   do>")` on violations.
4. **Tools.** In a group file, `server.registerTool(name, { title,
   description, inputSchema }, handler)`. The handler calls one operation
   and returns `json(result)`. Reuse shared schema pieces (names, ids) with
   `.regex(...)` and `.describe(...)`. Write descriptions for an agent
   reading them cold: what it does, what it returns, what is destructive,
   what to call next.
5. **Long operations.** Do cheap checks first. Then
   `startJob({kind, subject}, async (ctx) => { ctx.step("…"); … return
   result; })` and return `jobStarted(job, "<what>")`. Add `get_job`.
   Make the operation **re-runnable** (detect what exists and continue),
   because in-memory jobs don't survive a restart.
6. **Destructive tools.** Make them dry-run by default, or require a typed
   `confirm` that equals the target's name. Never delete on a single
   boolean.
7. **Reference and tests.** Add the tool to `EXPECTED_TOOLS` and an
   invalid-input row in `mcp/server.test.ts`, run `npm run docs:tools`,
   then `npm test`.
8. **Run it.** `npm run dev`. Call `initialize`, keep `mcp-session-id`,
   then `tools/list` and `tools/call` (see *Calling it by hand*).

## Authorization patterns

* **Machine callers** (client-credentials): the token has no user scope.
  Allow the client id (`azp`/`appid`/`client_id`) from a list.
* **Signed-in users through a front end:** require the front end's client
  id, a specific delegated scope, and the user id (`oid`/`sub`) or a group
  in an allow-list.
* Keep `authorize()` pure (claims in, decision out) and test it with plain
  objects. Add per-tool roles only when a real need appears; until then,
  put the guard rails (dry runs, confirmations) in the tools.

## Contracts to keep

* Every result is one text item with JSON. Errors are `isError: true` with
  a message that names the object, the rule and the fix.
* Schema validation errors come from the SDK (`Input validation error … at
  <field>`). Nothing runs.
* Additive changes only: new inputs optional, new output fields added. A
  breaking change gets a new tool name.
* Never return or log secrets, tokens or raw backend bodies. A tool that
  sets a secret takes the value and returns only a confirmation.

## Calling it by hand

```bash
H=(-H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream")
curl -sD headers.txt "${H[@]}" localhost:3000/mcp -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"cli","version":"1"}}}'
SID=$(grep -i mcp-session-id headers.txt | cut -d' ' -f2 | tr -d '\r')
curl -s "${H[@]}" -H "mcp-session-id: $SID" localhost:3000/mcp -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'
curl -s "${H[@]}" -H "mcp-session-id: $SID" localhost:3000/mcp -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
```

## Checklist

* [ ] Config validated at startup; tests use a fake config.
* [ ] Every request (not just `initialize`) is authenticated; `/healthz` is the only open route.
* [ ] `authorize()` is pure and unit-tested; auth tests cover missing, malformed, expired, wrong audience, wrong issuer and unknown caller.
* [ ] Each tool: title, description written for an agent, every input described, shared schema pieces reused.
* [ ] Handlers are thin; operations have no MCP imports.
* [ ] Long operations return a job id; cheap checks run before the job; operations are re-runnable.
* [ ] Destructive tools: dry run by default or typed confirmation.
* [ ] Error messages say what to do; no secrets, tokens or stack traces in results or logs.
* [ ] `EXPECTED_TOOLS`, invalid-input cases and the generated reference are updated; `npm test` passes.
* [ ] Structured JSON logs with identifiers (subject, job id), never values.

## Validation

On 2026-11-20 this skill was checked by building an unrelated service, a
bookmarks store with `add_bookmark`, `list_bookmarks`, `delete_bookmark`
(typed confirm) and `import_bookmarks` (a job), from `templates/` and
this page alone. It typechecked; 18 tests passed (contract, auth with
locally signed tokens, job lifecycle); the compiled build served `/healthz`
and refused `/mcp` without a token (401).
