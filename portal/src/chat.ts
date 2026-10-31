// Client for the chat API (/portal/api/*, same origin; oauth2-proxy adds the
// signed-in user's token). A turn streams server-sent events: text deltas,
// then the final assistant message.

import { SessionExpiredError } from "./mcp";

export type Block =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean }
  | { type: string; [k: string]: unknown };

export interface Message {
  role: "user" | "assistant";
  content: string | Block[];
}

export interface Conversation {
  id: string;
  title: string;
  updatedAt: string;
  messages: Message[];
}

export interface TurnInput {
  text?: string;
  toolResults?: Array<{ toolUseId: string; content: string; isError?: boolean }>;
}

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(`/portal/api/${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init.headers ?? {}) },
    redirect: "manual",
    credentials: "same-origin",
  });
  if (res.type === "opaqueredirect" || res.status === 401) throw new SessionExpiredError();
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }
  return res;
}

export const chatStatus = async (): Promise<{ enabled: boolean; model?: string }> => (await api("chat/status")).json();
export const listChats = async (): Promise<Array<Omit<Conversation, "messages">>> => (await api("chats")).json();
export const newChat = async (): Promise<Conversation> => (await api("chats", { method: "POST" })).json();
export const getChat = async (id: string): Promise<Conversation> => (await api(`chats/${id}`)).json();
export const deleteChat = async (id: string): Promise<void> => void (await api(`chats/${id}`, { method: "DELETE" }));

/** Sends a turn; calls onText for each streamed delta; resolves with the final event. */
export async function sendTurn(
  id: string,
  input: TurnInput,
  onText: (delta: string) => void,
): Promise<{ message: Message; stopReason: string; cutOff: boolean; title: string }> {
  const res = await api(`chats/${id}/turn`, { method: "POST", body: JSON.stringify(input) });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let cut: number;
    while ((cut = buffer.indexOf("\n\n")) >= 0) {
      const raw = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      const event = /^event: (.*)$/m.exec(raw)?.[1];
      const data = JSON.parse(/^data: (.*)$/m.exec(raw)?.[1] ?? "{}");
      if (event === "text") onText(data.delta);
      else if (event === "done") return data;
      else if (event === "error") throw new Error(data.error);
    }
  }
  throw new Error("The reply ended unexpectedly.");
}
