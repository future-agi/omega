// MemoryPolicy.sharedBlockIds and namespace: pinned blocks added to every run's context, before the
// recalled records. A block bound to an owner reaches only runs of that user.
import { agent, InMemoryMemoryStore, runAgent } from "@omega/core";

export async function main() {
  const memory = new InMemoryMemoryStore();
  const style = await memory.createBlock({
    label: "style",
    content: "Write times in 24-hour format.",
    scope: "workspace",
    namespace: "travel"
  });
  const plan = await memory.createBlock({
    label: "plan",
    content: "Ada flies economy on every trip.",
    scope: "user",
    ownerId: "ada", // (1)
    namespace: "travel"
  });
  const helper = (namespace: string) =>
    agent({
      name: "Trip helper",
      instructions: "Answer in one sentence.",
      model: "openai:gpt-4o-mini",
      memory: {
        enabled: true,
        scopes: ["session"],
        sharedBlockIds: [style.id, plan.id], // (2)
        namespace
      }
    });

  const ask = (namespace: string, userId: string) =>
    runAgent(helper(namespace), "Which cabin do I fly?", { memory, run: { userId } });
  const asAda = await ask("travel", "ada");
  const asBob = await ask("travel", "bob");
  const otherNamespace = await ask("billing", "ada"); // (3)
  return { asAda, asBob, otherNamespace };
}

if (process.argv[1] === import.meta.filename) await main();
