// One JSON object per line. Log identifiers, never secret values or tokens.
type Level = "info" | "warn" | "error";
function line(level: Level, msg: string, fields?: Record<string, unknown>) {
  (level === "error" ? console.error : console.log)(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields }));
}
export const log = {
  info: (msg: string, f?: Record<string, unknown>) => line("info", msg, f),
  warn: (msg: string, f?: Record<string, unknown>) => line("warn", msg, f),
  error: (msg: string, f?: Record<string, unknown>) => line("error", msg, f),
};
