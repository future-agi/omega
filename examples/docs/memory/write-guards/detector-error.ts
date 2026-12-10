// A detector that throws becomes a detector-error finding, and by default the write is refused.
import { createMemoryScopeRef, createMemoryWriteGate, type GuardDetector } from "@omega/memory";

export async function main() {
  const broken: GuardDetector = {
    id: "custom.broken",
    class: "poison",
    scan() {
      throw new Error("pattern engine failed"); // (1)
    }
  };
  const scope = createMemoryScopeRef({ id: "user-alice", scope: "user", userId: "alice" });
  const result = createMemoryWriteGate({ extraDetectors: [broken] })
    .screen({ scope, content: { text: "A harmless sentence." } });

  const [finding] = result.findings;
  const by = result.blockedBy.join(", ");
  console.log(`verdict ${result.verdict}, blocked ${result.blocked}, by ${by}`); // (2)
  console.log(`finding: ${finding?.class}, ${finding?.redactedPreview}, "${finding?.message}"`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
