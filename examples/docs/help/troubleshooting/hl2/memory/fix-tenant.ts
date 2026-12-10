// Fix for a refused put and an empty search: write a tenant-scoped record with its tenant's id, and
// name the same id when you search.
import { FileMemoryStore } from "@omega/memory";

export async function main(file: string) {
  const store = new FileMemoryStore(file);
  await store.put({
    content: "Prefers answers in French",
    scope: "user",
    ownerId: "ada", // (1)
    tags: ["preference"],
    importance: 0.7
  });
  const hits = await store.search({ text: "french", scopes: ["user"], ownerId: "ada" }); // (2)
  return hits.map((hit) => hit.record.content);
}
