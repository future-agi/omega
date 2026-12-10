import { createMemoryScopeRef, createMemoryWriteGate } from "@omega/memory";

export async function main() {
  const gate = createMemoryWriteGate(); // (1)
  const scope = createMemoryScopeRef({ id: "user-alice", scope: "user", userId: "alice" });

  const contact = gate.screen({ scope, content: { text: "Alice's email is alice@example.com." } });
  const secret = gate.screen({ scope, content: { text: "Deploy with key AKIAIOSFODNN7EXAMPLE." } });

  for (const [label, result] of [["contact", contact], ["secret", secret]] as const) {
    console.log(`${label}: verdict ${result.verdict}, blocked ${result.blocked}`); // (2)
    for (const finding of result.findings) {
      console.log(`  ${finding.detector} (${finding.class}): ${finding.redactedPreview}`); // (3)
    }
    console.log(`  safe copy: ${result.content.text}`); // (4)
  }
  return { contact, secret };
}

if (process.argv[1] === import.meta.filename) await main();
