// Names shared by everything that creates, finds or deletes an app's parts.
// Keep them derived from here so they can't drift apart.

/**
 * Name of an app's source repo in the split layout. The image has this name
 * in both layouts (imageName).
 */
export function sourceRepoName(app: string): string {
  return `${app}-src`;
}

/** Name of an app's generated infra repo. */
export function infraRepoName(app: string): string {
  return `${app}-infra`;
}

/** Name of an app's one repo in the single layout (evolution Phase 2). */
export function singleRepoName(app: string): string {
  return app;
}

/** The app's image in ACR: <app>-src in both repo layouts. */
export function imageName(app: string): string {
  return `${app}-src`;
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

/** Folder names under launchpad-gitops applications/<app>/ that aren't environments (Phase 4). */
export const RESERVED_ENV_NAMES = ["shared"];

export function validateEnvName(env: string): void {
  if (!ENV_NAME_RE.test(env)) {
    throw new Error(`Invalid environment name "${env}": 2-8 lowercase letters/digits, starting with a letter (e.g. ci, qa, staging).`);
  }
  if (RESERVED_ENV_NAMES.includes(env)) {
    throw new Error(`"${env}" can't be an environment name: applications/<app>/${env}/ holds the app's shared values.`);
  }
}
