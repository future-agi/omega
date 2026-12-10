// Components "Verification", smallest working example: a verifier model writes a check for a
// deliverable, the check runs in a sandbox against the real file, and the verdict comes from what
// the check printed, not from any agent's opinion.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox, createProviderFromModel, runExecutedRealityGate } from "@omega/core";

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const root = mkdtempSync(join(tmpdir(), "reality-gate-"));
  writeFileSync(join(root, "invoice.json"), JSON.stringify({ lines: [40, 2.5], total: 45 }));
  const sandbox = new LocalSandbox({ mode: "local", root }); // (1)

  const gate = await runExecutedRealityGate({
    instruction: "invoice.json must have a total equal to the sum of its lines.", // (2)
    deliverableContext: "invoice.json in the working directory, shaped { lines: number[], total: number }",
    model: createProviderFromModel(model), // (3)
    execute: async (script) => { // (4)
      await sandbox.writeFile("check", script);
      await sandbox.run({ command: "chmod", args: ["+x", "check"] });
      const ran = await sandbox.run({ command: "./check" });
      return { exitCode: ran.exitCode, stdout: ran.stdout, stderr: ran.stderr };
    }
  });
  console.log(`verdict:  ${gate.verdict}`);
  console.log(`evidence: ${gate.evidence.trim().split("\n").at(-1)}`);
  const check = gate.authoredCheck ?? "";
  console.log(`check:    ${check.length} chars, starting ${check.split("\n")[0]}`);
  return gate;
}

if (process.argv[1] === import.meta.filename) await main();
