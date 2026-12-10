// AdmitInput: one tool result offered to a ContextAdmissionGate. `key` decides which results count
// as the same read, and so which re-reads are admitted whole.
import { admissionKey, ContextAdmissionGate } from "@omega/core";

const table = (quarter: string) => `${quarter} figures: ${"12, 40, 7; ".repeat(700)}`;

export async function main() {
  const byTool = new ContextAdmissionGate();
  const q3 = byTool.admit({ tool: "read_table", content: table("Q3"), turn: 1 }); // (1)
  const q4 = byTool.admit({ tool: "read_table", content: table("Q4"), turn: 2 });

  const byArgs = new ContextAdmissionGate();
  const key = (quarter: string) => admissionKey("read_table", { quarter }); // (2)
  const read = (quarter: string, turn: number) =>
    byArgs.admit({ tool: "read_table", key: key(quarter), content: table(quarter), turn });
  const q3Keyed = read("Q3", 1);
  const q4Keyed = read("Q4", 2);
  const q3Again = read("Q3", 3);

  return {
    byTool: [q3.mode, q4.mode],
    byArgs: [q3Keyed.mode, q4Keyed.mode, q3Again.mode],
    key: key("Q3")
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
