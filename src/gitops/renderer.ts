import type { Descriptor, InstanceMetadata, TerraformOutputs } from "../types.js";

// The generic renderer: pure data-merging, no live Azure/Kubernetes calls,
// exactly the property the ArgoCD/Helm rendering target design doc
// identified as what makes a per-app rendering *service* unnecessary. This
// module could be lifted out into its own package if it ever needed to run
// somewhere other than inside this API — nothing here depends on Express,
// GitHub, or Azure SDKs.

export interface ChartValues {
  components: Array<{
    name: string;
    image: { repository: string; tag: string };
    port: number;
    replicas: number;
    secretProviderClassName?: string;
    secretMountPath?: string;
  }>;
  workloadIdentity: { clientId: string };
  secretProviderClass: {
    enabled: boolean;
    name?: string;
    keyvaultName?: string;
    tenantId?: string;
    secrets?: Array<{ objectName: string }>;
  };
  extraManifests: unknown[];
}

/**
 * Name of an app's generated source repo. The image is pushed to ACR under
 * this same name: launchpad-dotnet-app-template's build-push.yml uses
 * `github.event.repository.name` as IMAGE_NAME. So this one function names
 * both the repo the orchestrator creates and the image the chart pulls;
 * keep them derived from here so they can't drift apart again.
 */
export function sourceRepoName(app: string): string {
  return `${app}-src`;
}

/** Name of an app's generated infra repo. */
export function infraRepoName(app: string): string {
  return `${app}-infra`;
}

/**
 * Merges an app's descriptor, its Terraform outputs, and the built image
 * tag into the shared chart's values.yaml shape. See
 * launchpad-platform-infra/docs/chart.md for the schema this must match.
 */
export function buildChartValues(
  descriptor: Descriptor,
  tfOutputs: TerraformOutputs,
  imageTag: string,
  acrLoginServer: string,
  tenantId: string,
): ChartValues {
  const needsKeyVault = descriptor.resources.includes("keyvault");

  const secretProviderClassName = needsKeyVault ? `${descriptor.app}-secrets` : undefined;

  return {
    components: [
      {
        name: "web",
        image: {
          repository: `${acrLoginServer}/${sourceRepoName(descriptor.app)}`,
          tag: imageTag,
        },
        port: descriptor.port,
        replicas: 1,
        ...(secretProviderClassName
          ? { secretProviderClassName, secretMountPath: "/mnt/secrets" }
          : {}),
      },
    ],
    workloadIdentity: {
      clientId: tfOutputs.identity_client_id,
    },
    secretProviderClass: needsKeyVault
      ? {
          enabled: true,
          name: secretProviderClassName,
          keyvaultName: tfOutputs.keyvault_name ?? undefined,
          tenantId,
          // MVP: a single, conventionally-named secret per app that
          // declares keyvault. A real descriptor schema would let an app
          // list the specific secret names it needs; not needed to prove
          // the mounting mechanism works end to end.
          secrets: [{ objectName: "db-connection-string" }],
        }
      : { enabled: false },
    extraManifests: [],
  };
}

export function buildInstanceMetadata(
  descriptor: Descriptor,
  namespace: string,
): InstanceMetadata {
  return {
    app: descriptor.app,
    resources: descriptor.resources,
    namespace,
    bootstrappedAt: new Date().toISOString(),
  };
}
