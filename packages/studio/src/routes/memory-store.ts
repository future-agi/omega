import { isBridgeWorkflow } from "@omega/studio-adapter-bridge";
import { StudioProtocolError } from "@omega/studio-protocol";
import { isOmegaAgentWorkflow } from "../chat/omega-agent-admission.js";
import { MEMORY_OF_EARLIER_CODE } from "../runs/memory-list.js";
import { fixtureMemoryWriter, memoryWritableScopes } from "../runs/memory-write.js";
import { readRunView } from "../threads/run-views.js";
import type { StudioRouteContext } from "./route.js";
import { runIdOf } from "./runs.js";

/**
 * Whether the code that is loaded now is the code of this run. Generations repeat after a host restart, so both the host epoch
 * and the generation must match. `unknown`: nothing was recorded about it.
 */
export async function codeOfRun({ state }: Pick<StudioRouteContext, "state">, runId: string): Promise<"loaded" | "earlier" | "unknown"> {
  if (state.dev === undefined) return "loaded";
  const recorded = await state.devStore.graphRecords.get(runId);
  const hostEpoch = Object.hasOwn(state.dev, "hostEpoch") ? state.dev.hostEpoch : undefined;
  if (hostEpoch === undefined || recorded === undefined) return "unknown";
  return (Object.hasOwn(recorded, "hostEpoch") ? recorded.hostEpoch : undefined) === hostEpoch && recorded.generation === state.dev.info().generation ? "loaded" : "earlier";
}

/** The same runtime, generation and identity resolution as GET memory. */
export async function runMemoryStore(context: StudioRouteContext) {
  const { state } = context;
  const run = await readRunView(state, runIdOf(context));
  const entry = run.entryId === null ? undefined : state.entries.get(run.entryId);
  const fixture = entry?.body?.fixture;
  const input = (await state.devStore.runStore.index.get(run.id))?.input;
  if (fixture === undefined || input === undefined || entry?.kind === "omega-agent" || entry?.kind === "bridge" ||
    isOmegaAgentWorkflow(fixture.workflow) || isBridgeWorkflow(fixture.workflow)) return undefined;
  const code = await codeOfRun(context, run.id);
  if (code === "earlier" && !MEMORY_OF_EARLIER_CODE.available) throw new StudioProtocolError("memory_unavailable", MEMORY_OF_EARLIER_CODE.reason, 409);
  if (code !== "loaded") return undefined;
  const sessionId = (Object.hasOwn(input, "sessionId") ? input.sessionId : undefined) ?? run.threadId;
  const ownerId = Object.hasOwn(input, "userId") ? input.userId : undefined;
  const workspaceId = Object.hasOwn(input, "workspaceId") ? input.workspaceId : undefined;
  const orgId = Object.hasOwn(input, "orgId") ? input.orgId : undefined;
  const agentId = entry?.body?.agent?.id;
  const identity = { ...(sessionId === null ? {} : { sessionId }),
    ...(ownerId === undefined ? {} : { ownerId }), ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(orgId === undefined ? {} : { orgId }), ...(agentId === undefined ? {} : { agentId }) };
  const write = fixtureMemoryWriter(fixture, identity);
  return write === undefined ? undefined : { write, identity, writableScopes: memoryWritableScopes(identity) };
}
