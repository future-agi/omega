import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { createMemoryEventLog, type MemoryEventLog } from "./harness-os-memory-event-log.js";
import {
  ManagedMemoryError,
  createManagedMemoryService,
  createMemoryScopeTree,
  type ManagedMemoryService
} from "./harness-os-memory-service.js";

// --- fixtures --------------------------------------------------------------

const ORG = "org:acme";
const TEAM = "org:acme/team:research";
const A1 = "org:acme/team:research/agent:a1";
const A1_TASK = "org:acme/team:research/agent:a1/task:t9";
const A2 = "org:acme/team:research/agent:a2";

const ADMIN = "admin";

/** A deterministic monotonic clock shared by the event log and the service. */
function clock(): () => string {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 6, 1, 0, 0, tick++)).toISOString();
}

interface Harness {
  readonly service: ManagedMemoryService;
  readonly eventLog: MemoryEventLog;
  readonly rootDir: string;
  readonly logFile: string;
}

/** Build a service over a fresh temp root, or reopen over an existing one (hard reload). */
function open(rootDir?: string, logFile?: string): Harness {
  const root = rootDir ?? mkdtempSync(join(tmpdir(), "mms-"));
  const file = logFile ?? join(root, "memory.jsonl");
  const now = clock();
  const eventLog = createMemoryEventLog({ filePath: file, now });
  const service = createManagedMemoryService({
    eventLog,
    tree: createMemoryScopeTree({ now }),
    rootDir: root,
    now,
    superAdminIds: [ADMIN]
  });
  return { service, eventLog, rootDir: root, logFile: file };
}

/** Build the standard org tree + grants. */
function seed(service: ManagedMemoryService): void {
  for (const path of [ORG, TEAM, A1, A1_TASK, A2]) {
    service.addNode(ADMIN, { path });
  }
  // A1: task read/write + team read. A2: team read/write.
  service.grant(ADMIN, A1_TASK, "a1", ["read", "write"]);
  service.grant(ADMIN, TEAM, "a1", ["read"]);
  service.grant(ADMIN, TEAM, "a2", ["read", "write"]);
}

const agent = (id: string) => ({ id, kind: "agent" as const });

// --- tests -----------------------------------------------------------------

describe("managed memory scope tree (18A)", () => {
  it("addresses nodes by path, mirrors the org hierarchy, and skips levels", () => {
    const { service } = open();
    seed(service);
    const task = service.tree.requireNode(A1_TASK);
    expect(task.kind).toBe("task");
    expect(task.parentPath).toBe(A1);
    expect(task.scopeRef.id).toBe(A1_TASK);
    expect(task.scopeRef.orgId).toBe("acme");
    expect(task.scopeRef.agentId).toBe("a1");
    // team -> agent skips the optional member level; still legal.
    expect(service.tree.requireNode(A1).parentPath).toBe(TEAM);
    expect(service.tree.descendants(TEAM).map((n) => n.path)).toContain(A1_TASK);
  });

  it("accepts `identity:` as an alias for the `member:` level", () => {
    const { service } = open();
    service.addNode(ADMIN, { path: ORG });
    service.addNode(ADMIN, { path: TEAM });
    const node = service.addNode(ADMIN, { path: "org:acme/team:research/identity:alice" });
    // Normalized onto the canonical `member` kind and path — addressable by either spelling.
    expect(node.kind).toBe("member");
    expect(node.path).toBe("org:acme/team:research/member:alice");
    expect(service.tree.has("org:acme/team:research/identity:alice")).toBe(true);
  });

  it("rejects an inverted hierarchy and a missing parent", () => {
    const { service } = open();
    service.addNode(ADMIN, { path: ORG });
    // task cannot sit directly above team (rank inversion inside the path).
    expect(() => service.addNode(ADMIN, { path: "org:acme/task:t/team:r" })).toThrow(ManagedMemoryError);
    // adding a node whose parent was never created fails closed.
    expect(() => service.addNode(ADMIN, { path: "org:acme/team:ghost/agent:x" })).toThrow(ManagedMemoryError);
  });
});

describe("managed memory ACL (18B) — fail-closed", () => {
  it("denies admin ops to non-admins and enforces write/read grants", () => {
    const { service } = open();
    seed(service);

    // A non-admin cannot grant.
    expect(() => service.grant("a1", TEAM, "a1", ["write"])).toThrow(
      expect.objectContaining({ code: "MMS_NOT_ADMIN" })
    );

    // A1 has no write on the org node -> denied, fail-closed.
    expect(() => service.write(agent("a1"), ORG, { kind: "lesson", content: { text: "x" } })).toThrow(
      expect.objectContaining({ code: "MMS_ACCESS_DENIED" })
    );
    expect(service.evaluateAccess("a1", ORG, "write").allowed).toBe(false);

    // Unknown node read is a distinct fail-closed denial from a no-grant denial.
    expect(() => service.read("a1", { node: "org:acme/team:ghost" })).toThrow(
      expect.objectContaining({ code: "MMS_NODE_NOT_FOUND" })
    );
    expect(() => service.read("a1", { node: A2 })).toThrow(
      expect.objectContaining({ code: "MMS_ACCESS_DENIED" })
    );
  });

  it("flips access on grant then revoke", () => {
    const { service } = open();
    seed(service);
    expect(service.evaluateAccess("a1", A2, "read").allowed).toBe(false);
    service.grant(ADMIN, A2, "a1", ["read"]);
    expect(service.evaluateAccess("a1", A2, "read").allowed).toBe(true);
    service.revoke(ADMIN, A2, "a1", ["read"]);
    expect(service.evaluateAccess("a1", A2, "read").allowed).toBe(false);
    expect(() => service.read("a1", { node: A2 })).toThrow(expect.objectContaining({ code: "MMS_ACCESS_DENIED" }));
  });

  it("honors inherited grants like a directory ACL", () => {
    const { service } = open();
    seed(service);
    // A non-inherited org grant does NOT reach the team node.
    service.grant(ADMIN, ORG, "auditor", ["read"]);
    expect(service.evaluateAccess("auditor", TEAM, "read").allowed).toBe(false);
    // An inherited org grant reaches every descendant.
    service.grant(ADMIN, ORG, "auditor", ["read"], { inherited: true });
    expect(service.evaluateAccess("auditor", TEAM, "read").allowed).toBe(true);
    expect(service.evaluateAccess("auditor", A1_TASK, "read").allowed).toBe(true);
    expect(service.evaluateAccess("auditor", A1_TASK, "read").grantedVia).toBe(ORG);
  });
});

describe("shared team memory (18C) — provenance per writer", () => {
  it("lets two agents share the team node with recorded provenance", () => {
    const { service } = open();
    seed(service);

    service.write(agent("a2"), TEAM, { kind: "lesson", content: { text: "research protocol v2" } });

    // A1 (team-read) sees what A2 wrote — shared team memory — attributed to A2.
    const view = service.read(agent("a1"), { node: TEAM, recursive: false });
    expect(view.entries).toHaveLength(1);
    const [entry] = view.entries;
    expect(entry?.text).toBe("research protocol v2");
    expect(entry?.producerId).toBe("a2");
    expect(entry?.scopeId).toBe(TEAM);

    // A recursive team read also surfaces A1's own task memory (granted descendant).
    service.write(agent("a1"), A1_TASK, { kind: "observe", content: { text: "task note" } });
    const recursive = service.read(agent("a1"), { node: TEAM });
    expect(recursive.entries.map((e) => e.producerId).sort()).toEqual(["a1", "a2"]);

    // inspectNode surfaces the writer + effective grants for the admin UI.
    const inspection = service.inspectNode(ADMIN, TEAM);
    expect(inspection.memoryCount).toBe(1);
    expect(inspection.writers).toEqual([{ principalId: "a2", source: "user", count: 1 }]);
    expect(inspection.grants.map((g) => g.principalId).sort()).toEqual(["a1", "a2"]);
  });

  it("forces the node scope and producer, ignoring caller spoofing", () => {
    const { service } = open();
    seed(service);
    const event = service.write(agent("a2"), TEAM, { kind: "observe", content: { text: "y" } });
    // Scope is the node's scope ref; producer is the principal. Not caller-controlled.
    expect(event.scope.id).toBe(TEAM);
    expect(event.producer.id).toBe("a2");
  });

  it("does NOT leak a non-granted descendant's memory into a recursive read", () => {
    const { service } = open();
    seed(service);
    // A2 owns private memory on its OWN node, which A1 was never granted.
    service.grant(ADMIN, A2, "a2", ["write"]);
    service.write(agent("a2"), A2, { kind: "lesson", content: { text: "a2 private" } });
    service.write(agent("a2"), TEAM, { kind: "lesson", content: { text: "team shared" } });

    // A1 reads the team recursively; A2's private node sits in the subtree but was not granted.
    const view = service.read(agent("a1"), { node: TEAM });
    expect(view.entries.map((e) => e.scopeId)).not.toContain(A2);
    expect(view.entries.map((e) => e.text)).not.toContain("a2 private");
    expect(view.entries.map((e) => e.text)).toContain("team shared");
  });
});

describe("verifiable delete (18D)", () => {
  it("excludes a deleted node from all subsequent reads", () => {
    const { service } = open();
    seed(service);
    service.write(agent("a2"), TEAM, { kind: "lesson", content: { text: "forget me" } });
    expect(service.read(agent("a2"), { node: TEAM, recursive: false }).entries).toHaveLength(1);

    const removed = service.deleteNode(ADMIN, TEAM, "gdpr erasure");
    expect(removed).toBe(1);
    expect(service.read(agent("a2"), { node: TEAM, recursive: false }).entries).toHaveLength(0);

    const inspection = service.inspectNode(ADMIN, TEAM);
    expect(inspection.memoryCount).toBe(0);
    expect(inspection.tombstoneCount).toBe(1);
  });

  it("redacts a node: entry stays, content withheld", () => {
    const { service } = open();
    seed(service);
    service.write(agent("a2"), TEAM, { kind: "lesson", content: { text: "secret detail" } });

    const redacted = service.redactNode(ADMIN, TEAM, "pii scrub");
    expect(redacted).toBe(1);

    // Existence + provenance retained; content withheld and labeled (unlike delete).
    const view = service.read(agent("a1"), { node: TEAM, recursive: false });
    expect(view.entries).toHaveLength(1);
    const [entry] = view.entries;
    expect(entry?.redacted).toBe(true);
    expect(entry?.text).toBeUndefined();
    expect(entry?.labels).toContain("redacted");
    expect(entry?.producerId).toBe("a2");
    expect(service.inspectNode(ADMIN, TEAM).redactedCount).toBe(1);
  });
});

describe("durability — hard reload over the same root", () => {
  it("rehydrates tree, grants, and memory independently", () => {
    const first = open();
    seed(first.service);
    first.service.grant(ADMIN, A2, "a1", ["read"]);
    first.service.revoke(ADMIN, A2, "a1", ["read"]); // exercises revoke persistence
    first.service.write(agent("a1"), A1_TASK, { kind: "observe", content: { text: "durable task note" } });
    first.service.write(agent("a2"), TEAM, { kind: "lesson", content: { text: "durable team note" } });

    // Hard reload: fresh empty tree + new event log over the same file + new service over the same root.
    const second = open(first.rootDir, first.logFile);

    // Tree intact.
    expect(second.service.listTree().map((n) => n.path).sort()).toEqual([A1, A1_TASK, A2, TEAM, ORG].sort());
    // Grants intact (both grant and revoke replayed).
    expect(second.service.evaluateAccess("a1", A1_TASK, "write").allowed).toBe(true);
    expect(second.service.evaluateAccess("a2", TEAM, "write").allowed).toBe(true);
    expect(second.service.evaluateAccess("a1", A2, "read").allowed).toBe(false);
    // Memory intact + provenance preserved.
    const teamView = second.service.read(agent("a1"), { node: TEAM, recursive: false });
    expect(teamView.entries[0]?.text).toBe("durable team note");
    expect(teamView.entries[0]?.producerId).toBe("a2");
    expect(second.service.read(agent("a1"), { node: A1_TASK }).entries[0]?.text).toBe("durable task note");

    // A delete on the reloaded service persists through a third open.
    expect(second.service.deleteNode(ADMIN, TEAM, "erase")).toBe(1);
    const third = open(first.rootDir, first.logFile);
    expect(third.service.read(agent("a1"), { node: TEAM, recursive: false }).entries).toHaveLength(0);
    // The tamper-evident chain still verifies after all writes + tombstones.
    expect(third.eventLog.verifyChain().ok).toBe(true);
  });
});

describe("listTree filtering", () => {
  it("filters to the nodes a non-admin principal may read", () => {
    const { service } = open();
    seed(service);
    // A1 can read team + its own task; not the org root or A2's node.
    const visible = service.listTree({ principal: "a1" }).map((n) => n.path).sort();
    expect(visible).toEqual([A1_TASK, TEAM].sort());
    // An admin sees everything.
    expect(service.listTree().length).toBe(5);
  });
});
