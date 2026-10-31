import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { deleteChat, getChat, listChats, newChat, sendTurn, type Block, type Conversation, type Message } from "./chat";
import { callTool, type Tool } from "./mcp";
import { SchemaForm } from "./SchemaForm";

// Chat (Phase 6): Claude drafts platform operations; you run them. Each
// tool call in a reply is a draft card with the usual form, prefilled. Run
// or Skip every draft in a reply and the results go back to Claude.

type ToolUse = { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };
type Outcome = { content: string; isError?: boolean; skipped?: boolean };

const blocks = (m: Message): Block[] => (typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content);

/** tool_use id -> its tool_result, across the conversation. */
function results(messages: Message[]): Map<string, { content: string; isError: boolean }> {
  const out = new Map<string, { content: string; isError: boolean }>();
  for (const m of messages) {
    for (const b of blocks(m)) {
      if (b.type === "tool_result") {
        const r = b as { tool_use_id: string; content: unknown; is_error?: boolean };
        out.set(r.tool_use_id, { content: typeof r.content === "string" ? r.content : JSON.stringify(r.content), isError: Boolean(r.is_error) });
      }
    }
  }
  return out;
}

function Draft(props: {
  use: ToolUse;
  tool?: Tool;
  done?: { content: string; isError: boolean };
  local?: Outcome;
  open: boolean;
  onResolve: (o: Outcome) => void;
  openJobs: (jobId: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const finished = props.done ?? (props.local && { content: props.local.content, isError: Boolean(props.local.isError) });
  const jobId = finished && /"jobId":\s*"([0-9a-f-]{36})"/.exec(finished.content)?.[1];
  const notRun = finished?.content === "The user did not run this draft." || props.local?.skipped;

  async function run(args: Record<string, unknown>) {
    setBusy(true);
    try {
      const r = await callTool(props.use.name, args);
      props.onResolve({ content: typeof r === "string" ? r : JSON.stringify(r) });
    } catch (e) {
      props.onResolve({ content: (e as Error).message, isError: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={`draft ${finished ? "resolved" : ""}`}>
      <div className="draft-head">
        <strong>{props.tool?.title ?? props.use.name}</strong>
        {finished && <span className={`pill ${notRun ? "unknown" : finished.isError ? "bad" : "ok"}`}>{notRun ? "not run" : finished.isError ? "failed" : "ran"}</span>}
      </div>
      {!finished && props.open && props.tool && (
        <>
          <SchemaForm tool={props.tool} initial={props.use.input} busy={busy} onRun={run} />
          <button className="skip" onClick={() => props.onResolve({ content: "The user did not run this draft.", skipped: true })} disabled={busy}>
            Skip
          </button>
        </>
      )}
      {!finished && !props.open && <p className="desc">Not run (the conversation moved on).</p>}
      {finished && !notRun && (
        <details>
          <summary>Result</summary>
          <pre>{finished.content}</pre>
        </details>
      )}
      {jobId && (
        <button onClick={() => props.openJobs(jobId)} className="run-link">
          Follow the job
        </button>
      )}
    </div>
  );
}

export function ChatPage(props: { tools: Tool[]; model?: string; openJobs: (jobId: string) => void }) {
  const [list, setList] = useState<Array<Omit<Conversation, "messages">>>([]);
  const [conv, setConv] = useState<Conversation>();
  const [streaming, setStreaming] = useState<string>();
  const [text, setText] = useState("");
  const [local, setLocal] = useState<Record<string, Outcome>>({});
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);
  const toolsByName = useMemo(() => new Map(props.tools.map((t) => [t.name, t])), [props.tools]);

  const refreshList = useCallback(() => listChats().then(setList, (e) => setError(e.message)), []);
  useEffect(() => void refreshList(), [refreshList]);
  useEffect(() => bottom.current?.scrollIntoView({ behavior: "smooth" }), [conv, streaming]);

  const done = useMemo(() => results(conv?.messages ?? []), [conv]);
  const last = conv?.messages[conv.messages.length - 1];
  const openDrafts: ToolUse[] =
    last?.role === "assistant" ? (blocks(last).filter((b) => b.type === "tool_use") as ToolUse[]).filter((u) => !done.has(u.id)) : [];

  async function open(id: string) {
    setError(undefined);
    setLocal({});
    try {
      setConv(await getChat(id));
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function start() {
    const c = await newChat();
    setConv(c);
    setLocal({});
    void refreshList();
  }

  async function turn(input: { text?: string; toolResults?: Array<{ toolUseId: string; content: string; isError?: boolean }> }) {
    if (!conv) return;
    setBusy(true);
    setError(undefined);
    setStreaming("");
    try {
      const r = await sendTurn(conv.id, input, (d) => setStreaming((s) => (s ?? "") + d));
      // Re-read: the server appended the user message (and any cut-off notice).
      setConv(await getChat(conv.id));
      setLocal({});
      if (r.stopReason === "refusal") setError("Claude declined this request.");
      if (r.cutOff) setError("Claude's draft was cut off; ask again, perhaps more specifically.");
      void refreshList();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStreaming(undefined);
      setBusy(false);
    }
  }

  function resolve(id: string, o: Outcome) {
    const next = { ...local, [id]: o };
    setLocal(next);
    // Every draft in the reply answered: hand the results back to Claude.
    if (openDrafts.every((u) => next[u.id])) {
      void turn({ toolResults: openDrafts.map((u) => ({ toolUseId: u.id, content: next[u.id]!.content, isError: next[u.id]!.isError })) });
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (!text.trim() || busy) return;
    const t = text;
    setText("");
    void turn({ text: t });
  }

  return (
    <div className="chat">
      <aside className="chat-list">
        <button onClick={start}>New conversation</button>
        {list.map((c) => (
          <div key={c.id} className={`chat-item ${conv?.id === c.id ? "selected" : ""}`}>
            <button className="link" onClick={() => open(c.id)} title={new Date(c.updatedAt).toLocaleString()}>
              {c.title}
            </button>
            <button
              className="link muted"
              aria-label={`Delete ${c.title}`}
              onClick={async () => {
                await deleteChat(c.id);
                if (conv?.id === c.id) setConv(undefined);
                void refreshList();
              }}
            >
              ×
            </button>
          </div>
        ))}
        <small className="desc">Kept for 30 days after the last message. {props.model ? `Model: ${props.model}.` : ""}</small>
      </aside>
      <section className="chat-main">
        {!conv && <p className="desc">Start a conversation, e.g. “what's running in qa for orders-service?” or “promote ci to qa”. Claude drafts the operation; you review and run it.</p>}
        {conv && (
          <div className="messages">
            {conv.messages.map((m, i) => {
              const isLast = i === conv.messages.length - 1;
              return blocks(m).map((b, j) => {
                if (b.type === "text" && (b as { text: string }).text.trim()) {
                  return (
                    <div key={`${i}-${j}`} className={`bubble ${m.role}`}>
                      {(b as { text: string }).text}
                    </div>
                  );
                }
                if (b.type === "tool_use") {
                  const u = b as ToolUse;
                  return (
                    <Draft
                      key={u.id}
                      use={u}
                      tool={toolsByName.get(u.name)}
                      done={done.get(u.id)}
                      local={local[u.id]}
                      open={isLast && !busy}
                      onResolve={(o) => resolve(u.id, o)}
                      openJobs={props.openJobs}
                    />
                  );
                }
                return null;
              });
            })}
            {streaming !== undefined && <div className="bubble assistant">{streaming || "…"}</div>}
            <div ref={bottom} />
          </div>
        )}
        {error && <p className="error">{error}</p>}
        {conv && (
          <form onSubmit={submit} className="composer">
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) submit(e);
              }}
              placeholder={openDrafts.length ? "Or type instead (open drafts will be marked not run)…" : "Ask or describe what you want…"}
              rows={2}
              disabled={busy}
            />
            <button type="submit" disabled={busy || !text.trim()}>
              Send
            </button>
          </form>
        )}
      </section>
    </div>
  );
}
