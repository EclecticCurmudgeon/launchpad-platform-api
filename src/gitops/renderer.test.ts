import { test } from "node:test";
import assert from "node:assert/strict";
import { buildChartValues, sourceRepoName } from "./renderer.js";
import type { TerraformOutputs } from "../types.js";

const tfOutputs: TerraformOutputs = {
  resource_group_name: "orders-service-rg",
  namespace: "orders-service",
  identity_client_id: "00000000-0000-0000-0000-000000000000",
  identity_principal_id: "11111111-1111-1111-1111-111111111111",
  storage_account_name: null,
  storage_primary_blob_endpoint: null,
  keyvault_name: "orders-ser-kv-abc123",
  keyvault_uri: "https://orders-ser-kv-abc123.vault.azure.net/",
};

// build-push.yml in launchpad-dotnet-app-template pushes the image under
// the source repo's name, so the chart must pull exactly that name.
test("image repository is the source repo name, which build-push.yml pushes", () => {
  const values = buildChartValues(
    { app: "orders-service", resources: ["keyvault"], port: 8080 },
    tfOutputs,
    "7fe178a",
    "launchpadacr.azurecr.io",
    "tenant",
  );
  assert.equal(sourceRepoName("orders-service"), "orders-service-src");
  assert.equal(values.components[0].image.repository, "launchpadacr.azurecr.io/orders-service-src");
  assert.equal(values.components[0].image.tag, "7fe178a");
});
