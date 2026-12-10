// Two tenants that reuse one scope id (L08-01, L08-M5 of the 2026-10-22 framework audit).
//
// A scope id is caller-authored, so two organizations can both name a scope `support-scope`. The
// identity fields (`tenantId`, `orgId`, ... `lineageId`) are what keep them apart: a reader sees an
// event only when every identity field the event's scope sets has the same value in the reader's
// scope (scopes-and-tenancy.md). Each case below is one reader: a `hierarchy` view, an `exact` view,
// a parent scope of a view, the managed service's `read` and `recall`, and the managed gate. In each,
// globex reads with its own ref and must get none of acme's text, while acme still reads its own.

import { describe, expect, it } from "vitest";

import { createMemoryScopeRef, type OmegaMemoryScopeRef } from "./contracts.js";
import { createMemoryEventLog, createMemoryTranslator, type MemoryEventLog } from "./event-log/index.js";
import { createManagedMemoryGate } from "./service/gate.js";
import { createManagedMemoryService } from "./service/service.js";
import { createMemoryScopeTree } from "./service/scope-tree.js";
import { withoutGeneratedTokens } from "./testing/strip-generated-tokens.js";

const NOW = "2026-10-22T00:00:00.000Z";
const SECRET = "ACME-SECRET: the acme refund code is 7781";
const producer = { id: "worker", source: "learning" as const };

function supportScope(orgId: string): OmegaMemoryScopeRef {
  return createMemoryScopeRef({ id: "support-scope", scope: "agent", orgId, agentId: "support" });
}

function logWithAcmeSecret(): MemoryEventLog {
  const log = createMemoryEventLog({ now: () => NOW });
  log.append({ kind: "observe", scope: supportScope("acme"), producer, content: { text: SECRET } });
  return log;
}

function textsOf(log: MemoryEventLog, scope: OmegaMemoryScopeRef, extra: Record<string, unknown> = {}): (string | undefined)[] {
  return createMemoryTranslator({ id: "t", version: "1", scope, ...extra }).translate(log).entries.map((entry) => entry.text);
}

describe("event-log views on a reused scope id", () => {
  it("T1: a hierarchy view of globex's scope does not show acme's event", () => {
    expect(textsOf(logWithAcmeSecret(), supportScope("globex"))).toEqual([]);
  });

  it("V1a: an exact view of globex's scope does not show acme's event", () => {
    expect(textsOf(logWithAcmeSecret(), supportScope("globex"), { scopeInheritance: "exact" })).toEqual([]);
  });

  it("a hierarchy view does not reach acme's event through a parent scope that reuses its id", () => {
    const view = createMemoryScopeRef({ id: "user:bob", scope: "user", orgId: "globex", userId: "bob" });
    expect(textsOf(logWithAcmeSecret(), view, { parentScopes: [supportScope("globex")] })).toEqual([]);
  });

  it("an exact view does not reach acme's event through a parent scope that reuses its id", () => {
    const view = createMemoryScopeRef({ id: "user:bob", scope: "user", orgId: "globex", userId: "bob" });
    expect(textsOf(logWithAcmeSecret(), view, { parentScopes: [supportScope("globex")], scopeInheritance: "exact" })).toEqual([]);
  });

  it("acme's own views still show acme's event in both modes", () => {
    const log = logWithAcmeSecret();
    expect(textsOf(log, supportScope("acme"))).toEqual([SECRET]);
    expect(textsOf(log, supportScope("acme"), { scopeInheritance: "exact" })).toEqual([SECRET]);
  });

  it("an event whose scope sets no identity field is still seen through the same id, as documented", () => {
    const log = createMemoryEventLog({ now: () => NOW });
    log.append({ kind: "observe", scope: createMemoryScopeRef({ id: "support-scope", scope: "agent" }), producer, content: { text: "bucket note" } });
    expect(textsOf(log, supportScope("globex"))).toEqual(["bucket note"]);
    expect(textsOf(log, supportScope("globex"), { scopeInheritance: "exact" })).toEqual(["bucket note"]);
  });
});

describe("the managed service on a reused scope id", () => {
  const ADMIN = "admin";
  const NODE = "org:globex/team:support";

  function serviceWithForeignEvent() {
    const eventLog = createMemoryEventLog({ now: () => NOW });
    const service = createManagedMemoryService({ eventLog, tree: createMemoryScopeTree(), superAdminIds: [ADMIN], now: () => NOW });
    service.addNode(ADMIN, { path: "org:globex" });
    service.addNode(ADMIN, { path: NODE });
    service.grant(ADMIN, NODE, "reader", ["read", "write"]);
    service.write({ id: "reader" }, NODE, { kind: "observe", content: { text: "globex support note" } });
    // Another writer on the same log names the node's id with acme's tenancy fields.
    const foreign = eventLog.append({ kind: "observe", scope: ACME_ON_NODE, producer, content: { text: SECRET } });
    return { service, eventLog, foreign };
  }
  const ACME_ON_NODE = createMemoryScopeRef({ id: NODE, scope: "workspace", orgId: "acme", workspaceId: "support" });

  it("read does not show an event whose scope reuses the node's id with another org", () => {
    const view = serviceWithForeignEvent().service.read("reader", { node: NODE });
    expect(view.entries.map((entry) => entry.text)).toEqual(["globex support note"]);
  });

  it("recall does not pack an event whose scope reuses the node's id with another org", () => {
    const pack = serviceWithForeignEvent().service.recall("reader", { node: NODE, now: NOW });
    const packed = JSON.stringify(pack);
    expect(packed).toContain("globex support note");
    expect(withoutGeneratedTokens(packed)).not.toContain("7781");
  });

  // The admin paths (verify LOW-1): they selected events by scope id alone, so the foreign event was counted,
  // listed as a writer, and deleted or redacted by the globex node's admin.
  it("inspectNode and listTree count only the node's own events, not one that reuses its id with another org", () => {
    const { service } = serviceWithForeignEvent();
    const inspection = service.inspectNode(ADMIN, NODE);
    expect(inspection.memoryCount).toBe(1);
    expect(inspection.writers.map((writer) => writer.principalId)).toEqual(["reader"]);
    expect(service.listTree().find((row) => row.path === NODE)?.memoryCount).toBe(1);
  });

  it("deleteNode and redactNode remove only the node's own events; the foreign event is untouched", () => {
    const { service, eventLog, foreign } = serviceWithForeignEvent();
    expect(service.redactNode(ADMIN, NODE, "erase the team's notes")).toBe(1);
    expect(service.deleteNode(ADMIN, NODE, "erase the team's notes")).toBe(1);
    expect(eventLog.isDeleted(foreign.id)).toBe(false);
    expect(eventLog.isRedacted(foreign.id)).toBe(false);
    expect(eventLog.getEvent(foreign.id)?.content?.text).toBe(SECRET);
  });

  it("inspectNode does not count another org's tombstone on an event that reuses the node's id", () => {
    const { service, eventLog, foreign } = serviceWithForeignEvent();
    eventLog.append({ kind: "delete", scope: ACME_ON_NODE, producer: { id: "acme-admin", source: "user" }, targetEventId: foreign.id, reason: "acme erasure" });
    expect(service.inspectNode(ADMIN, NODE).tombstoneCount).toBe(0);
  });
});

describe("the managed gate on a reused scope id", () => {
  function gateWithAcmeSecret(withService: boolean) {
    const eventLog = createMemoryEventLog({ now: () => NOW });
    const service = withService
      ? createManagedMemoryService({ eventLog, tree: createMemoryScopeTree(), superAdminIds: ["memory-gate"], now: () => NOW })
      : undefined;
    const gate = createManagedMemoryGate({ eventLog, now: () => NOW, graph: false, ...(service !== undefined ? { service } : {}) });
    gate.grant(supportScope("acme"), "acme-bot", ["read", "write"]);
    gate.grant("support-scope", "globex-bot", ["read", "write"]);
    gate.write({ principalId: "acme-bot", scope: supportScope("acme"), content: { text: SECRET } });
    return { eventLog, gate };
  }

  /** A gate whose node holds only a bare-id grant for acme, so nothing has bound it yet. */
  function unboundGate(withService: boolean) {
    const eventLog = createMemoryEventLog({ now: () => NOW });
    const service = withService
      ? createManagedMemoryService({ eventLog, tree: createMemoryScopeTree(), superAdminIds: ["memory-gate"], now: () => NOW })
      : undefined;
    const gate = createManagedMemoryGate({ eventLog, now: () => NOW, graph: false, ...(service !== undefined ? { service } : {}) });
    gate.grant("support-scope", "acme-bot", ["read", "write"]);
    return gate;
  }

  for (const withService of [false, true]) {
    const mode = withService ? "with a service" : "gate-local";

    it(`${mode}: a denied write binds nothing, so the granted tenant's write still goes ahead`, () => {
      const gate = unboundGate(withService);
      expect(() => gate.write({ principalId: "mallory", scope: supportScope("globex"), content: { text: "claim" } })).toThrow(
        expect.objectContaining({ code: "MMS_ACCESS_DENIED" })
      );
      expect(gate.write({ principalId: "acme-bot", scope: supportScope("acme"), content: { text: SECRET } }).content?.text).toBe(SECRET);
    });

    it(`${mode}: a denied recall binds nothing, so the granted tenant's recall still goes ahead`, async () => {
      const gate = unboundGate(withService);
      await expect(gate.recall({ principalId: "mallory", scope: supportScope("globex") })).rejects.toMatchObject({ code: "MMS_ACCESS_DENIED" });
      await expect(gate.recall({ principalId: "acme-bot", scope: supportScope("acme"), now: NOW })).resolves.toBeDefined();
    });

    it(`${mode}: a recall with another org's ref on the bound id is refused, not served`, async () => {
      const { gate } = gateWithAcmeSecret(withService);
      await expect(gate.recall({ principalId: "globex-bot", scope: supportScope("globex") })).rejects.toMatchObject({
        code: "MMS_SCOPE_MISMATCH"
      });
    });

    it(`${mode}: a write with another org's ref on the bound id is refused and appends nothing`, () => {
      const { eventLog, gate } = gateWithAcmeSecret(withService);
      const before = eventLog.list().length;
      expect(() => gate.write({ principalId: "globex-bot", scope: supportScope("globex"), content: { text: "globex note" } })).toThrow(
        expect.objectContaining({ code: "MMS_SCOPE_MISMATCH" })
      );
      expect(eventLog.list().length).toBe(before);
    });

    it(`${mode}: a grant or revoke with another org's ref on the bound id is refused`, () => {
      const { gate } = gateWithAcmeSecret(withService);
      expect(() => gate.grant(supportScope("globex"), "globex-bot", ["read"])).toThrow(expect.objectContaining({ code: "MMS_SCOPE_MISMATCH" }));
      expect(() => gate.revoke(supportScope("globex"), "acme-bot")).toThrow(expect.objectContaining({ code: "MMS_SCOPE_MISMATCH" }));
      expect(gate.evaluate("acme-bot", supportScope("acme"), "read").allowed).toBe(true);
    });

    it(`${mode}: evaluate denies another org's ref on the bound id`, () => {
      const { gate } = gateWithAcmeSecret(withService);
      expect(gate.evaluate("globex-bot", supportScope("globex"), "read").allowed).toBe(false);
      expect(gate.evaluate("acme-bot", supportScope("acme"), "read").allowed).toBe(true);
    });

    it(`${mode}: acme's recall packs only events whose scope agrees with acme's tenancy`, async () => {
      const { eventLog, gate } = gateWithAcmeSecret(withService);
      // A writer that bypasses the gate appends under the same id with globex's fields.
      eventLog.append({ kind: "observe", scope: supportScope("globex"), producer, content: { text: "GLOBEX-ONLY note" } });
      const packed = JSON.stringify(await gate.recall({ principalId: "acme-bot", scope: supportScope("acme"), now: NOW }));
      expect(packed).toContain("7781");
      expect(packed).not.toContain("GLOBEX-ONLY");
    });
  }
});
