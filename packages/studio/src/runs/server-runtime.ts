// The runtime identity this server's runs are executed under, when it is a managed revision (undefined for a legacy server).
// A write to a run store URL that belongs to a managed owner commits in that deployment's revision gate, so it needs this.

import type { RuntimeIdentity } from "../store/revision-ownership.js";
import type { StudioServerState } from "../routes/route.js";

export function serverRuntime(state: Pick<StudioServerState, "executions">): RuntimeIdentity | undefined {
  return [...state.executions.values()].find((execution) => Object.hasOwn(execution, "runtime") && execution.runtime !== undefined)?.runtime;
}
