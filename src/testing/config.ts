import { loadConfig, type Config } from "../config.js";

// A complete, fake configuration for tests: every required setting has a
// syntactically valid placeholder, nothing is real, and nothing here is
// ever used to call GitHub or Azure (tests that need a backend stub it).

// Valid v4-shaped UUIDs (zod checks the version and variant digits).
function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

export const TEST_TENANT = uuid(1);
export const TEST_AUDIENCE = "api://launchpad-platform-api-test";
export const TEST_AGENT_APP = uuid(0xa1);
export const TEST_PORTAL_APP = uuid(0xb1);
export const TEST_USER = uuid(0xc1);

const pem = "-----BEGIN PRIVATE KEY-----\nnot-a-key\n-----END PRIVATE KEY-----";

export function testEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    GITHUB_TOKEN: "test-token",
    GITHUB_OWNER: "example-owner",
    SOURCE_TEMPLATE_REPO: "source-template",
    INFRA_TEMPLATE_REPO: "infra-template",
    GITOPS_REPO: "gitops",
    ACR_NAME: "exampleacr",
    ACR_LOGIN_SERVER: "exampleacr.azurecr.io",
    AZURE_TENANT_ID: TEST_TENANT,
    AZURE_SUBSCRIPTION_ID: uuid(2),
    AKS_OIDC_ISSUER_URL: "https://oidc.example.test/",
    CHART_VERSION: "0.1.0",
    BASE_DOMAIN: "launchpad.example.com",
    APP_AZURE_CLIENT_ID: uuid(3),
    ORCHESTRATOR_AZURE_CLIENT_ID: uuid(4),
    ORCHESTRATOR_AZURE_CLIENT_SECRET: "test-secret",
    APP_WORKFLOWS_OBJECT_ID: uuid(5),
    MODULE_READER_APP_ID: "1",
    MODULE_READER_PRIVATE_KEY: pem,
    GITOPS_WRITER_APP_ID: "2",
    GITOPS_WRITER_PRIVATE_KEY: pem,
    TF_STATE_RG: "rg",
    TF_STATE_SA: "sa",
    TF_STATE_CONTAINER: "tfstate",
    PLATFORM_API_AUDIENCE: TEST_AUDIENCE,
    PLATFORM_API_ALLOWED_CLIENTS: TEST_AGENT_APP,
    PORTAL_CLIENT_ID: TEST_PORTAL_APP,
    PLATFORM_API_ALLOWED_USERS: TEST_USER,
    ...overrides,
  };
}

export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig(testEnv(overrides));
}
