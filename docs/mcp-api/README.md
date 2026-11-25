# platform-api: the MCP server and its HTTP API

How this service is built, so you can change it with confidence: what
happens to a request from the moment it arrives, how callers are
authenticated and authorized, what every tool promises, how errors and
logs work, and how it's tested.

| Page | What it covers |
|---|---|
| [architecture.md](./architecture.md) | The parts in `src/`, the request lifecycle (with sequence diagrams for a quick tool, a long job and a chat turn), and why it's built this way |
| [auth.md](./auth.md) | Authentication (Entra ID tokens: agents and portal users) and authorization (who may call), with the decision flow |
| [contracts.md](./contracts.md) | The MCP transport and sessions, response shapes, the job object, naming rules, confirmation and idempotency rules |
| [tools.md](./tools.md) | **Generated** reference of all tools and their inputs (`npm run docs:tools`) |
| [errors-and-logging.md](./errors-and-logging.md) | How a failure reaches the caller, what is logged, and what must never be |
| [testing.md](./testing.md) | The test suites, what each one guarantees, and how to run them |
| [walkthroughs.md](./walkthroughs.md) | Step by step: add a tool, add an HTTP endpoint, add a call to a new backend, add the tests |

Outside this folder: [`../auth.md`](../auth.md) (setting up the Entra apps),
[`../scaffold.md`](../scaffold.md) (what scaffold does step by step),
[`../azure-devops.md`](../azure-devops.md) (apps whose pipelines run in
Azure DevOps), [`../local-dev.md`](../local-dev.md) (running it locally).

To build a service like this one for a different workload: the design
(front doors, orchestration, jobs, guard rails, identity, hosting,
tooling) is the [MCP/API platform service pattern](../../../launchpad-platform-infra/docs/patterns/mcp-platform-service.md),
and the code recipe with starter templates is the project-independent
skill in [`../../skills/mcp-service/`](../../skills/mcp-service/SKILL.md).
