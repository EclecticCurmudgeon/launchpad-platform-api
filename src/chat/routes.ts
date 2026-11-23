import Anthropic from "@anthropic-ai/sdk";
import { randomUUID } from "node:crypto";
import type { Express, NextFunction, Response } from "express";
import type { AuthedRequest } from "../auth/entraAuth.js";
import type { Config } from "../config.js";
import { log } from "../util/log.js";
import { createStore } from "./store.js";
import { chatTools } from "./tools.js";
import { buildUserMessage, MAX_MESSAGES, streamReply, systemPrompt, type TurnInput } from "./turn.js";

// The portal's chat panel (Phase 6, launchpad-platform-infra
// docs/archive/v2-build/14-phase6-plan.md). Signed-in portal users only (agents
// have MCP). A turn streams Claude's reply as server-sent events:
//   event: text  data: {"delta": "..."}
//   event: done  data: {"message": <assistant message>, "stopReason": "...", "cutOff": bool}
//   event: error data: {"error": "..."}

export function registerChatRoutes(app: Express, config: Config, auth: (req: AuthedRequest, res: Response, next: NextFunction) => unknown) {
  const store = createStore(config);
  const enabled = Boolean(config.ANTHROPIC_API_KEY && store);
  const client = enabled ? new Anthropic({ apiKey: config.ANTHROPIC_API_KEY }) : undefined;

  const userOnly = (req: AuthedRequest, res: Response, next: NextFunction) => {
    if (req.launchpadAuth?.kind !== "user") {
      res.status(403).json({ error: "chat is for signed-in portal users" });
      return;
    }
    next();
  };
  const guard = [auth, userOnly];
  const oid = (req: AuthedRequest) => (req.launchpadAuth as { oid: string }).oid;

  app.get("/portal/api/chat/status", ...guard, (_req, res) => {
    res.json({ enabled, model: enabled ? config.CHAT_MODEL : undefined });
  });

  if (!enabled || !store || !client) {
    log.info("chat panel off", { hasKey: Boolean(config.ANTHROPIC_API_KEY), hasStorage: Boolean(store) });
    return;
  }

  app.get("/portal/api/chats", ...guard, async (req: AuthedRequest, res) => {
    res.json(await store.list(oid(req)));
  });

  app.post("/portal/api/chats", ...guard, async (req: AuthedRequest, res) => {
    const conv = { id: randomUUID(), title: "New conversation", updatedAt: new Date().toISOString(), messages: [] };
    await store.save(oid(req), conv);
    res.status(201).json(conv);
  });

  app.get("/portal/api/chats/:id", ...guard, async (req: AuthedRequest, res) => {
    const conv = await store.get(oid(req), String(req.params.id));
    if (!conv) {
      res.status(404).json({ error: "no such conversation" });
      return;
    }
    res.json(conv);
  });

  app.delete("/portal/api/chats/:id", ...guard, async (req: AuthedRequest, res) => {
    await store.delete(oid(req), String(req.params.id));
    res.status(204).end();
  });

  app.post("/portal/api/chats/:id/turn", ...guard, async (req: AuthedRequest, res) => {
    const user = oid(req);
    const conv = await store.get(user, String(req.params.id));
    if (!conv) {
      res.status(404).json({ error: "no such conversation" });
      return;
    }
    if (conv.messages.length >= MAX_MESSAGES) {
      res.status(409).json({ error: "This conversation is too long; start a new one." });
      return;
    }
    let userMessage: Anthropic.MessageParam;
    try {
      userMessage = buildUserMessage(conv.messages, req.body as TurnInput);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.flushHeaders();
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    const messages = [...conv.messages, userMessage];
    try {
      const final = await streamReply(
        client,
        { model: config.CHAT_MODEL, effort: config.CHAT_EFFORT, system: systemPrompt(config.BASE_DOMAIN), tools: await chatTools(config) },
        messages,
        { text: (delta) => send("text", { delta }) },
      );
      const assistant: Anthropic.MessageParam = { role: "assistant", content: final.content };
      messages.push(assistant);
      // A tool call cut off by max_tokens may be incomplete: don't offer it
      // as a draft; answer it as an error so the conversation stays valid.
      const cut = final.stop_reason === "max_tokens"
        ? final.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use")
        : [];
      if (cut.length) {
        messages.push({
          role: "user",
          content: cut.map((b) => ({
            type: "tool_result" as const,
            tool_use_id: b.id,
            content: "This draft was cut off (max_tokens) and was not shown to the user.",
            is_error: true,
          })),
        });
      }
      const firstText = typeof conv.messages[0]?.content === "string" ? conv.messages[0].content : undefined;
      const typed = (req.body as TurnInput).text?.trim();
      const title = conv.messages.length === 0 && typed ? typed.slice(0, 60) : conv.title || firstText || "Conversation";
      await store.save(user, { ...conv, title, updatedAt: new Date().toISOString(), messages });
      log.info("chat turn", {
        user: (req.launchpadAuth as { name: string }).name,
        model: final.model,
        stopReason: final.stop_reason,
        inputTokens: final.usage.input_tokens,
        cacheReadTokens: final.usage.cache_read_input_tokens,
        cacheWriteTokens: final.usage.cache_creation_input_tokens,
        outputTokens: final.usage.output_tokens,
        drafts: final.content.filter((b) => b.type === "tool_use").map((b) => (b as Anthropic.ToolUseBlock).name),
      });
      send("done", { message: assistant, stopReason: final.stop_reason, cutOff: cut.length > 0, title });
    } catch (err) {
      const status = err instanceof Anthropic.APIError ? err.status : undefined;
      log.warn("chat turn failed", { status, error: err instanceof Error ? err.message : String(err) });
      send("error", {
        error:
          err instanceof Anthropic.RateLimitError
            ? "Claude is rate-limiting us; try again in a minute."
            : err instanceof Anthropic.AuthenticationError
              ? "The Anthropic API key was rejected (prerequisite P9)."
              : "Claude couldn't answer this time; try again.",
      });
    } finally {
      res.end();
    }
  });
}
