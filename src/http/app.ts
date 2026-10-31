import express from "express";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Config } from "../config.js";
import { createLaunchpadMcpServer } from "../mcp/server.js";
import { createEntraAuthMiddleware, type AuthedRequest } from "../auth/entraAuth.js";
import { log } from "../util/log.js";
import { registerChatRoutes } from "../chat/routes.js";

/**
 * One MCP server instance per HTTP session, keyed by the MCP session ID
 * header the Streamable HTTP transport issues on initialize — this is the
 * SDK's documented pattern for a stateful server serving multiple
 * concurrent clients (only ever one, in this demo, but written the way a
 * real deployment would need it).
 */
export function createApp(config: Config): express.Express {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  // Unauthenticated on purpose — a liveness probe target, nothing sensitive.
  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok" });
  });

  const entraAuth = createEntraAuthMiddleware(config);
  // Chat API for the portal (Phase 6), before the static files below.
  registerChatRoutes(app, config, entraAuth);

  // The portal (Phase 5): a static React build, reached in the cluster only
  // through oauth2-proxy on portal.<base_domain>. Its calls to /mcp carry the
  // signed-in user's token (added by oauth2-proxy), checked by entraAuth.
  // Same files from dist/http (image) and src/http (npm run dev).
  const portalDir = join(dirname(fileURLToPath(import.meta.url)), "../../portal/dist");
  if (existsSync(portalDir)) {
    app.get("/", (_req, res) => res.redirect("/portal/"));
    app.use(
      "/portal",
      (_req, res, next) => {
        res.setHeader("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
        res.setHeader("X-Content-Type-Options", "nosniff");
        next();
      },
      express.static(portalDir, { index: "index.html", maxAge: "1h" }),
    );
  } else {
    log.info("no portal build found; /portal not served", { portalDir });
  }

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
