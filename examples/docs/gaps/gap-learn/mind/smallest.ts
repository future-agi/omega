// Persistent mind, smallest example: one directory holds an agent's memory, its learning items and
// its shared capabilities. A second handle on the same directory, as another process would open
// it, sees everything the first one wrote.
import { createLocalUnifiedMind } from "@omega/core";

export async function main(dir: string) {
  const first = createLocalUnifiedMind(dir, { writerAgentId: "support-bot" }); // (1)
  await first.memory.put({ // (2)
    kind: "procedural",
    scope: "agent",
    agentId: "support-bot",
    content: "Refunds over 500 dollars need a manager's approval.",
    tags: ["refunds", "policy"],
    importance: 0.8
  });
  await first.learning.capture({ // (3)
    agentId: "support-bot",
    status: "candidate",
    scope: "agent",
    content: "State the 500 dollar approval limit up front.",
    confidence: 0.7,
    evidenceCount: 2,
    tags: ["refunds"]
  });
  await first.capabilities.publish({ // (4)
    id: "refund-limit-check", goalId: "support", name: "refund limit check",
    payload: "amount > 500 ? 'manager' : 'agent'", fitness: 0.8
  });

  const second = createLocalUnifiedMind(dir); // (5)
  const [hit] = await second.memory.search({
    text: "refund approval", scopes: ["agent"], agentId: "support-bot"
  });
  const [lesson] = await second.learning.list("support-bot");
  const [capability] = await second.capabilities.recall(5);
  console.log(`memory: ${hit?.record.content}`);
  const provenance = hit?.record.metadata?.provenance as { source: string; writerAgentId: string };
  console.log(`written by: ${provenance.writerAgentId}, through ${provenance.source}`);
  console.log(`lesson: ${lesson?.content} (${lesson?.status})`);
  console.log(`capability: ${capability?.name}`);
  return { hit, lesson, capability };
}

if (process.argv[1] === import.meta.filename) {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  await main(mkdtempSync(join(tmpdir(), "mind-")));
}
