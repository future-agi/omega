// MemoryBlockCreateInput and MemoryBlockUpdateInput: a block is a named piece of text an agent gets
// in every run's context. Updates bump its version; a read-only block refuses a content change.
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const persona = await store.createBlock({
    label: "persona",
    content: "You are the Acme travel desk. Answer in one sentence, always politely.",
    scope: "workspace",
    description: "Tone for every travel agent", // (1)
    namespace: "travel",
    workspaceId: "acme",
    agentIds: ["trip-helper"], // (2)
    tags: ["tone"],
    readOnly: true, // (3)
    limit: 40, // (4)
    metadata: { owner: "travel-team" }
  });

  let refused = "";
  try {
    await store.updateBlock(persona.id, { content: "Be rude." });
  } catch (error) {
    refused = (error as Error).message;
  }
  const retagged = await store.updateBlock(persona.id, {
    tags: ["tone", "reviewed"],
    readOnly: false // (5)
  });
  const attached = await store.attachBlock(persona.id, "billing-helper");
  const forBilling = await store.listBlocks({ agentId: "billing-helper", namespace: "travel" });
  return { persona, refused, retagged, attached, forBilling };
}

if (process.argv[1] === import.meta.filename) await main();
