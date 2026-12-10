// Sharing memory between agents: each agent keeps its own notes at `agent` scope, and findings
// meant for everyone in the org go to `org` scope with no agentId, because a query that names an
// agent withholds every record bound to a different agent.
import { InMemoryMemoryStore, type MemoryRecord, type MemoryScope } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const put = (record: Partial<MemoryRecord>) =>
    store.put({ tags: [], importance: 0.5, ...record } as MemoryRecord);
  await put({
    scope: "org",
    orgId: "acme",
    content: "The competitor launched a pricing tier at 49 USD a month.",
    metadata: { writtenBy: "researcher" } // (1)
  });
  const draft = { scope: "org" as const, orgId: "acme", agentId: "researcher" }; // (2)
  await put({ ...draft, content: "Competitor pricing draft." });
  await put({ scope: "agent", agentId: "analyst", content: "Compare competitor pricing to ours." });

  const recall = async (agentId: string, orgId: string) => {
    const scopes: MemoryScope[] = ["agent", "org"];
    const hits = await store.search({ text: "competitor pricing", scopes, agentId, orgId }); // (3)
    return hits.map((hit) => hit.record.content);
  };
  return {
    analyst: await recall("analyst", "acme"),
    researcher: await recall("researcher", "acme"),
    otherOrg: await recall("analyst", "globex")
  };
}

if (process.argv[1] === import.meta.filename) await main();
