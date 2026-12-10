// A LangGraph `store` backed by an Omega memory store: the graph's long-term memory keeps Omega's
// write screening, tenancy and ranked recall. Keyless; nothing leaves the process.
import { InMemoryMemoryStore } from "@omega/core";
import { toLangGraphStore } from "@omega/langchain-adapter";

export async function main() {
  const store = toLangGraphStore(new InMemoryMemoryStore()); // (1)
  // With LangGraph: const graph = builder.compile({ store });

  await store.put(["memories", "user-1"], "diet", { text: "Avoids gluten and prefers vegetarian food" }); // (2)
  await store.put(["memories", "user-1"], "city", { text: "Lives in Lisbon" });
  const hits = await store.search(["memories", "user-1"], { query: "vegetarian food", limit: 1 }); // (3)

  console.log(`recalled: ${hits[0]?.key} (${hits[0]?.value.text})`);
  return { hits, namespaces: await store.listNamespaces() };
}
