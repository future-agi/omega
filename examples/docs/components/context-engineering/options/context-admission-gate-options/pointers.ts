// ContextAdmissionGateOptions, admission group: when a tool result becomes a pointer, what the
// pointer shows, when a re-read is admitted whole, and how much omega_expand returns. The runtime
// calls admit() for every tool result and expand() for omega_expand; here they are called directly.
import { ContextAdmissionGate, type AdmissionEvent } from "@omega/core";

const table = (label: string) => `${label}: ${"row of figures; ".repeat(300)}end.`;

export async function main() {
  const events: AdmissionEvent["kind"][] = [];
  const gate = new ContextAdmissionGate({
    admitFullMaxChars: 1_000, // (1)
    headChars: 200, // (2)
    tailChars: 50,
    promoteAtRefs: 2, // (3)
    promotedFullMaxChars: 10_000,
    expandMaxChars: 2_000, // (4)
    onEvent: (event) => events.push(event.kind) // (5)
  });
  const small = gate.admit({ tool: "read_notes", content: "Short note.", turn: 0 });
  const read = { tool: "read_table", key: "read_table:q3", content: table("Q3") };
  const first = gate.admit({ ...read, turn: 0 });
  const again = gate.admit({ ...read, turn: 1 });
  const expanded = gate.expand({ id: first.id!, turn: 1 });
  return { small, first, again, expanded, events };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
