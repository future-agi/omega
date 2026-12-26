import { isBridgeWorkflow } from "@omega/studio-adapter-bridge";
import { runRow } from "../runs/run-row.js";
import { isOmegaAgentWorkflow } from "../chat/omega-agent-admission.js";
import { fixtureMemoryWriter, memoryWritableScopes } from "../runs/memory-write.js";
import { readRunView } from "../threads/run-views.js";
import type { StudioRouteContext } from "./route.js";
import { runIdOf } from "./runs.js";

/** The same runtime, generation and identity resolution as GET memory. */
export async function runMemoryStore(context: StudioRouteContext) {
  const { state } = context;
  const run = await readRunView(state, runIdOf(context));
  const entry = run.entryId === null ? undefined : state.entries.get(run.entryId);
  const fixture = entry?.body?.fixture;
  const input = (await runRow(state.devStore.runStore.index, run.id))?.input;
  if (fixture === undefined || input === undefined || entry?.kind === "omega-agent" || entry?.kind === "bridge" ||
    isOmegaAgentWorkflow(fixture.workflow) || isBridgeWorkflow(fixture.workflow)) return undefined;
  if (state.dev !== undefined) {
    const recorded = await state.devStore.graphRecords.get(run.id);
    const hostEpoch = Object.hasOwn(state.dev, "hostEpoch") ? state.dev.hostEpoch : undefined;
    if (hostEpoch === undefined || recorded === undefined ||
      (Object.hasOwn(recorded, "hostEpoch") ? recorded.hostEpoch : undefined) !== hostEpoch || recorded.generation !== state.dev.info().generation) return undefined;
  }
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
