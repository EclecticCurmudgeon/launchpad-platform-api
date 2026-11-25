# launchpad-platform-api documentation

**Start with [mcp-api/](./mcp-api/README.md)**: how the MCP server and HTTP
API work (architecture and request lifecycle, auth, contracts, the generated
tool reference, errors and logging, testing, walkthroughs for adding a tool,
an endpoint or a backend).

Specific topics:

| Page | What |
|---|---|
| [auth.md](./auth.md) | Entra ID setup: the API's app registration, callers, portal sign-in, the module-reader GitHub App |
| [scaffold.md](./scaffold.md) | implementation notes for `scaffold_service` / `decommission_service`: where the code is, GitHub and Entra behaviour it works around |
| [azure-devops.md](./azure-devops.md) | how an app's operations run in Azure DevOps Pipelines |
| [local-dev.md](./local-dev.md) | install, type-check, run locally, call the MCP server by hand |

How each process works end to end (scaffold, environments, promote, deploy,
decommission, ...): `launchpad-platform-infra/docs/processes/`. This
service as a reusable pattern for other workloads:
[MCP/API platform service](../../launchpad-platform-infra/docs/patterns/mcp-platform-service.md).
