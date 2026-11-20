import { loadConfig, type Config } from "../config.js";

// A complete fake configuration: nothing here is real or reachable.
export const TEST_ISSUER = "https://issuer.example.test/";
export const TEST_AUDIENCE = "api://my-mcp-service-test";
export const TEST_CLIENT = "test-agent";
export const TEST_FRONTEND = "test-frontend";
export const TEST_USER = "test-user";

export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({
    AUTH_ISSUER: TEST_ISSUER,
    AUTH_AUDIENCE: TEST_AUDIENCE,
    AUTH_JWKS_URL: "https://issuer.example.test/keys",
    ALLOWED_CLIENTS: TEST_CLIENT,
    FRONTEND_CLIENT_ID: TEST_FRONTEND,
    ALLOWED_USERS: TEST_USER,
    ...overrides,
  });
}
