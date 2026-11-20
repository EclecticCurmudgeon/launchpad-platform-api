# Testing

```fish
npm test            # all unit and contract tests (node:test via tsx), no network
npm run typecheck   # tsc --noEmit
npm run docs:tools  # regenerate docs/mcp-api/tools.md after changing a tool
```

CI (`.github/workflows/ci.yml`) runs typecheck, tests, the portal build
and `npm audit` on every PR. `build-deploy.yml` runs the tests again
before building the image on `main`.

## What the suites guarantee

| Suite | Guarantees |
|---|---|
| `src/mcp/server.test.ts` | **Contract:** exactly the documented tools are registered; each has a title, a useful description and an object schema; required inputs are as documented; invalid input (bad enum, missing field, out of range, bad name, unknown nested key, missing confirmation) is rejected before any handler runs; `tools.md` is current. |
| `src/auth/entraAuth.test.ts` | **Authentication:** tokens signed with a local key go through the real middleware: allowed agent and portal user pass; missing, malformed, expired, wrong audience, wrong tenant, unknown app, unknown user and missing scope are refused with the right status and error. `/healthz` is open and `/mcp` needs a token on the real app. |
| `src/auth/authorize.test.ts` | **Authorization policy:** the claim rules, as a pure function. |
| `src/*.test.ts` next to each module | **Logic:** naming, repo layout, resource diffs and pending removals, settings pruning, job lifecycle, costs, activity parsing, decommission planning, chat turn assembly. |

## Writing a test

* Put it next to the module: `foo.ts` → `foo.test.ts`. Use `node:test` and
  `node:assert/strict`.
* Get configuration from `testConfig()` (`src/testing/config.ts`). It's
  complete and fake, so nothing can reach a real system.
* **Logic** goes in pure functions (inputs → outputs) that you test
  directly: `chooseRepoLayout`, `resourceDiff`, `pruneSettings`.
* **Tools** are tested through an in-process MCP client:

  ```ts
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createLaunchpadMcpServer(testConfig()).connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  const res = await client.callTool({ name: "get_job", arguments: {} });
  ```

* **HTTP and auth:** `createApp(testConfig()).listen(0)` and `fetch`.
  Sign tokens with `jose` and pass the public key to
  `createEntraAuthMiddleware(config, { keys })`.
* **Backends** (GitHub, Azure, Azure DevOps) are not mocked wholesale.
  Keep backend calls thin, and test the decisions around them. Behaviour
  against the real systems is verified by live runs on throwaway apps,
  which are always torn down (see the ledger in
  `launchpad-platform-infra/docs/architecture/08-claude-code-handoff.md`).
