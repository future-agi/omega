// tenancy, importance and extraTags: the tenant ids the stored record carries, its importance and
// the tags added to it. A candidate for a tenant scope with no matching tenant id is refused.
import {
  InMemoryMemoryStore,
  MemoryPromotionTenancyError,
  createMemoryPromotionQueue,
  writeInstitutionalMemory
} from "@omega/memory";

export async function main() {
  const queue = createMemoryPromotionQueue();
  const knowledge = new InMemoryMemoryStore();
  const candidate = queue.propose({
    content: "Deploys need the staging smoke test first.",
    proposedBy: { kind: "agent", id: "release-bot" },
    proposedScope: "workspace", // (1)
    proposedTags: ["deploys"]
  });
  const approved = queue.decide({
    candidateId: candidate.id,
    verdict: "approve",
    reviewer: { kind: "human", id: "lee@acme" },
  authenticatedCaller: { id: "lee@acme" } });

  let refused = "";
  try {
    await writeInstitutionalMemory(knowledge, approved); // (2)
  } catch (error) {
    if (!(error instanceof MemoryPromotionTenancyError)) throw error;
    refused = error.code;
  }
  const record = await writeInstitutionalMemory(knowledge, approved, {
    tenancy: { workspaceId: "platform" }, // (3)
    importance: 0.8,
    extraTags: ["policy", "deploys"]
  });
  const { workspaceId, importance, tags } = record;
  return { refused, workspaceId, importance, tags };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
