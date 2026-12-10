// MemoryBlockFilter: which blocks listBlocks returns. ids, namespace and scope are exact, tags is
// any-of, and agentId, ownerId and workspaceId keep blocks that are not bound on that dimension.
import {
  InMemoryMemoryStore,
  type MemoryBlockCreateInput,
  type MemoryBlockFilter,
  type MemoryConnector
} from "@omega/memory";

export async function main(store: MemoryConnector = new InMemoryMemoryStore()) {
  const persona = await store.createBlock({
    label: "persona",
    content: "Answer as the Acme travel desk.",
    scope: "workspace",
    workspaceId: "acme",
    namespace: "travel",
    agentIds: ["trip-helper"],
    tags: ["tone"]
  });
  const note = (label: string, content: string, rest: Partial<MemoryBlockCreateInput>) =>
    store.createBlock({ label, content, scope: "global", ...rest });
  await note("glossary", "PNR means booking reference.", { namespace: "travel", tags: ["terms"] });
  await note("ada", "Ada flies economy.", { scope: "user", ownerId: "ada", namespace: "travel" });
  await note("bob", "Bob flies business.", { scope: "user", ownerId: "bob" }); // (1)
  await note("invoices", "Quote amounts in EUR.", {
    scope: "workspace",
    workspaceId: "globex",
    agentIds: ["billing-helper"]
  });

  const labels = async (filter?: MemoryBlockFilter) =>
    (await store.listBlocks(filter)).map((block) => block.label).sort();
  return {
    all: await labels(),
    ids: await labels({ ids: [persona.id] }),
    noIds: await labels({ ids: [] }), // (2)
    tripHelper: await labels({ agentId: "trip-helper" }), // (3)
    ada: await labels({ ownerId: "ada" }), // (4)
    acme: await labels({ workspaceId: "acme" }),
    travel: await labels({ namespace: "travel" }), // (5)
    user: await labels({ scope: "user" }),
    tagged: await labels({ tags: ["tone", "terms"] }), // (6)
    noTags: await labels({ tags: [] })
  };
}

if (process.argv[1] === import.meta.filename) await main();
