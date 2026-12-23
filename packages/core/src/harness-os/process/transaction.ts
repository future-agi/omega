import { AgentProcessError } from "./errors.js";
import {
  AGENT_PROCESS_SNAPSHOT_VERSION,
  OMEGA_AGENT_PROCESS_KERNEL_SNAPSHOT_PROTOCOL,
  cloneRecord,
  type AgentProcessKernelSnapshot
} from "./snapshot.js";
import type { AgentProcessKernel, AgentProcessRecord, AgentProcessTransition } from "./types.js";

interface ProcessTransactionParticipant {
  stage(): { kernel: AgentProcessKernel; snapshot(): AgentProcessKernelSnapshot; publish(): void };
  notify(transition: AgentProcessTransition): void;
}

// Internal capability, deliberately absent from the public process-kernel barrel. Snapshot/restore
// alone cannot preserve an injected clock, default policy, listeners and spend-source indexes.
const participants = new WeakMap<AgentProcessKernel, ProcessTransactionParticipant>();
const active = new WeakSet<AgentProcessKernel>();

export function registerProcessTransaction(kernel: AgentProcessKernel, participant: ProcessTransactionParticipant): void {
  participants.set(kernel, participant);
}

const liveRecords = new WeakMap<AgentProcessKernelSnapshot, readonly AgentProcessRecord[]>();

/**
 * The snapshot one save gets. Whoever reads `processes` gets copies, made at that moment, so a store that edits what
 * it is given never edits the process table. A store that only turns the records into text asks
 * `liveSnapshotRecords` and nothing is copied: a copy of every record cost time for every event ever recorded.
 */
export function createSaveSnapshot(capturedAt: string, records: readonly AgentProcessRecord[]): AgentProcessKernelSnapshot {
  const snapshot: AgentProcessKernelSnapshot = {
    protocol: OMEGA_AGENT_PROCESS_KERNEL_SNAPSHOT_PROTOCOL,
    version: AGENT_PROCESS_SNAPSHOT_VERSION,
    capturedAt,
    processes: []
  };
  let given: readonly AgentProcessRecord[] | undefined;
  Object.defineProperty(snapshot, "processes", {
    get: () => {
      liveRecords.delete(snapshot);
      return (given ??= records.map(cloneRecord));
    },
    set: (processes: readonly AgentProcessRecord[]) => {
      if (Object.isFrozen(snapshot)) throw new TypeError("Cannot assign to read only property 'processes' of a frozen snapshot");
      liveRecords.delete(snapshot);
      given = processes;
    },
    enumerable: true,
    configurable: true
  });
  // Printed, it shows its records like any other object.
  Object.defineProperty(snapshot, Symbol.for("nodejs.util.inspect.custom"), { value: () => ({ ...snapshot }) });
  liveRecords.set(snapshot, records);
  return snapshot;
}

/** The table's own records behind a snapshot nobody has read or changed yet. They are for reading only. */
export function liveSnapshotRecords(snapshot: AgentProcessKernelSnapshot): readonly AgentProcessRecord[] | undefined {
  return liveRecords.get(snapshot);
}

/** Stage without changing the live table; persist before publishing either records or transitions. */
export function transactAgentProcessKernel<T>(
  kernel: AgentProcessKernel,
  mutate: (staged: AgentProcessKernel) => T,
  persist: (snapshot: AgentProcessKernelSnapshot) => void
): T {
  const participant = participants.get(kernel);
  if (participant === undefined) {
    throw new AgentProcessError("invalid_argument", "Durable mutations require a transaction-capable process kernel.");
  }
  if (active.has(kernel)) {
    throw new AgentProcessError("invalid_argument", "Reentrant process transaction during snapshot persistence.");
  }
  active.add(kernel);
  const transitions: AgentProcessTransition[] = [];
  let result: T;
  try {
    const staged = participant.stage();
    if (staged.kernel.onTransition === undefined) {
      throw new AgentProcessError("invalid_argument", "Staged process kernel cannot capture transitions.");
    }
    staged.kernel.onTransition((transition) => transitions.push(transition));
    result = mutate(staged.kernel);
    persist(staged.snapshot());
    staged.publish();
  } finally {
    active.delete(kernel);
  }
  // Subscribers may synchronously re-enter only after the committed maps are installed. Delivery
  // still uses the original kernel's listener registry and its existing exception isolation.
  for (const transition of transitions) participant.notify(transition);
  return result;
}
