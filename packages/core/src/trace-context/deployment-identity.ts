/**
 * Which deployment, revision and environment a process serves, and where its runs come from, read from
 * the environment a deploy gives the container (SPEC 5.1).
 *
 * One concern: these five names and the span attributes they become.
 *   - `OMEGA_DEPLOY_NAME` and `OMEGA_DEPLOY_REVISION` are stamped into the image by `omega deploy`
 *     (the Dockerfile's `ENV` line, `@omega/agent-server`).
 *   - `OMEGA_DEPLOY_ID`, `OMEGA_DEPLOY_ENV` and `OMEGA_RUN_SOURCE` are injected at container start by the
 *     control plane (EE `project-deployments/env/identity.ts`; `OMEGA_RUN_SOURCE=check` for check runs).
 * Each becomes an `omega.deployment.*` or `omega.run.source` attribute on every span the Future AGI sink
 * sends. A value that is blank, has whitespace or control characters, is longer than 128 characters,
 * or (the revision) is not a whole number from 1, is left out rather than guessed. With none of the five
 * set, nothing is added.
 *
 * Pure: reads only the environment object it is given.
 */

import type { JsonObject } from "../types.js";

/** The environment variables a deployment's identity is read from. */
export const DEPLOYMENT_IDENTITY_ENV = {
  id: "OMEGA_DEPLOY_ID",
  name: "OMEGA_DEPLOY_NAME",
  revision: "OMEGA_DEPLOY_REVISION",
  environment: "OMEGA_DEPLOY_ENV",
  runSource: "OMEGA_RUN_SOURCE"
} as const;

/** The span attributes a deployment's identity is stamped as. */
export const DEPLOYMENT_IDENTITY_ATTRIBUTES = {
  id: "omega.deployment.id",
  name: "omega.deployment.name",
  revision: "omega.deployment.revision",
  environment: "omega.deployment.environment",
  runSource: "omega.run.source"
} as const;

/** What {@link resolveDeploymentIdentity} read. Every field is optional; at least one is present. */
export interface DeploymentIdentity {
  /** `OMEGA_DEPLOY_ID`: the control plane's deployment id, such as `dep-0123456789abcdef`. */
  readonly id?: string;
  /** `OMEGA_DEPLOY_NAME`: the deployment's name, such as `support-agent`. */
  readonly name?: string;
  /** `OMEGA_DEPLOY_REVISION`: the revision number, from 1. */
  readonly revision?: number;
  /** `OMEGA_DEPLOY_ENV`: the environment the revision serves, such as `production` or `preview`. */
  readonly environment?: string;
  /** `OMEGA_RUN_SOURCE`: where runs come from, such as `api`, `studio`, `console` or `check`. */
  readonly runSource?: string;
}

type Env = Readonly<Record<string, string | undefined>>;

const LABEL = /^[\x21-\x7e]{1,128}$/;
const REVISION = /^[1-9][0-9]{0,8}$/;

/**
 * Reads a deployment's identity from the environment.
 *
 * @param env - The environment to read. Defaults to `process.env`.
 * @returns The identity, or `undefined` when none of the five variables holds a usable value.
 */
export function resolveDeploymentIdentity(env: Env = process.env): DeploymentIdentity | undefined {
  // Read by name, so the environment reference cites these lines (DEPLOYMENT_IDENTITY_ENV lists the same names).
  const id = label(env.OMEGA_DEPLOY_ID);
  const name = label(env.OMEGA_DEPLOY_NAME);
  const revisionText = env.OMEGA_DEPLOY_REVISION?.trim() ?? "";
  const revision = REVISION.test(revisionText) ? Number(revisionText) : undefined;
  const environment = label(env.OMEGA_DEPLOY_ENV);
  const runSource = label(env.OMEGA_RUN_SOURCE);
  const identity: DeploymentIdentity = {
    ...(id !== undefined ? { id } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(revision !== undefined ? { revision } : {}),
    ...(environment !== undefined ? { environment } : {}),
    ...(runSource !== undefined ? { runSource } : {})
  };
  return Object.keys(identity).length === 0 ? undefined : identity;
}

/**
 * The span attributes for an identity: `omega.deployment.id`, `.name`, `.revision` (a number),
 * `.environment` and `omega.run.source`, each only when its value is known.
 */
export function deploymentIdentityAttributes(identity: DeploymentIdentity | undefined): JsonObject {
  if (identity === undefined) return {};
  const attributes: JsonObject = {};
  if (identity.id !== undefined) attributes[DEPLOYMENT_IDENTITY_ATTRIBUTES.id] = identity.id;
  if (identity.name !== undefined) attributes[DEPLOYMENT_IDENTITY_ATTRIBUTES.name] = identity.name;
  if (identity.revision !== undefined) attributes[DEPLOYMENT_IDENTITY_ATTRIBUTES.revision] = identity.revision;
  if (identity.environment !== undefined) attributes[DEPLOYMENT_IDENTITY_ATTRIBUTES.environment] = identity.environment;
  if (identity.runSource !== undefined) attributes[DEPLOYMENT_IDENTITY_ATTRIBUTES.runSource] = identity.runSource;
  return attributes;
}

/** `r<n>` for an identity with a revision, the `service.version` other OpenTelemetry tools read. */
export function deploymentServiceVersion(identity: DeploymentIdentity | undefined): string | undefined {
  return identity?.revision === undefined ? undefined : `r${identity.revision}`;
}

function label(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && LABEL.test(trimmed) ? trimmed : undefined;
}
