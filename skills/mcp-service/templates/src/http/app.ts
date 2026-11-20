import { randomUUID } from "node:crypto";
import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { JWTVerifyGetKey } from "jose";
import type { Config } from "../config.js";
import { createAuth, type AuthedRequest } from "../auth/auth.js";
import { createMcpServer } from "../mcp/server.js";
import { log } from "../log.js";

export function createApp(config: Config, opts: { keys?: JWTVerifyGetKey } = {}) {
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.get("/healthz", (_req, res) => void res.json({ status: "ok" }));

  const auth = createAuth(config, opts);
  const transports = new Map<string, StreamableHTTPServerTransport>();

  app.post("/mcp", auth, async (req: AuthedRequest, res) => {
    const id = req.headers["mcp-session-id"] as string | undefined;
    let transport = id ? transports.get(id) : undefined;
    if (!transport) {
      const t = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          transports.set(sid, t);
          log.info("mcp session", { sessionId: sid, caller: req.caller?.kind });
        },
      });
      t.onclose = () => void (t.sessionId && transports.delete(t.sessionId));
      await createMcpServer(config).connect(t);
      transport = t;
    }
    await transport.handleRequest(req, res, req.body);
  });

  app.get("/mcp", auth, async (req: AuthedRequest, res) => {
    const transport = transports.get(req.headers["mcp-session-id"] as string);
    if (!transport) return void res.status(400).json({ error: "unknown_or_missing_session" });
    await transport.handleRequest(req, res);
  });

  return app;
}
