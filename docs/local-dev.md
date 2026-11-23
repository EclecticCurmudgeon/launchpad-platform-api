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
actually sends.

## Tests

`npm test` runs the unit tests (`src/**/*.test.ts`, Node's built-in runner).
What they cover and how to add one: [mcp-api/testing.md](./mcp-api/testing.md).
Rendering GitOps values lives in `launchpad-platform-infra/tools/render-values`,
not here.
