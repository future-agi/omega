// now, translatorId and translatorVersion: the service's clock stamps nodes and grants, and the
// translator fields label every read view. The tree's own clock serves direct addNode calls only.
import {
  createManagedMemoryService,
  createMemoryEventLog,
  createMemoryScopeTree
} from "@omega/memory";

export async function main() {
  const tree = createMemoryScopeTree({ now: () => "2026-01-01T00:00:00.000Z" }); // (1)
  const service = createManagedMemoryService({
    eventLog: createMemoryEventLog(),
    tree,
    superAdminIds: ["admin@acme"],
    now: () => "2026-09-01T09:00:00.000Z", // (2)
    translatorId: "acme-team-memory", // (3)
    translatorVersion: "v3"
  });

  const viaService = service.addNode("admin@acme", { path: "org:acme" });
  const direct = tree.addNode({ path: "org:acme/team:ops" });
  const grant = service.grant("admin@acme", "org:acme", "dana", ["read"]);
  const view = service.read("dana", { node: "org:acme" });
  return {
    nodeCreatedViaService: viaService.createdAt,
    nodeCreatedDirectly: direct.createdAt,
    grantedAt: grant.grantedAt,
    viewLabel: `${view.translatorId}@${view.translatorVersion}`
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
