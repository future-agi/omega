// `DELETE /studio/v1/deployments/{deploymentId}/data`: erase this deployment's data (omega serve). Order matters:
//   1. the deployment is stopped, so no new work is admitted while it is erased (it stays stopped; resume lifts it);
//   2. the host's bridge database erase runs FIRST over the admin connection the child never sees (postgres-host.ts
//      eraseBridgePostgres: sessions, schema, grants, role; idempotent). Host erase is authoritative;
//   3. only then every thread is deleted, through the same path DELETE /studio/v1/threads/{id} uses.
// A failure at (2) or (3) answers the fixed `erase_incomplete` code with no value and KEEPS what was not erased, so a retry
// completes it. The answer and the receipt hold counts and one word, never a thread id, path, role, schema or database.
// Studio here has no workspace, organisation or lifecycle-purge erase: this route is its only tenant-data erase.

import { allowBridgeStarts, bridgeDataRoot, bridgeProcessDataDir, eraseBridgePostgres, stopAllBridgeProcesses } from "@omega/studio-adapter-bridge";
import { StudioProtocolError, type StudioDeploymentErased, type StudioEraseIncompleteStore } from "@omega/studio-protocol";
import { bridgeChildEnvironment } from "../boundary/bridge-child-environment.js";
import { decodePathSegment } from "../http/body.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import type { StudioRoute, StudioRouteContext } from "./route.js";
import { removeThread } from "./threads.js";

/** The typed failure: a closed `store` token in the error's details (StudioEraseIncompleteDetails), and the unchanged message. */
function incomplete(store: StudioEraseIncompleteStore): StudioProtocolError {
  return new StudioProtocolError("erase_incomplete", `erase_incomplete: ${store}`, 500, { store });
}

export async function eraseDeploymentData(context: StudioRouteContext): Promise<StudioDeploymentErased> {
  const { state } = context;
  const requested = decodePathSegment(context.params.deploymentId ?? "", "deployment id");
  const deployment = state.identity.mode === "serve" ? state.identity.deployment : undefined;
  if (deployment === undefined || deployment === null || deployment.name !== requested) throw new StudioProtocolError("not_found", "Deployment not found", 404);
  if (state.controls.deploymentStop.state().stopped === null) {
    await state.controls.deploymentStop.stop({ by: studioReceiptActor(context), reason: "Deployment data erase", cancelInFlight: true });
  }
  // The deployment's bridge children are stopped BEFORE the host erase, and none may start while it runs: those of the worker
  // when the project runs in one, and any started in this process. Starts are refused (counted) first, so the matching allow
  // always runs in the finally, even when a stop fails.
  const lifecycle = state.dev?.bridgeLifecycle?.bind(state.dev);
  try {
    try { await stopAllBridgeProcesses({ refuseStarts: true }); if (lifecycle !== undefined) await lifecycle("stop"); } catch { throw incomplete("bridge_postgres"); }
    let bridgePostgres: StudioDeploymentErased["bridgePostgres"];
    try {
      const eraseEnvironment = bridgeChildEnvironment({ launch: state.launchEnvironment ?? {}, applied: {}, session: {} });
      const erased = await eraseBridgePostgres({
        environment: eraseEnvironment, dataDir: bridgeProcessDataDir(bridgeDataRoot(state.project.root, eraseEnvironment)), cwd: state.project.root
      });
      bridgePostgres = erased ? "erased" : "not_configured";
    } catch { throw incomplete("bridge_postgres"); }
    let threadsDeleted = 0, threadsKept = 0;
    for (const thread of state.devStore.threads.list()) {
      try { await removeThread(state, thread.id, false, undefined, undefined, undefined, false, bridgePostgres === "erased"); threadsDeleted += 1; } catch { threadsKept += 1; }
    }
    if (threadsKept > 0) throw incomplete("threads");
    return { deploymentId: requested, threadsDeleted, threadsKept, bridgePostgres };
  } finally {
    allowBridgeStarts();
    if (lifecycle !== undefined) await lifecycle("allow").catch(() => undefined);
  }
}

export const deploymentEraseRoutes: readonly StudioRoute[] = [
  {
    method: "DELETE", path: "/studio/v1/deployments/{deploymentId}/data", group: "api", operationId: "eraseDeploymentData",
    async handle(context) { context.reply.json(200, await eraseDeploymentData(context)); }
  }
];
