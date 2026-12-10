// MemoryLinkCreateInput: a typed edge between two records or blocks. `contradicts` and `updates`
// links feed the conflict review; the other kinds are structure for projections.
import { InMemoryMemoryStore } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const put = (content: string) =>
    store.put({ scope: "global", content, tags: [], importance: 0.5 });
  const early = await put("The office opens at 08:00.");
  const late = await put("The office opens at 09:00.");

  const link = await store.createLink({
    sourceId: late.id,
    targetId: early.id,
    kind: "updates", // (1)
    label: "new opening hours",
    weight: 3, // (2)
    metadata: { ticket: "OPS-12" }
  });
  let refused = "";
  try {
    const ends = { sourceId: late.id, targetId: early.id };
    await store.createLink({ ...ends, kind: "about", weight: NaN }); // (3)
  } catch (error) {
    refused = (error as Error).message;
  }
  const dangling = await store.createLink({
    sourceId: late.id,
    targetId: "mem_x", // (4)
    kind: "about"
  });
  const deleted = await store.deleteLink(dangling.id);
  return { link, refused, deleted, remaining: await store.listLinks() };
}

if (process.argv[1] === import.meta.filename) await main();
