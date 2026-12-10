// Scope containment in `hierarchy` mode: an UNBOUND scope ref is a bucket, not a root.
//
// `scopeContains` decides ancestry by identity-field CONSTRAINTS, so a ref that sets none constrains
// nothing and vacuously contains every scope. That is right for a ref that declares itself global and
// is a cross-tenant read leak for anything else — and unbound refs are everywhere in the runtime,
// because a scope ref only needs `id` + `scope` kind to be valid. These tests pin the rule that an
// unbound ref subsumes only when `scope === "global"`, and that ordinary identity-field subsumption
// (the behavior every hierarchy view depends on) is untouched.

import { describe, expect, it } from "vitest";

import type { OmegaMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog } from "./event-log.js";
import { createMemoryTranslator, scopeContains } from "./translator.js";

const PROTOCOL = "omega-memory-scope-ref/v0" as const;

function ref(input: Partial<OmegaMemoryScopeRef> & { id: string }): OmegaMemoryScopeRef {
  return { protocol: PROTOCOL, scope: "agent", ...input } as OmegaMemoryScopeRef;
}

/** An opaque per-conversation scope: valid, but constrains no identity field. */
const unboundA = ref({ id: "conv-tenant-a", scope: "session" });
const unboundB = ref({ id: "conv-tenant-b", scope: "session" });
/** A tenant-bound view scope, the shape a real multi-tenant reader carries. */
const tenantBAgent = ref({ id: "agent-b1", scope: "agent", tenantId: "tenant-b", agentId: "b1" });
const tenantBOrg = ref({ id: "org-b", scope: "org", tenantId: "tenant-b" });
/** A ref that actually claims global authority. */
const globalRoot = ref({ id: "global", scope: "global" });

describe("scopeContains — unbound refs", () => {
  it("an unbound non-global ref contains only itself", () => {
    expect(scopeContains(unboundA, unboundA)).toBe(true); // reflexive, by id
    expect(scopeContains(unboundA, unboundB)).toBe(false);
    expect(scopeContains(unboundA, tenantBAgent)).toBe(false);
  });

  it("a ref that declares itself global still contains every scope", () => {
    expect(scopeContains(globalRoot, tenantBAgent)).toBe(true);
    expect(scopeContains(globalRoot, unboundA)).toBe(true);
  });

  it("identity-field subsumption is unchanged for bound refs", () => {
    expect(scopeContains(tenantBOrg, tenantBAgent)).toBe(true); // org above its agent
    expect(scopeContains(tenantBAgent, tenantBOrg)).toBe(false); // narrower is not an ancestor
    expect(scopeContains(ref({ id: "org-a", scope: "org", tenantId: "tenant-a" }), tenantBAgent)).toBe(false);
  });
});

describe("hierarchy translator — an unbound scope's memory does not leak into other views", () => {
  it("tenant B's view does not see an unbound tenant-A conversation event", () => {
    const log = createMemoryEventLog();
    log.append({ kind: "observe", scope: unboundA, producer: { id: "a", source: "runtime" }, content: { text: "TENANT-A-PRIVATE" } });
    const own = log.append({
      kind: "observe",
      scope: tenantBAgent,
      producer: { id: "b", source: "runtime" },
      content: { text: "tenant B note" }
    });

    const view = createMemoryTranslator({ id: "v", version: "1", scope: tenantBAgent }).translate(log);
    expect(view.entries.map((entry) => entry.eventId)).toEqual([own.id]);
  });

  it("the unbound scope still reads its OWN memory (narrowing, not deletion)", () => {
    const log = createMemoryEventLog();
    const mine = log.append({ kind: "observe", scope: unboundA, producer: { id: "a", source: "runtime" }, content: { text: "mine" } });
    log.append({ kind: "observe", scope: unboundB, producer: { id: "b", source: "runtime" }, content: { text: "theirs" } });

    const view = createMemoryTranslator({ id: "v", version: "1", scope: unboundA }).translate(log);
    expect(view.entries.map((entry) => entry.eventId)).toEqual([mine.id]);
  });

  it("a declared-global event is still inherited by a narrower view", () => {
    const log = createMemoryEventLog();
    const policy = log.append({
      kind: "observe",
      scope: globalRoot,
      producer: { id: "ops", source: "user" },
      content: { text: "house rule" }
    });
    const view = createMemoryTranslator({ id: "v", version: "1", scope: tenantBAgent }).translate(log);
    expect(view.entries.map((entry) => entry.eventId)).toContain(policy.id);
  });
});
