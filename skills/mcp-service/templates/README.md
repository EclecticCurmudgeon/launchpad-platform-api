# Templates for the mcp-service skill

Copy this folder to start a new service, then follow `../SKILL.md`.
`src/mcp/tools/example.ts` is the part to replace with your own tools.

```bash
npm install @modelcontextprotocol/sdk express zod jose
npm install -D typescript tsx @types/express @types/node
npm run docs:tools && npm run typecheck && npm test
```
