// Deliberately not a logging library for an MVP demo — structured JSON
// lines to stdout are enough to follow a scaffold_service run end to end
// and are trivially greppable. Swap for pino/winston if this grows real
// production traffic.

type Level = "info" | "warn" | "error" | "debug";

function line(level: Level, msg: string, fields?: Record<string, unknown>) {
  const entry = {
    ts: new Date().toISOString(),
    level,
    msg,
    ...fields,
  };
  const out = level === "error" ? console.error : console.log;
  out(JSON.stringify(entry));
}

export const log = {
  info: (msg: string, fields?: Record<string, unknown>) => line("info", msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => line("warn", msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) => line("error", msg, fields),
  debug: (msg: string, fields?: Record<string, unknown>) => line("debug", msg, fields),
};
