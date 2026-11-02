// Minimal MCP client over Streamable HTTP, same-origin (/mcp). In the cluster
// oauth2-proxy sits in front: the browser only has its session cookie, and
// the proxy adds the signed-in user's access token. Responses may be JSON or
// server-sent events (the API's default); both are handled.

export interface Tool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: JsonSchema;
}

export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  enum?: unknown[];
  items?: JsonSchema;
  description?: string;
  pattern?: string;
  anyOf?: JsonSchema[];
}

export class SessionExpiredError extends Error {
  constructor() {
    super("Your sign-in expired. Reload the page to sign in again.");
  }
}

/** Signed in, but not a platform admin (the API answered 403). */
export const NOT_ALLOWED =
  "You're signed in, but this account isn't allowed to use the platform: it needs to be in the Entra group launchpad-platform-admins. Ask a platform admin to add you, then use Sign out and sign in again.";

const PROTOCOL_VERSION = "2025-06-18";
let sessionId: string | undefined;
let initializing: Promise<void> | undefined;
let nextId = 1;

async function post(body: object): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (sessionId) {
    headers["mcp-session-id"] = sessionId;
    headers["mcp-protocol-version"] = PROTOCOL_VERSION;
  }
  // redirect: manual, so an expired oauth2-proxy session (a redirect to the
  // Entra sign-in page) is detected instead of followed cross-origin.
  const res = await fetch("/mcp", { method: "POST", headers, body: JSON.stringify(body), redirect: "manual", credentials: "same-origin" });
  if (res.type === "opaqueredirect" || res.status === 401) throw new SessionExpiredError();
  return res;
}

async function readMessage(res: Response, id: number): Promise<any> {
  const type = res.headers.get("content-type") ?? "";
  if (type.includes("text/event-stream")) {
    const text = await res.text();
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      if (!data) continue;
      const msg = JSON.parse(data);
      if (msg.id === id) return msg;
    }
    throw new Error("No response in the event stream.");
  }
  return res.json();
}

async function initialize(): Promise<void> {
  sessionId = undefined;
  const id = nextId++;
  const res = await post({
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "launchpad-portal", version: "0.1.0" } },
  });
  if (res.status === 403) throw new Error(NOT_ALLOWED);
  if (!res.ok) throw new Error(`Connecting to the platform API failed (HTTP ${res.status}).`);
  sessionId = res.headers.get("mcp-session-id") ?? undefined;
  const msg = await readMessage(res, id);
  if (msg.error) throw new Error(msg.error.message);
  await post({ jsonrpc: "2.0", method: "notifications/initialized" });
}

async function ensureSession(): Promise<void> {
  if (sessionId) return;
  initializing ??= initialize().finally(() => (initializing = undefined));
  await initializing;
}

async function request(method: string, params: object, retried = false): Promise<any> {
  await ensureSession();
  const id = nextId++;
  const res = await post({ jsonrpc: "2.0", id, method, params });
  // The API forgets sessions when it restarts: start a new one, once.
  if ((res.status === 400 || res.status === 404) && !retried) {
    sessionId = undefined;
    return request(method, params, true);
  }
  if (res.status === 403) throw new Error(NOT_ALLOWED);
  if (!res.ok) throw new Error(`The platform API answered HTTP ${res.status}.`);
  const msg = await readMessage(res, id);
  if (msg.error) throw new Error(msg.error.message);
  return msg.result;
}

export async function listTools(): Promise<Tool[]> {
  return (await request("tools/list", {})).tools;
}

/** Calls a tool; returns its JSON result (the tools answer JSON text), or throws its error text. */
export async function callTool(name: string, args: Record<string, unknown>): Promise<any> {
  const result = await request("tools/call", { name, arguments: args });
  const text = (result.content ?? []).map((c: any) => c.text ?? "").join("\n");
  if (result.isError) throw new Error(text.replace(/^ERROR:\s*/, "") || "The tool failed.");
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
