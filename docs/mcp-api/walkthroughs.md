# Walkthroughs

Four common changes, step by step, using real files. Each ends with the
checks to run.

## 1. Add a tool

Example: `get_environment_url { appName, env }`, returning an
environment's URL.

1. **Write the operation** where its subject lives (here
   `src/environments.ts`), independent of MCP:

   ```ts
   export async function getEnvironmentUrl(config: Config, input: { app: string; env: string }) {
     validateAppName(input.app);
     validateEnvName(input.env);
     const apps = await listApps(config);
     if (!apps.includes(input.app)) throw new Error(`"${input.app}" has no environments; is it scaffolded?`);
     return { app: input.app, env: input.env, url: `https://${instanceName(input.app, input.env)}.${BASE_DOMAIN}` };
   }
   ```

   Throw messages that tell the reader what to do. Long operations wrap
   their body in `startJob(...)` and return the `Job` (see
   `createEnvironment`), after doing the cheap checks first.

2. **Register it** in the tool group file (`src/mcp/tools/environments.ts`):

   ```ts
   server.registerTool(
     "get_environment_url",
     {
       title: "An environment's URL",
       description: "The public URL of one environment of an app (https://<app>-<env>.<domain>). Read-only.",
       inputSchema: { appName, env: envName("Environment, e.g. ci, qa.") },
     },
     async ({ appName, env }) => json(await getEnvironmentUrl(config, { app: appName, env })),
   );
   ```

   * Reuse the shared schema pieces (`appName`, `envName`) so the rules stay
     the same everywhere.
   * Every input gets `.describe(...)`, and the description says what the
     tool does, what it returns, and anything destructive. An agent reads
     only this.
   * Respond with `json(value)` or, for a job, `jobStarted(job, "…")`
     (`src/mcp/tools/jobResponse.ts`).
   * A new group gets its own file and a `register…Tools(server, config)`
     call in `src/mcp/server.ts`.

3. **Decide about the chat.** Every tool is offered to the chat unless
   filtered in `src/chat/tools.ts`. Filter anything that takes a secret.

4. **Update the contract:** add the name to `EXPECTED_TOOLS` in
   `src/mcp/server.test.ts`, add an invalid-input case to its table, and run
   `npm run docs:tools`.

5. **Portal (optional):** add a form or button in `portal/src/App.tsx`. It
   calls the tool over `/mcp` with the user's token, like the others.

6. **Check:** `npm run typecheck && npm test`, then run it locally
   ([../local-dev.md](../local-dev.md)) with a real call.

## 2. Add an HTTP endpoint (outside MCP)

Only for something MCP can't carry (the chat's server-sent events are the
one example). Prefer a tool.

1. Register routes in a function next to their feature, like
   `registerChatRoutes(app, config, entraAuth)` in `src/chat/routes.ts`, and
   call it from `createApp` in `src/http/app.ts` **before** the static
   `/portal` handler.
2. Put the auth middleware first. Add a role check if the endpoint is
   for one kind of caller (`userOnly` in `chat/routes.ts`).
3. Validate the body with zod. Return `{ error: "<code>" }` with the
   right status on failure.
4. Test with `createApp(testConfig()).listen(0)` and `fetch` (see
   `src/auth/entraAuth.test.ts`).

## 3. Call a new backend

Example: a new Azure REST API.

1. **A client module** in the backend's folder (`src/azure/…`,
   `src/azureDevOps/client.ts` is the model): typed responses, one function
   per call, and errors that say which call failed with the HTTP status.
2. **Authenticate as an identity, not with a stored key** if the backend
   accepts Entra tokens. Reuse `getGraphCredential(config)` for a token
   with the backend's scope (`<resource>/.default`): workload identity in
   AKS, the orchestrator's secret locally. Grant the identity in
   Terraform (`launchpad-platform-infra/cluster/`), never by hand.
3. **A setting** for the endpoint, if needed: add it to the zod schema in
   `src/config.ts` (optional with a default when possible), to
   `.env.example`, to `src/testing/config.ts` if required, and to the
   ConfigMap in `launchpad-platform-infra/cluster/platform-api.tf`.
   Secrets go to Key Vault and the `hydrateSecretsFromKeyVault` list,
   never into the ConfigMap.
4. **Keep the decision logic out of the client**, so it's testable
   without the backend.

## 4. Add the tests

For any of the above:

* pure logic → `*.test.ts` beside it;
* a tool → the contract table in `src/mcp/server.test.ts` (and
  `npm run docs:tools`);
* an endpoint → a `fetch` test against `createApp(testConfig())`;
* a live check on a throwaway app before the change is released.

See [testing.md](./testing.md).
