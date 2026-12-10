// MemoryProjectionOptions: which records and blocks project() draws, and whether its timeline
// carries the operation log. Records and blocks with no binding are kept: this is an admin view.
import { InMemoryMemoryStore, type MemoryProjectionOptions } from "@omega/memory";

export async function main() {
  const store = new InMemoryMemoryStore();
  const fact = { tags: [], importance: 0.5 };
  const acme = await store.put({
    ...fact, scope: "workspace", workspaceId: "acme", content: "Acme"
  });
  await store.put({ ...fact, scope: "workspace", workspaceId: "globex", content: "Globex" });
  const hours = await store.put({ ...fact, scope: "global", content: "Hours" });
  await store.put({ ...fact, scope: "agent", agentId: "trip-helper", content: "Seat maps" });
  await store.put({ ...fact, scope: "user", ownerId: "bob", content: "Bob" });
  await store.createBlock({
    label: "travel-tone",
    content: "Be brief.",
    scope: "workspace",
    workspaceId: "acme",
    namespace: "travel",
    agentIds: ["trip-helper"]
  });
  await store.createBlock({ label: "billing-tone", content: "Be formal.", scope: "global" });
  const link = await store.createLink({ sourceId: acme.id, targetId: hours.id, kind: "about" });

  const view = async (options?: MemoryProjectionOptions) => {
    const projection = await store.project(options); // (1)
    const shown = projection.nodes.filter(
      (node) => node.kind === "record" || node.kind === "block"
    );
    return {
      shown: shown.map((node) => (node.kind === "block" ? node.label : node.detail)),
      linkDrawn: projection.edges.some((edge) => edge.id === link.id), // (2)
      operations: projection.stats.operations
    };
  };
  return {
    all: await view(),
    acme: await view({ workspaceId: "acme" }), // (3)
    ada: await view({ ownerId: "ada" }),
    billingHelper: await view({ agentId: "billing-helper" }),
    workspaceScope: await view({ scope: "workspace" }),
    travel: await view({ namespace: "travel" }), // (4)
    noLog: await view({ includeOperations: false }) // (5)
  };
}

if (process.argv[1] === import.meta.filename) await main();
