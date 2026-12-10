// Components "Verification": gate a deliverable on constraints before it is finalized. A range says
// what values are physically plausible; a command constraint runs a real check. Every violation is
// returned, and the feedback text tells the producer what to fix.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox, acceptanceFeedback, verifyAcceptance } from "@omega/core";

export async function main() {
  const root = mkdtempSync(join(tmpdir(), "acceptance-"));
  const sandbox = new LocalSandbox({ mode: "local", root });
  const quote = { parcel: { weightKg: 1200, costUsd: 18.5 }, label: "label.txt" }; // (1)
  writeFileSync(join(root, "label.txt"), "SHIP TO: A. Lovelace\n");

  const result = await verifyAcceptance(quote, [
    { kind: "range", path: "parcel.weightKg", min: 0.1, max: 70, label: "weight (kg)" }, // (2)
    { kind: "range", path: "parcel.costUsd", min: 1, max: 500 },
    {
      kind: "command", // (3)
      label: "label names a postcode",
      run: async () => {
        const ran = await sandbox.run({ command: "grep", args: ["-Eq", "[0-9]{5}", quote.label] });
        return { ok: ran.exitCode === 0, detail: `grep exit ${ran.exitCode}` };
      }
    }
  ]);
  console.log(`accepted: ${result.accepted}`);
  console.log(acceptanceFeedback(result).trimEnd()); // (4)
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
