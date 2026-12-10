// Anchor an event log's hash chain outside the log. `verifyChain()` proves the events that loaded
// are consistent; a head recorded elsewhere also proves that none were cut off or rewritten.
import { createMemoryEventLog, createMemoryScopeRef, type MemoryEventLog } from "@omega/memory";

export interface ChainHead {
  readonly seq: number;
  readonly eventHash: string;
}

/** The newest event's position and hash. Store it where the log's host cannot write. */
export function chainHead(log: MemoryEventLog): ChainHead {
  const last = log.list().at(-1);
  if (last === undefined) throw new Error("The log is empty.");
  return { seq: last.seq, eventHash: last.eventHash };
}

/** Check a log against a head recorded earlier: consistent, and still holding that event. */
export function checkAgainstHead(log: MemoryEventLog, head: ChainHead): string {
  const chain = log.verifyChain(); // (1)
  if (!chain.ok) return `chain broken at seq ${chain.brokenAtSeq} (${chain.reason})`;
  const event = log.list().find((candidate) => candidate.seq === head.seq);
  if (event === undefined) {
    return `seq ${head.seq} is missing: events were cut off the end`; // (2)
  }
  if (event.eventHash !== head.eventHash) {
    return `seq ${head.seq} has another hash: history was rewritten`; // (3)
  }
  return `ok: ${chain.checkedEvents} events, complete up to seq ${head.seq}`;
}

export async function main() {
  const log = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
  const producer = { id: "desk", source: "user" } as const;
  log.append({ kind: "observe", scope, producer, content: { text: "one" } });
  const head = chainHead(log);
  log.append({ kind: "observe", scope, producer, content: { text: "two" } });
  const verdict = checkAgainstHead(log, head);
  console.log(verdict);
  return { head, verdict };
}

if (process.argv[1] === import.meta.filename) await main();
