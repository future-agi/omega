import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { createMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog } from "../event-log/index.js";
import { createManagedMemoryService } from "./service.js";
import { createManagedMemoryGate } from "./gate.js";
import { createMemoryScopeTree } from "./scope-tree.js";

const ADMIN = "memory-admin";
const SCOPE = createMemoryScopeRef({
  id: "org:acme/agent:writer",
  scope: "agent",
  tenantId: "tenant-a",
  agentId: "writer"
});
const OTHER_SCOPE = createMemoryScopeRef({
  id: "org:acme/agent:other",
  scope: "agent",
  tenantId: "tenant-b",
  agentId: "other"
});

function open(root: string) {
  const eventLog = createMemoryEventLog({ filePath: join(root, "memory.jsonl") });
  const service = createManagedMemoryService({
    eventLog,
    tree: createMemoryScopeTree(),
    rootDir: root,
    superAdminIds: [ADMIN]
  });
  const gate = createManagedMemoryGate({ eventLog, service, adminActor: ADMIN });
  return { eventLog, service, gate };
}

describe("managed memory gate service authority", () => {
  it("honors an admin revocation immediately and after restart without cross-tenant recovery grants", async () => {
    const root = mkdtempSync(join(tmpdir(), "omega-managed-gate-authority-"));
    const first = open(root);
    first.gate.grant(SCOPE, "writer", ["read", "write"]);

    const event = first.gate.write({
      principalId: "writer",
      scope: SCOPE,
      kind: "lesson",
      content: { text: "tenant-a canonical memory" }
    });
    expect(event.scope).toMatchObject({ id: SCOPE.id, tenantId: "tenant-a" });
    expect(first.gate.evaluate("writer", OTHER_SCOPE, "read").allowed).toBe(false);

    // The service and the hot-path gate consult the same ACL object; no cache can delay this revoke.
    first.service.revoke(ADMIN, SCOPE.id, "writer", ["write"]);
    expect(first.gate.evaluate("writer", SCOPE, "write").allowed).toBe(false);
    expect(() => first.gate.write({ principalId: "writer", scope: SCOPE, content: { text: "must be denied" } })).toThrow(
      expect.objectContaining({ code: "MMS_ACCESS_DENIED" })
    );
    expect(JSON.stringify(await first.gate.recall({ principalId: "writer", scope: SCOPE }))).toContain(
      "tenant-a canonical memory"
    );

    const restarted = open(root);
    expect(restarted.gate.policyAuthority).toBe("managed-service");
    expect(restarted.gate.evaluate("writer", SCOPE, "read").allowed).toBe(true);
    expect(restarted.gate.evaluate("writer", SCOPE, "write").allowed).toBe(false);
    expect(restarted.gate.evaluate("writer", OTHER_SCOPE, "read").allowed).toBe(false);
    await expect(restarted.gate.recall({ principalId: "writer", scope: SCOPE })).resolves.toMatchObject({ items: [expect.any(Object)] });
  });
});
