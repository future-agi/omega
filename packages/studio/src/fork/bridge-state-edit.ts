// Whether a workflow is a LangGraph bridge entry that takes a native state edit at an earlier root checkpoint of its
// thread: one concern, read from the workflow's own metadata. The thread-state route admits exactly these, and the entry
// view advertises exactly these (`bridgeStateEdit`), so the page offers an edit only where the server would take it.
import { STUDIO_BRIDGE_STATE_EDIT_VALUE } from "@omega/studio-protocol";

const own = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;

/** `metadata` is the entry workflow's `metadata`. */
export function takesBridgeStateEdit(metadata: unknown): boolean {
  return own(metadata, "bridgeCheckpointReplay") === "idle-root-sdk-v1"
    && own(metadata, "bridgeFramework") === "langgraph"
    && own(metadata, "bridgeState") === "native"
    && own(metadata, "bridgeStateEdit") === STUDIO_BRIDGE_STATE_EDIT_VALUE;
}

/**
 * Whether the workflow is a LangGraph bridge entry whose process applies a state-edit fork natively and continues it: its
 * metadata carries `bridgeStateEditContinue` (any value but absent, null or false: present is capable).
 */
export function takesBridgeEditedFork(metadata: unknown): boolean {
  const value = own(metadata, "bridgeStateEditContinue");
  return own(metadata, "bridgeFramework") === "langgraph" && value !== undefined && value !== null && value !== false;
}
