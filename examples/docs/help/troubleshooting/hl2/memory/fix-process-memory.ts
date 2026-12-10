// ctx.memory belongs to one process, and every start() is a new process. Keep what the next run
// needs in a scope you name, written through harness.os.memory and read through a memory view.
import { createMemoryScopeRef, type HarnessHandle } from "@omega/core";

const NOTES = createMemoryScopeRef({ id: "agent:noter", scope: "agent", agentId: "noter" }); // (1)

export async function main(harness: HarnessHandle) {
  const noter = harness.defineAgentProcess({
    name: "noter",
    main: async () => {
      const view = harness.defineMemoryView({
        id: "noter-notes",
        scope: NOTES,
        includeUnverified: true
      });
      const seen = view.entries().map((entry) => entry.text); // (2)
      harness.os.memory.append({
        kind: "observe",
        scope: NOTES,
        producer: { id: "noter", source: "runtime" },
        content: { text: "the build cache lives in .cache/" }
      });
      return seen;
    }
  });
  const first = await noter.start();
  const second = await noter.start();
  return { first: first.value, second: second.value };
}
