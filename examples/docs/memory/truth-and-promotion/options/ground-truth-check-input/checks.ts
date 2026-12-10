// GroundTruthCheckInput: one check inside a receipt, with its evidence.
import { createGroundTruthReceipt, type GroundTruthCheckInput } from "@omega/memory";

const subject = { kind: "code", id: "fix-login-timeout" };
const verifier = {
  id: "ci", kind: "execution" as const, trustTier: "strong" as const, independent: true
};

export async function main() {
  const check: GroundTruthCheckInput = {
    id: "login-suite", // (1)
    status: "passed",
    assertions: ["the login suite exits 0", " the login suite exits 0 ", ""], // (2)
    oracleKind: "execution", // (3)
    trustTier: "strong",
    evidenceRefs: ["artifact:junit.xml", "artifact:junit.xml"],
    command: { // (4)
      command: ["pnpm", "test", "--filter", "login"], exitCode: 0, durationMs: 8400
    },
    summary: "42 tests passed.",
    metadata: { shard: 3 }
  };
  const [stored] = createGroundTruthReceipt({ subject, verifier, checks: [check] }).checks;
  console.log(`assertions: ${JSON.stringify(stored?.assertions)}`);
  console.log(`evidenceRefs: ${JSON.stringify(stored?.evidenceRefs)}`);
  const command = stored?.command;
  console.log(`command: ${command?.command.join(" ")} -> exit ${command?.exitCode}`);

  const refusals: Record<string, string> = {};
  for (const [label, bad] of [
    ["no assertion", { ...check, assertions: [" "] }],
    ["blank id", { ...check, id: "  " }],
    ["empty command", { ...check, command: { command: [] } }]
  ] as const) {
    try {
      createGroundTruthReceipt({ subject, verifier, checks: [bad] });
    } catch (error) {
      refusals[label] = (error as Error).message; // (5)
    }
  }
  for (const [label, message] of Object.entries(refusals)) console.log(`${label}: ${message}`);
  return { stored, refusals };
}

if (process.argv[1] === import.meta.filename) await main();
