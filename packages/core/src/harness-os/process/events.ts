/**
 * The append-only process event log and its sequencing. `seq` starts at 0 and increases by exactly
 * 1; ordering is insertion order, never the `at` timestamp (synchronous callers share a millisecond).
 */

import { createId } from "../../id.js";
import { cleanObject } from "./internal.js";
import type { AgentProcessEvent, AgentProcessRecord } from "./types.js";

/** Protocol tag stamped on every process lifecycle/spend event. */
export const OMEGA_AGENT_PROCESS_EVENT_PROTOCOL = "omega-agent-process-event/v0" as const;

/**
 * Append one event to `record`, minting its protocol/id/seq/processId/at and returning a new record
 * with the event pushed. `seq` is `record.events.length` (0-based, +1 each append); `at` comes from
 * the injected `iso` clock. Undefined fields are stripped so snapshots stay clean.
 */
export function appendProcessEvent(
  record: AgentProcessRecord,
  input: Omit<AgentProcessEvent, "protocol" | "id" | "seq" | "processId" | "at">,
  iso: () => string
): AgentProcessRecord {
  const event: AgentProcessEvent = cleanObject({
    protocol: OMEGA_AGENT_PROCESS_EVENT_PROTOCOL,
    id: createId("agent_process_evt"),
    seq: record.events.length,
    processId: record.ref.id,
    at: iso(),
    ...input
  }) as AgentProcessEvent;
  return { ...record, events: [...record.events, event] };
}
