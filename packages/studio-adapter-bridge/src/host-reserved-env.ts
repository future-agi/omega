import {
  BRIDGE_CHILD_GID_VARIABLE, BRIDGE_CHILD_UID_VARIABLE, BRIDGE_PLATFORM_PROVISIONED_VARIABLE, BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE, BRIDGE_POSTGRES_CHILD_FILE_VARIABLE,
  BRIDGE_POSTGRES_KEY_PATH_VARIABLE, BRIDGE_POSTGRES_PYTHON_VARIABLE, BRIDGE_PROXY_VARIABLES, BRIDGE_SERDE_SINGLE_TENANT_VARIABLE
} from "./postgres-host.js";
import {
  BRIDGE_DATA_VARIABLE, BRIDGE_DEBUG_PORT_VARIABLE, BRIDGE_DEBUG_WAIT_VARIABLE, BRIDGE_PORT_VARIABLE, BRIDGE_PROTOCOL_VARIABLE, BRIDGE_SERDE_RESTRICTED_VARIABLE, BRIDGE_TOKEN_VARIABLE
} from "./protocol.js";
import { BRIDGE_DEPLOY_DECLARED_ENV_VARIABLE, BRIDGE_ENV_PASSTHROUGH_VARIABLE } from "./process.js";

/** The layout child-identity marker serve and Studio set for a layout child (the same name as agent-server's LAYOUT_H_WORKER_VARIABLE). */
const LAYOUT_CHILD_IDENTITY_VARIABLE = "OMEGA_LAYOUT_H_CHILD_IDENTITY";
/** Read by the Python bridge registry: a test fault-injection knob a deployment cannot set. */
const BRIDGE_TEST_ROLLBACK_FAULT_VARIABLE = "OMEGA_BRIDGE_TEST_ROLLBACK_FAULT";
/** Read by the Python bridge's Postgres read helpers: a test switch a deployment cannot set. */
const BRIDGE_TEST_POSTGRES_VARIABLE = "OMEGA_BRIDGE_TEST_POSTGRES";

/**
 * Every exact env name the bridge host reserves: each OMEGA_BRIDGE_* name the bridge, serve, Studio, the Node bridge runtime and the
 * Python bridge read or set, the layout child-identity marker, and the 8 platform proxy names in both cases. A deployment image build
 * blanks these in its final stage, so a project's base image cannot carry host configuration into serve's environment.
 * host-reserved-env.test.ts fails when that code reads a literal OMEGA_BRIDGE_* name this list lacks.
 */
export const BRIDGE_HOST_RESERVED_ENV_NAMES: readonly string[] = Object.freeze([
  BRIDGE_PORT_VARIABLE, BRIDGE_TOKEN_VARIABLE, BRIDGE_DATA_VARIABLE, BRIDGE_PROTOCOL_VARIABLE, BRIDGE_DEBUG_PORT_VARIABLE, BRIDGE_DEBUG_WAIT_VARIABLE,
  BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE, BRIDGE_POSTGRES_KEY_PATH_VARIABLE, BRIDGE_POSTGRES_PYTHON_VARIABLE, BRIDGE_POSTGRES_CHILD_FILE_VARIABLE,
  BRIDGE_PLATFORM_PROVISIONED_VARIABLE, BRIDGE_CHILD_UID_VARIABLE, BRIDGE_CHILD_GID_VARIABLE,
  BRIDGE_SERDE_SINGLE_TENANT_VARIABLE, BRIDGE_SERDE_RESTRICTED_VARIABLE, BRIDGE_ENV_PASSTHROUGH_VARIABLE, BRIDGE_DEPLOY_DECLARED_ENV_VARIABLE,
  BRIDGE_TEST_ROLLBACK_FAULT_VARIABLE, BRIDGE_TEST_POSTGRES_VARIABLE,
  LAYOUT_CHILD_IDENTITY_VARIABLE,
  ...BRIDGE_PROXY_VARIABLES
]);

const BRIDGE_PREFIX = "OMEGA_BRIDGE_";
const PROXY_NAMES_LOWER: ReadonlySet<string> = new Set(BRIDGE_PROXY_VARIABLES.map((name) => name.toLowerCase()));

/**
 * Whether the bridge host reserves an env name: a member of BRIDGE_HOST_RESERVED_ENV_NAMES, any other name with the OMEGA_BRIDGE_ prefix
 * (so a later host name is reserved before the list names it), or a proxy name in any letter case.
 */
export function isBridgeHostReservedEnvName(name: string): boolean {
  return BRIDGE_HOST_RESERVED_ENV_NAMES.includes(name) || name.startsWith(BRIDGE_PREFIX) || PROXY_NAMES_LOWER.has(name.toLowerCase());
}
