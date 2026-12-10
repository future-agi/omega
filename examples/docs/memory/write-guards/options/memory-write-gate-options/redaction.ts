// MemoryWriteGateOptions.redactSecrets and redactPii: what the returned safe copy keeps.
import { createMemoryScopeRef, createMemoryWriteGate } from "@omega/memory";

const scope = createMemoryScopeRef({ id: "user-alice", scope: "user", userId: "alice" });
const content = {
  text: "Card 4111 1111 1111 1111, token xoxb-EXAMPLE-EXAMPLE-EXAMPLE",
  data: { contact: { email: "alice@example.com" } }
};

export async function main() {
  const copies: Record<string, unknown> = {};
  for (const [label, options] of [
    ["defaults", {}], // (1)
    ["redactPii: false", { redactPii: false }], // (2)
    ["redactSecrets: false", { redactSecrets: false, blockOn: { secrets: false } }] // (3)
  ] as const) {
    const result = createMemoryWriteGate(options).screen({ scope, content });
    copies[label] = result.content;
    console.log(`${label}: ${JSON.stringify(result.content)}`);
  }
  return copies;
}

if (process.argv[1] === import.meta.filename) await main();
