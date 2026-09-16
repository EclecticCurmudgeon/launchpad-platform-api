import express from "express";
import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Config } from "../config.js";
import { createLaunchpadMcpServer } from "../mcp/server.js";
import { createEntraAuthMiddleware, type AuthedRequest } from "../auth/entraAuth.js";
import { log } from "../util/log.js";

/**
 * One MCP server instance per HTTP session, keyed by the MCP session ID
 * header the Streamable HTTP transport issues on initialize — this is the
 * SDK's documented pattern for a stateful server serving multiple
 * concurrent clients (only ever one, in this demo, but written the way a
 * real deployment would need it).
 */
export function createApp(config: Config): express.Express {
  const app = express();
  app.use(express.json());

  // Unauthenticated on purpose — a liveness probe target, nothing sensitive.
  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok" });
  });

  const entraAuth = createEntraAuthMiddleware(config);
  const transports = new Map<string, StreamableHTTPServerTransport>();

  app.post("/mcp", entraAuth, async (req: AuthedRequest, res) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    let transport = sessionId ? transports.get(sessionId) : undefined;

    if (!transport) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          transports.set(id, transport!);
          log.info("mcp session initialized", { sessionId: id, appId: req.launchpadAuth?.appId });
        },
      });
      transport.onclose = () => {
        if (transport!.sessionId) transports.delete(transport!.sessionId);
      };

      const server = createLaunchpadMcpServer(config);
      await server.connect(transport);
    }

    await transport.handleRequest(req, res, req.body);
  });

  app.get("/mcp", entraAuth, async (req: AuthedRequest, res) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    const transport = sessionId ? transports.get(sessionId) : undefined;
    if (!transport) {
      res.status(400).json({ error: "unknown_or_missing_session" });
      return;
    }
    await transport.handleRequest(req, res);
  });

  return app;
}
