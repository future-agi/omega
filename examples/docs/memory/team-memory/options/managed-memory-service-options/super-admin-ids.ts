// superAdminIds: the principals allowed to run admin operations. With none, every admin
// operation is refused; a super-admin may also remove content on a node without a delete grant.
import {
  ManagedMemoryError,
  createManagedMemoryService,
  createMemoryEventLog,
  createMemoryScopeTree
} from "@omega/memory";

function attempt(label: string, run: () => unknown): string {
  try {
    run();
    return `${label}: allowed`;
  } catch (error) {
    if (!(error instanceof ManagedMemoryError)) throw error;
    return `${label}: ${error.code}`;
  }
}

export async function main() {
  const locked = createManagedMemoryService({
    eventLog: createMemoryEventLog(),
    tree: createMemoryScopeTree() // (1)
  });
  const service = createManagedMemoryService({
    eventLog: createMemoryEventLog(),
    tree: createMemoryScopeTree(),
    superAdminIds: ["admin@acme"]
  });
  const ops = "org:acme/team:ops";
  service.addNode("admin@acme", { path: "org:acme" });
  service.addNode("admin@acme", { path: ops });
  service.grant("admin@acme", ops, "sam", ["read", "write"]);
  service.write({ id: "sam" }, ops, { kind: "observe", content: { text: "Rota v2" } });

  return [
    attempt("addNode with no super-admins", () => locked.addNode("admin@acme", { path: "org:x" })),
    attempt("inspectNode by sam", () => service.inspectNode("sam", ops)), // (2)
    attempt("deleteNode by sam", () => service.deleteNode("sam", ops, "cleanup")),
    attempt("deleteNode by admin@acme", () => service.deleteNode("admin@acme", ops, "cleanup")),
    `listTree as sam: ${service.listTree({ principal: "sam" }).map((row) => row.path)}`, // (3)
    `listTree as admin@acme: ${service.listTree({ principal: "admin@acme" }).length} nodes`
  ];
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
