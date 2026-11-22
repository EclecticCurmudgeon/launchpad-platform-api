import Anthropic from "@anthropic-ai/sdk";

// One chat turn: the user's text and/or the results of drafts they ran,
// then one streamed Claude reply. Claude's tool calls are never executed
// here; they end the turn and the browser shows them as drafts.

export interface TurnInput {
  text?: string;
  /** Results of drafts the user ran (or chose not to), by tool_use id. */
  toolResults?: Array<{ toolUseId: string; content: string; isError?: boolean }>;
}

export const NOT_RUN = "The user did not run this draft.";
export const MAX_MESSAGES = 80;

/** tool_use ids in the last assistant message that have no result yet. */
export function pendingToolUses(messages: Anthropic.MessageParam[]): string[] {
  const last = messages[messages.length - 1];
  if (!last || last.role !== "assistant" || typeof last.content === "string") return [];
  return last.content.filter((b): b is Anthropic.ToolUseBlockParam => b.type === "tool_use").map((b) => b.id);
}

/**
 * The user message for this turn. Every open draft gets a tool_result (the
 * API requires it): the user's result if given, else "not run". Results for
 * ids that aren't open are rejected.
 */
export function buildUserMessage(messages: Anthropic.MessageParam[], input: TurnInput): Anthropic.MessageParam {
  const pending = pendingToolUses(messages);
  const given = new Map((input.toolResults ?? []).map((r) => [r.toolUseId, r]));
  for (const id of given.keys()) {
    if (!pending.includes(id)) throw new Error(`No open draft ${id} to answer.`);
  }
  const text = input.text?.trim();
  if (!text && given.size === 0) throw new Error("Send a message or the result of a draft.");
  const content: Anthropic.ContentBlockParam[] = pending.map((id) => {
    const r = given.get(id);
    return {
      type: "tool_result" as const,
      tool_use_id: id,
      content: r ? r.content : NOT_RUN,
      ...(r?.isError ? { is_error: true } : {}),
    };
  });
  if (text) content.push({ type: "text", text });
  return { role: "user", content };
}

/** The chat's system prompt; baseDomain is config.BASE_DOMAIN. */
export const systemPrompt = (baseDomain: string): string => `You are the assistant in the Launchpad portal, an internal developer platform on Azure and GitHub. Apps have environments (ci, qa, staging, ...), each with its own Azure resources (storage, keyvault, sql, servicebus, redis), deployed by ArgoCD at https://<app>-<env>.${baseDomain}. Every push to an app's main branch builds one image and deploys it to ci; other environments get a build by promotion.

Your tools are the platform's operations. You never run them yourself: each tool call you make is shown to the user as a draft form, which they review, may edit, and run or skip. The result comes back to you as the tool result, or "${NOT_RUN}" if they skipped it. Lookups (list_apps, get_service_status, get_job) also need the user's click, so propose one only when you need it to answer.

- Don't invent app or environment names; use names the user gave or a lookup returned, or ask.
- Fill every field you can; leave out what you don't know rather than guessing.
- For anything that deletes resources (destroy_environment, decommission_service, update_service with confirmRemove), say plainly what will be deleted and that its data is lost. For decommission_service, draft a dry run first.
- Long operations return a job id; offer get_job to follow it.
- Be brief. Use plain language; the user is an engineer, not necessarily a platform expert.`;

export interface TurnEvents {
  text: (delta: string) => void;
}

/** Streams one Claude reply to the conversation. Returns the final message. */
export async function streamReply(
  client: Anthropic,
  opts: { model: string; effort: "low" | "medium" | "high" | "xhigh" | "max"; system: string; tools: Anthropic.Tool[] },
  messages: Anthropic.MessageParam[],
  on: TurnEvents,
): Promise<Anthropic.Message> {
  const stream = client.messages.stream({
    model: opts.model,
    max_tokens: 16000,
    thinking: { type: "adaptive" },
    output_config: { effort: opts.effort },
    // Caches the stable prefix (tools, system prompt, earlier turns).
    cache_control: { type: "ephemeral" },
    system: opts.system,
    tools: opts.tools,
    messages,
  });
  stream.on("text", (delta) => on.text(delta));
  return stream.finalMessage();
}
