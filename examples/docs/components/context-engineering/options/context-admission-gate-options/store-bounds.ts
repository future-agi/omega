// ContextAdmissionGateOptions, store group: how many stored bodies the gate keeps, and how it counts
// the re-reads that earn full admission.
import { ContextAdmissionGate } from "@omega/core";

const table = (label: string) => `${label}: ${"row of figures; ".repeat(300)}end.`;

/** Admit the same result twice, with `between` other reads in the middle: is the second whole? */
function secondReadIsWhole(gate: ContextAdmissionGate, between: number): boolean {
  const read = { tool: "read_table", key: "read_table:q3", content: table("Q3") };
  gate.admit({ ...read, turn: 0 });
  for (let i = 0; i < between; i += 1) {
    gate.admit({ tool: "read_notes", key: `read_notes:${i}`, content: "Short note.", turn: 0 });
  }
  const again = gate.admit({ ...read, turn: 1 });
  return again.mode === "promoted-full";
}

export async function main() {
  const oneEntry = new ContextAdmissionGate({ admitFullMaxChars: 1_000, maxEntries: 1 }); // (1)
  const q3 = oneEntry.admit({ tool: "read_table", key: "read:q3", content: table("Q3"), turn: 0 });
  oneEntry.admit({ tool: "read_table", key: "read:q4", content: table("Q4"), turn: 0 });
  const evicted = oneEntry.expand({ id: q3.id!, turn: 1 });

  const small = new ContextAdmissionGate({
    admitFullMaxChars: 1_000,
    maxStoredChars: 10_000 // (2)
  });
  const q1 = small.admit({ tool: "read", key: "read:q1", content: table("Q1").repeat(2), turn: 0 });
  small.admit({ tool: "read", key: "read:q2", content: table("Q2").repeat(2), turn: 0 });
  const overBudget = small.expand({ id: q1.id!, turn: 1 });

  const gate = (options: { halveEvery?: number; sketchMaxKeys?: number } = {}) =>
    new ContextAdmissionGate({ admitFullMaxChars: 1_000, ...options });
  return {
    evicted,
    overBudget,
    byDefault: secondReadIsWhole(gate(), 0),
    halvedEachTwo: secondReadIsWhole(gate({ halveEvery: 2 }), 0), // (3)
    sixteenBetweenByDefault: secondReadIsWhole(gate(), 16),
    sixteenKeys: secondReadIsWhole(gate({ sketchMaxKeys: 16 }), 16) // (4)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
