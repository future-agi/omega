// clusterer, minClusterSize and tagSimilarityThreshold: which records the pass groups, and how
// big a group must be before it proposes a summary.
import { InMemoryMemoryStore, reconcileMemory, type MemoryClusterer } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const ops = { scope: "workspace", workspaceId: "ops", kind: "episodic" } as const;
  const note = (content: string, tags: string[]) =>
    store.put({ ...ops, content, tags, importance: 0.5 });
  await note("Queue backlog paged on-call.", ["incident", "queue"]);
  await note("Queue backlog cleared.", ["incident", "queue"]);
  await note("Disk alert on db-2.", ["incident", "disk"]);
  const records = await store.list();
  const sizes = (options = {}) =>
    reconcileMemory(records, options).abstractionProposals.map((proposal) => proposal.clusterSize);

  const byFirstTag: MemoryClusterer = { // (1)
    cluster: (items) => {
      const groups = new Map<string, typeof items[number][]>();
      for (const item of items) {
        const key = item.tags[0] ?? "";
        groups.set(key, [...(groups.get(key) ?? []), item]);
      }
      return [...groups.values()];
    }
  };
  return {
    byDefault: sizes(), // (2)
    atLeastThree: sizes({ minClusterSize: 3 }),
    looseTags: sizes({ tagSimilarityThreshold: 0.1 }),
    strictTags: sizes({ tagSimilarityThreshold: 0.9 }),
    customClusterer: sizes({ clusterer: byFirstTag })
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
