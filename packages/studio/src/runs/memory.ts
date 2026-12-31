import type { MemoryScopeIdentity } from "@omega/core";
import { isBridgeWorkflow } from "@omega/studio-adapter-bridge";
import type { StudioRunMemory } from "@omega/studio-protocol";
import { isOmegaAgentWorkflow } from "../chat/omega-agent-admission.js";
import type { StudioWorkflowFixture } from "../server.js";
import { listRuntimeMemory, MEMORY_OF_EARLIER_CODE, MEMORY_UNAVAILABLE, type StudioRunMemorySearch } from "./memory-list.js";

export { MEMORY_OF_EARLIER_CODE, MEMORY_UNAVAILABLE, type StudioRunMemorySearch };

/** Shared by local routes: refuse agent and bridge workflows, then read the runtime store. */
export async function listFixtureMemory(fixture: StudioWorkflowFixture | undefined, identity: MemoryScopeIdentity, search?: StudioRunMemorySearch): Promise<StudioRunMemory> {
  if (fixture === undefined || isOmegaAgentWorkflow(fixture.workflow) || isBridgeWorkflow(fixture.workflow)) return MEMORY_UNAVAILABLE;
  return listRuntimeMemory(fixture, identity, search);
}
