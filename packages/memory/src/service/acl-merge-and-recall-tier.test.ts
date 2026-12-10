// Two managed-memory contract defects, pinned.
//
// 1. GRANT MERGE. Grants are additive per `(node, principal)`, but `inherited` used to be re-derived
//    as `input.inherited ?? false` on every merge — so any later grant that said nothing about
//    inheritance silently revoked an operator's inherited grant across the entire subtree. The
//    runtime does exactly that (`synchronizeTaskMemoryScopeGrant` tops up one right at a time with no
//    `inherited` flag), so an org-wide read grant could evaporate with no revoke recorded anywhere.
//
// 2. RECALL TIER FILTER. `MemoryRecallQuery` extends `MemoryReadQuery`, which documents
//    `includeUnverified` ("Default false"). `recall()` never read it: the flag was decorative and an
//    unverified claim was always packed. Recall now ranks by evidence class and DEFAULTS the flag to
//    true (stated on the recall type), while honoring an explicit `false` as a hard exclusion.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createMemoryEventLog } from "../event-log/index.js";
import { createMemoryAcl } from "./acl.js";
import { createMemoryScopeTree } from "./scope-tree.js";
import { createManagedMemoryService, type ManagedMemoryService } from "./service.js";

const ADMIN = "root";
const AT = "2026-07-01T00:00:00.000Z";
const ORG = "org:acme";
const TEAM = "org:acme/team:research";

function tree() {
  const built = createMemoryScopeTree({ now: () => AT });
  built.addNode({ path: ORG });
  built.addNode({ path: TEAM });
  return built;
}

function service(): ManagedMemoryService {
  const root = mkdtempSync(join(tmpdir(), "mms-contract-"));
  return createManagedMemoryService({
    eventLog: createMemoryEventLog({ filePath: join(root, "memory.jsonl"), fsync: false }),
    tree: createMemoryScopeTree({ now: () => AT }),
    rootDir: root,
    superAdminIds: [ADMIN],
    now: () => AT
  });
}

describe("MemoryAcl.grant — merging never silently narrows inheritance", () => {
  it("a later grant that omits `inherited` keeps the existing inherited flag", () => {
    const nodes = tree();
    const acl = createMemoryAcl();
    acl.grant({ node: ORG, principalId: "p1", rights: ["read"], inherited: true, grantedBy: ADMIN, grantedAt: AT });
    expect(acl.evaluate(nodes, "p1", TEAM, "read").allowed).toBe(true);

    // An unrelated top-up of a different right, with no opinion about inheritance.
    const merged = acl.grant({ node: ORG, principalId: "p1", rights: ["write"], grantedBy: "runtime", grantedAt: AT });

    expect(merged.inherited).toBe(true);
    expect(merged.rights).toEqual(["read", "write"]);
    expect(acl.evaluate(nodes, "p1", TEAM, "read").allowed).toBe(true);
    expect(acl.evaluate(nodes, "p1", TEAM, "write").allowed).toBe(true);
  });

  it("an EXPLICIT inherited:false still clears inheritance (the operator can narrow deliberately)", () => {
    const nodes = tree();
    const acl = createMemoryAcl();
    acl.grant({ node: ORG, principalId: "p1", rights: ["read"], inherited: true, grantedBy: ADMIN, grantedAt: AT });
    acl.grant({ node: ORG, principalId: "p1", rights: ["read"], inherited: false, grantedBy: ADMIN, grantedAt: AT });

    expect(acl.evaluate(nodes, "p1", TEAM, "read").allowed).toBe(false);
    expect(acl.evaluate(nodes, "p1", ORG, "read").allowed).toBe(true);
  });

  it("a first grant with no flag is still non-inherited (default unchanged)", () => {
    const nodes = tree();
    const acl = createMemoryAcl();
    acl.grant({ node: ORG, principalId: "p1", rights: ["read"], grantedBy: ADMIN, grantedAt: AT });
    expect(acl.evaluate(nodes, "p1", TEAM, "read").allowed).toBe(false);
  });

  it("the service surface inherits the same merge rule", () => {
    const svc = service();
    svc.addNode(ADMIN, { path: ORG });
    svc.addNode(ADMIN, { path: TEAM });
    svc.grant(ADMIN, ORG, "auditor", ["read"], { inherited: true });
    svc.grant(ADMIN, ORG, "auditor", ["delete"]);

    expect(svc.evaluateAccess("auditor", TEAM, "read").allowed).toBe(true);
  });
});

describe("ManagedMemoryService.recall — includeUnverified is honored", () => {
  function seeded(): ManagedMemoryService {
    const svc = service();
    svc.addNode(ADMIN, { path: ORG });
    svc.grant(ADMIN, ORG, "p1", ["read", "write"]);
    svc.write({ id: "p1" }, ORG, { kind: "claim", content: { text: "unpromoted claim" } });
    svc.write({ id: "p1" }, ORG, { kind: "observe", content: { text: "first-hand observation" } });
    svc.write({ id: "p1" }, ORG, { kind: "lesson", content: { text: "distilled lesson" } });
    return svc;
  }

  it("defaults to including unverified claims (recall ranks by tier, it does not filter)", () => {
    const packed = seeded().recall("p1", { node: ORG });
    expect(packed.items.map((item) => item.content)).toContain("unpromoted claim");
  });

  it("includeUnverified:false hard-excludes the unpromoted claim and keeps everything else", () => {
    const packed = seeded().recall("p1", { node: ORG, includeUnverified: false });
    const contents = packed.items.map((item) => item.content);

    expect(contents).not.toContain("unpromoted claim");
    expect(contents).toContain("first-hand observation");
    expect(contents).toContain("distilled lesson");
    // Excluded at SELECTION, so it is not reported as a packing drop either.
    expect(packed.dropped).toHaveLength(0);
  });

  it("recall stays scoped: a sibling node's memory is never a candidate", () => {
    const svc = seeded();
    svc.addNode(ADMIN, { path: "org:other" });
    svc.grant(ADMIN, "org:other", "p2", ["read", "write"]);
    svc.write({ id: "p2" }, "org:other", { kind: "observe", content: { text: "OTHER-ORG-SECRET" } });

    const packed = svc.recall("p1", { node: ORG });
    expect(packed.items.map((item) => item.content)).not.toContain("OTHER-ORG-SECRET");
  });
});
