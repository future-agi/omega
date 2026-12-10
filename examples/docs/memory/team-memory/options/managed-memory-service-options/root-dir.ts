// rootDir: where the service keeps its scope tree and grants. A new service over the same rootDir
// and the same event-log file rebuilds the tree, the grants and the memory; without rootDir, the
// tree and grants live only as long as the process.
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createManagedMemoryService,
  createMemoryEventLog,
  createMemoryScopeTree
} from "@omega/memory";

function open(dir: string, rootDir?: string) {
  return createManagedMemoryService({
    eventLog: createMemoryEventLog({ filePath: join(dir, "events.jsonl") }), // (1)
    tree: createMemoryScopeTree(),
    superAdminIds: ["admin@acme"],
    ...(rootDir === undefined ? {} : { rootDir }) // (2)
  });
}

export async function main(dir?: string) {
  const root = dir ?? (await mkdtemp(join(tmpdir(), "team-memory-")));
  const first = open(root, root);
  first.addNode("admin@acme", { path: "org:acme" });
  first.grant("admin@acme", "org:acme", "dana", ["read", "write"]);
  first.write({ id: "dana" }, "org:acme", { kind: "lesson", content: { text: "Close on day 3." } });

  const reopened = open(root, root); // (3)
  const ephemeral = open(root); // (4)
  return {
    files: (await readdir(join(root, "memory-service"))).sort(),
    reopened: reopened.read("dana", { node: "org:acme" }).entries.map((entry) => entry.text),
    ephemeralKnowsNode: ephemeral.tree.has("org:acme")
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
