# launchpad-platform-api — Documentation

1. **[`architecture.md`](./architecture.md)** — how the pieces in `src/`
   fit together, and why the orchestrator is a plain async function rather
   than something more elaborate (a workflow engine, a queue).
2. **[`auth.md`](./auth.md)** — the Entra ID service-to-service auth model,
   what has to be set up in Entra ID before this will accept a single
   request, and the interactive-sign-in fast-follow.
3. **[`scaffold.md`](./scaffold.md)** — `scaffold_service` step by step:
   what each step actually does, what it does on partial failure, and how
   to test it against the real GitHub/Azure resources before wiring up an
   agent.
4. **[`local-dev.md`](./local-dev.md)** — installing, type-checking,
   running locally, and calling the MCP server by hand with `curl`.
5. **[`azure-devops.md`](./azure-devops.md)** — how an app's operations run
   in Azure DevOps Pipelines instead of GitHub Actions (evolution step A5).
