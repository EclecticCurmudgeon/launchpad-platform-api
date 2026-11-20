import { z } from "zod";

// Every setting, validated once at startup. loadConfig takes the
// environment as a parameter so tests can pass a fake one.
const list = z
  .string()
  .default("")
  .transform((s) => s.split(",").map((x) => x.trim()).filter(Boolean));

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  // Token verification (any OIDC issuer). Entra ID example:
  //   AUTH_ISSUER=https://login.microsoftonline.com/<tenant>/v2.0
  //   AUTH_JWKS_URL=https://login.microsoftonline.com/<tenant>/discovery/v2.0/keys
  AUTH_ISSUER: z.string().url(),
  AUTH_AUDIENCE: z.string().min(1),
  AUTH_JWKS_URL: z.string().url(),
  // Who may call: machine clients by client id; users by id or group,
  // only through the named front-end client with the named scope.
  ALLOWED_CLIENTS: list,
  FRONTEND_CLIENT_ID: z.string().default(""),
  USER_SCOPE: z.string().default("Service.Operate"),
  ALLOWED_USERS: list,
  ALLOWED_GROUPS: list,
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${lines.join("\n")}`);
  }
  return parsed.data;
}
