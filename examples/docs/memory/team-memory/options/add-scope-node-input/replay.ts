// path, metadata, createdAt and version: what tree.addNode takes. A new node gets the tree's clock
// and the next version; a replayed node keeps the time and version it was first added with.
import { ManagedMemoryError, createMemoryScopeTree } from "@omega/memory";

export async function main() {
  const source = createMemoryScopeTree({ now: () => "2026-01-05T08:00:00.000Z" });
  source.addNode({ path: "org:acme", metadata: { region: "eu" } }); // (1)
  source.addNode({ path: "org:acme/team:ops" });

  const replica = createMemoryScopeTree({ now: () => "2026-09-01T09:00:00.000Z" });
  for (const node of source.listNodes()) {
    replica.addNode({
      path: node.path,
      ...(node.metadata === undefined ? {} : { metadata: node.metadata }),
      createdAt: node.createdAt, // (2)
      version: node.version
    });
  }
  const added = replica.addNode({ path: "org:acme/team:ops/agent:bot" }); // (3)

  const refused: string[] = [];
  for (const path of ["org:acme/team:ops", "org:acme/team:sales/agent:x", "team:ops/org:acme"]) {
    try {
      replica.addNode({ path }); // (4)
    } catch (error) {
      if (!(error instanceof ManagedMemoryError)) throw error;
      refused.push(error.code);
    }
  }
  return {
    replayed: replica.listNodes().map((node) => `${node.path} v${node.version} ${node.createdAt}`),
    metadata: replica.getNode("org:acme")?.metadata,
    added: { version: added.version, createdAt: added.createdAt },
    treeVersion: replica.version,
    refused
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
