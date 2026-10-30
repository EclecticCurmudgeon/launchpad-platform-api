// Names shared by everything that creates, finds or deletes an app's parts.
// Keep them derived from here so they can't drift apart.

/**
 * Name of an app's generated source repo. The image is pushed to ACR under
 * this same name (wf-build-and-deploy uses the repo name), so this one
 * function names both the repo and the image the chart pulls.
 */
export function sourceRepoName(app: string): string {
  return `${app}-src`;
}

/** Name of an app's generated infra repo. */
export function infraRepoName(app: string): string {
  return `${app}-infra`;
}

/** One environment of an app: its namespace, ArgoCD Application and hostname label. */
export function instanceName(app: string, env: string): string {
  return `${app}-${env}`;
}

const APP_NAME_RE = /^[a-z][a-z0-9-]*$/;
const ENV_NAME_RE = /^[a-z][a-z0-9]{1,7}$/;

export function validateAppName(app: string): void {
  if (!APP_NAME_RE.test(app)) {
    throw new Error(`Invalid app name "${app}": lowercase, start with a letter, letters/digits/hyphens only.`);
  }
  if (app.startsWith("launchpad")) {
    throw new Error(`"${app}": launchpad-* names belong to the platform itself.`);
  }
}

export function validateEnvName(env: string): void {
  if (!ENV_NAME_RE.test(env)) {
    throw new Error(`Invalid environment name "${env}": 2-8 lowercase letters/digits, starting with a letter (e.g. ci, qa, staging).`);
  }
}
