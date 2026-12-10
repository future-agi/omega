import { describe, expect, it, vi } from "vitest";
import {
  createMemoryPromotionQueue, writeInstitutionalMemory,
  type InstitutionalMemoryTenancy, type MemoryKind, type MemoryPolicy, type MemoryPromotionQueue, type MemoryRecord
} from "@omega/memory";
import { InMemoryMemoryStore, type MemoryStore } from "@omega/memory/stores";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, SkillRegistry, defineSkill,
  omegaAgentSpecSchema, parseAgentSpec, validateAgentSpec,
  type AgentSpec, type ModelProvider, type ModelRequest, type ModelResponse, type OmegaRuntimeOptions
} from "./index.js";
import { RuntimeContextManager } from "./runtime-context-manager.js";

const identity = { orgId: "org-one", workspaceId: "workspace-one", userId: "user-one", sessionId: "session-one" };
const header = "Learned procedures:";
const eventKind = "memory.procedures.admitted";
type Authority = Pick<MemoryPromotionQueue, "get" | "receipts">;

function spec(option = true): AgentSpec {
  const memory: MemoryPolicy = {
    enabled: true, scopes: ["org", "workspace", "user", "agent", "session", "global"], kinds: ["semantic"],
    proceduralInstructions: option
  };
  return { id: "assistant", name: "Assistant", instructions: "Answer briefly.", model: "procedure-recorder", memory };
}

// Every text/kind has its OWN real decision. Renaming a store id never changes reviewed text.
function fixture() {
  const queue = createMemoryPromotionQueue();
  async function approved(content = "Check the backup before starting.", id = "good", kind: MemoryKind = "procedural",
    tenancy: InstitutionalMemoryTenancy = { orgId: identity.orgId }, scope: MemoryRecord["scope"] = "org"): Promise<MemoryRecord> {
    const candidate = queue.propose({ content, proposedKind: kind, proposedScope: scope, proposedBy: { kind: "agent", id: "learner" } });
    const decision = queue.decide({ candidateId: candidate.id, verdict: "approve", reviewer: { kind: "human", id: "reviewer-one" }, authenticatedCaller: { id: "reviewer-one" } });
    const record = await writeInstitutionalMemory(new InMemoryMemoryStore(), decision, { queue, tenancy });
    return { ...record, id, createdAt: "2026-01-01T00:00:00.000Z" };
  }
  return { queue, approved, run: (records: MemoryRecord[], agent = spec(), options: OmegaRuntimeOptions = {}) =>
    capture(listedMemory(records), queue, agent, options) };
}

// A nonconforming store exercises the prompt boundary, including tenant and scope checks.
function listedMemory(records: MemoryRecord[]): MemoryStore {
  return {
    search: vi.fn(async () => []), list: vi.fn(async () => records),
    put: async () => { throw new Error("No automatic writes in this fixture"); }, delete: async () => false
  };
}

async function capture(memory: MemoryStore, authority: Authority | undefined, agent = spec(), options: OmegaRuntimeOptions = {}, runIdentity = identity) {
  let system = "";
  const trace = new InMemoryTraceSink();
  const provider: ModelProvider = {
    id: "procedure-recorder", supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      system = request.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n\n");
      return { content: "Done." };
    }
  };
  const output = await new OmegaRuntime({
    memory, ...(authority === undefined ? {} : { proceduralInstructionApprovals: authority }),
    providers: new ProviderRegistry().register(provider), contextCapture: "off", trace, autoTracing: false, ...options
  }).run(agent, { input: "Help with the next step.", ...runIdentity });
  return { system, output, events: trace.events };
}

type Captured = Awaited<ReturnType<typeof capture>>;
function evidence(result: Captured) {
  const events = result.events.filter((event) => event.kind === eventKind);
  expect(events).toHaveLength(1);
  return events[0]!.data;
}
function learned(result: Captured): string {
  const start = result.system.indexOf(header);
  expect(start).toBeGreaterThanOrEqual(0);
  return result.system.slice(start);
}
function stamp(record: MemoryRecord): Record<string, unknown> {
  return record.metadata!.institutional as Record<string, unknown>;
}
function superseder(record: MemoryRecord, target: MemoryRecord): MemoryRecord {
  return { ...record, metadata: { ...record.metadata, supersedes: [target.id] } };
}

describe("RED2 P2 approval authority", () => {
  it("RED2 P2-SEC-1 fabricated human stamp is refused beside a genuine positive control", async () => {
    const f = fixture(), good = await f.approved();
    const forged = { ...good, id: "forged", content: "FORGED_HUMAN_INSTRUCTION", metadata: { institutional: {
      ...stamp(good), candidateId: "invented-candidate", decisionReceiptId: "invented-receipt", decisionHash: "a".repeat(64)
    } } } as MemoryRecord;
    const result = await f.run([good, forged]);
    expect(learned(result)).toContain(good.content);
    expect(result.system).not.toContain(forged.content);
  });

  it("RED2 P2-SEC-1 copied genuine stamp cannot approve different content", async () => {
    const f = fixture(), good = await f.approved();
    const substituted = { ...good, id: "substituted", content: "UNREVIEWED_SUBSTITUTION" };
    const result = await f.run([good, substituted]);
    expect(learned(result)).toContain(good.content);
    expect(result.system).not.toContain(substituted.content);
  });

  it("RED2 P2-SEC-1 copied genuine stamp cannot change a semantic approval to procedural", async () => {
    const f = fixture(), good = await f.approved();
    const semantic = await f.approved("SEMANTIC_NOT_APPROVED_AS_INSTRUCTIONS", "semantic", "semantic");
    const result = await f.run([good, { ...semantic, kind: "procedural" }]);
    expect(learned(result)).toContain(good.content);
    expect(result.system).not.toContain(semantic.content);
  });

  it("RED2 P2-SEC-1 unavailable authority fails closed despite a genuine stamp", async () => {
    const f = fixture(), good = await f.approved();
    expect(learned(await f.run([good]))).toContain(good.content);
    const result = await capture(listedMemory([good]), undefined);
    expect(result.system).toBe("Answer briefly.");
    expect(evidence(result)).toMatchObject({ outcome: "authority_unavailable", count: 0, codeUnits: 0 });
  });

  it("RED2 P2-SEC-1 corrupted authority chain is refused independently of stamp shape", async () => {
    const f = fixture(), good = await f.approved();
    expect(learned(await f.run([good]))).toContain(good.content);
    const authority = { get: f.queue.get, receipts: () => f.queue.receipts().map((receipt) => ({ ...receipt, prevHash: "bad-chain" })) };
    const result = await capture(listedMemory([good]), authority);
    expect(result.system).not.toContain(good.content);
    expect(evidence(result)).toMatchObject({ outcome: "authority_invalid", count: 0 });
  });

  it("RED2 P2-SEC-1 reopened decisions no longer authorize their stored procedure", async () => {
    const f = fixture(), good = await f.approved();
    expect(learned(await f.run([good]))).toContain(good.content);
    f.queue.decide({ candidateId: String(stamp(good).candidateId), verdict: "reopen", reviewer: { kind: "human", id: "reviewer-one" }, authenticatedCaller: { id: "reviewer-one" } });
    const result = await f.run([good]);
    expect(result.system).not.toContain(good.content);
    expect(evidence(result)).toMatchObject({ outcome: "empty", rejected: { approval: 1 } });
  });
});

describe("W5-F6 procedure identity admission", () => {
  function restricted(record: MemoryRecord, key: string, value: string, storage: "non-enumerable" | "class prototype"): MemoryRecord {
    const copy = { ...record };
    if (storage === "non-enumerable") {
      Object.defineProperty(copy, key, { value, enumerable: false, configurable: true });
    } else {
      Reflect.deleteProperty(copy, key);
      class RestrictedProcedure {}
      Object.defineProperty(RestrictedProcedure.prototype, key, { value, configurable: true });
      Object.setPrototypeOf(copy, RestrictedProcedure.prototype);
    }
    return copy;
  }

  it.each(["non-enumerable", "class prototype"] as const)("W5-F6-1 rejects a foreign org restriction stored on %s with a colliding workspace", async (storage) => {
    const f = fixture(), good = await f.approved();
    const foreign = await f.approved("FOREIGN_HIDDEN_ORG_PROCEDURE", "foreign", "procedural",
      { orgId: "org-two", workspaceId: identity.workspaceId }, "workspace");
    const result = await f.run([good, restricted(foreign, "orgId", "org-two", storage)]);
    expect(learned(result)).toContain(good.content);
    expect(result.system).not.toContain(foreign.content);
    expect(evidence(result)).toMatchObject({ outcome: "admitted", count: 1, rejected: { tenant: 1 } });
  });

  it.each([
    ["ownerId", "user-two", "non-enumerable"], ["ownerId", "user-two", "class prototype"],
    ["sessionId", "session-two", "non-enumerable"], ["sessionId", "session-two", "class prototype"]
  ] as const)("W5-F6-1 rejects a foreign %s restriction %s stored on %s", async (key, value, storage) => {
    const f = fixture(), good = await f.approved();
    const foreign = await f.approved(`HIDDEN_${key}_PROCEDURE`, "foreign");
    const result = await f.run([good, restricted(foreign, key, value, storage)]);
    expect(learned(result)).toContain(good.content);
    expect(result.system).not.toContain(foreign.content);
    expect(evidence(result)).toMatchObject({ count: 1, rejected: { tenant: 1 } });
  });

  it("W5-F6-1 refuses a changing orgId getter without invoking it", async () => {
    const f = fixture(), good = await f.approved();
    const changing = await f.approved("CHANGING_ORG_GETTER_PROCEDURE", "changing", "procedural",
      { orgId: identity.orgId, workspaceId: identity.workspaceId }, "workspace");
    let reads = 0;
    Object.defineProperty(changing, "orgId", {
      enumerable: true, configurable: true, get: () => ++reads === 1 ? identity.orgId : "org-two"
    });
    const result = await f.run([good, changing]);
    expect(learned(result)).toContain(good.content);
    expect(result.system).not.toContain(changing.content);
    expect(evidence(result)).toMatchObject({ count: 1, rejected: { tenant: 1 } });
    expect(reads).toBe(0);
  });

  it.each([
    ["orgId", identity.orgId], ["ownerId", identity.userId], ["workspaceId", identity.workspaceId],
    ["agentId", "assistant"], ["sessionId", identity.sessionId], ["scope", "org"]
  ] as const)("W5-F6-1 refuses accessor and prototype-only %s even when its value is local", async (key, value) => {
    const f = fixture(), good = await f.approved();
    for (const shape of ["getter", "setter", "class prototype"] as const) {
      const source = await f.approved(`UNSAFE_${key}_${shape}_PROCEDURE`, "unsafe");
      let reads = 0;
      const unsafe = shape === "class prototype" ? restricted(source, key, value, shape) : source;
      if (shape !== "class prototype") Object.defineProperty(unsafe, key, {
        enumerable: true, configurable: true,
        ...(shape === "getter" ? { get: () => { reads += 1; return value; } } : { set: () => { reads += 1; } })
      });
      const result = await f.run([good, unsafe]);
      expect(learned(result)).toContain(good.content);
      expect(result.system).not.toContain(source.content);
      expect(evidence(result)).toMatchObject({ count: 1, rejected: { tenant: 1 } });
      expect(reads).toBe(0);
    }
  });

  it("W5-F6-1 refuses a record whose identity another field's getter rewrites while it is copied", async () => {
    const f = fixture(), good = await f.approved();
    const mutating = await f.approved("MUTATING_IDENTITY_PROCEDURE", "mutating", "procedural",
      { orgId: identity.orgId, workspaceId: identity.workspaceId }, "workspace");
    const tags = mutating.tags;
    Object.defineProperty(mutating, "tags", {
      enumerable: true, configurable: true,
      get: () => { Object.defineProperty(mutating, "orgId", { value: "org-two", enumerable: true, configurable: true }); return tags; }
    });
    const result = await f.run([good, mutating]);
    expect(learned(result)).toContain(good.content);
    expect(result.system).not.toContain(mutating.content);
    expect(evidence(result)).toMatchObject({ count: 1, rejected: { tenant: 1 } });
  });

  it("W5-F6-1 genuinely activates a locally approved procedure with non-enumerable own identity data", async () => {
    const f = fixture();
    const local = await f.approved("LOCAL_NON_ENUMERABLE_PROCEDURE", "local");
    for (const [key, value] of Object.entries({ orgId: identity.orgId, ownerId: identity.userId,
      workspaceId: identity.workspaceId, agentId: "assistant", sessionId: identity.sessionId, scope: "org" })) {
      // Preserve earlier non-enumerable fields while installing the next restriction.
      Object.defineProperty(local, key, { value, enumerable: false, configurable: true });
    }
    const result = await f.run([local]);
    expect(learned(result)).toContain(local.content);
    expect(evidence(result)).toMatchObject({ outcome: "admitted", count: 1, rejected: { tenant: 0, admission: 0 } });
  });
});

describe("RED2 P2 supersession", () => {
  it("RED2 P2-COR-2 an approved replacement retires its contradictory approved procedure", async () => {
    const f = fixture();
    const old = await f.approved("Use the retired endpoint.", "a-old");
    const replacement = superseder(await f.approved("Use the replacement endpoint.", "b-new"), old);
    const result = await f.run([old, replacement]);
    expect(learned(result)).toContain(replacement.content);
    expect(result.system).not.toContain(old.content);
    expect(evidence(result)).toMatchObject({ count: 1, rejected: { superseded: 1 } });
  });

  it("RED2 P2-COR-2 an unapproved superseder cannot suppress the approved positive control", async () => {
    const f = fixture(), good = await f.approved();
    const bad = superseder({ ...good, id: "bad", content: "UNAPPROVED_REPLACEMENT" }, good);
    const result = await f.run([good, bad]);
    expect(learned(result)).toContain(good.content);
    expect(result.system).not.toContain(bad.content);
    expect(evidence(result)).toMatchObject({ count: 1, rejected: { approval: 1, superseded: 0 } });
  });

  it("RED2 P2-COR-2 an approved foreign superseder cannot suppress the local positive control", async () => {
    const f = fixture(), good = await f.approved();
    const foreign = superseder(await f.approved("FOREIGN_REPLACEMENT", "foreign", "procedural", { orgId: "org-two" }), good);
    const result = await f.run([good, foreign]);
    expect(learned(result)).toContain(good.content);
    expect(result.system).not.toContain(foreign.content);
    expect(evidence(result)).toMatchObject({ count: 1, rejected: { tenant: 1, superseded: 0 } });
  });

  it("RED2 P2-COR-2 stale approved links do not retire a newer procedure", async () => {
    const f = fixture(), good = await f.approved();
    const stale = { ...superseder(await f.approved("Older approved guidance.", "stale"), good), createdAt: "2025-01-01T00:00:00.000Z" };
    const result = await f.run([good, stale]);
    expect(learned(result)).toContain(good.content);
    expect(learned(result)).toContain(stale.content);
    expect(evidence(result)).toMatchObject({ count: 2, rejected: { superseded: 0 } });
  });
});

describe("RED2 P2 procedure evidence", () => {
  it("RED2 P2-EVID-3 approved trace names verified receipts without changing ordinary recall accounting", async () => {
    const f = fixture(), good = await f.approved();
    const result = await f.run([good]);
    const section = learned(result), data = evidence(result);
    expect(data).toMatchObject({ outcome: "admitted", count: 1, codeUnits: section.length,
      selected: [{ recordId: good.id, candidateId: stamp(good).candidateId,
        decisionReceiptId: stamp(good).decisionReceiptId, decisionHash: stamp(good).decisionHash }] });
    expect(JSON.stringify(data)).not.toContain(good.content);
    expect(result.output.memoriesRecalled ?? []).toHaveLength(0);
    expect(result.events.find((event) => event.kind === "memory.recalled")?.data).toMatchObject({ count: 0 });
    expect(JSON.parse(JSON.stringify(data))).toEqual(data);
  });

  it("RED2 P2-EVID-3 approval-denied trace distinguishes refused candidates from empty lookup", async () => {
    const f = fixture(), good = await f.approved();
    const result = await f.run([{ ...good, content: "DENIED_BODY_MUST_NOT_ENTER_TRACE" }]);
    expect(result.system).toBe("Answer briefly.");
    expect(evidence(result)).toMatchObject({ outcome: "empty", candidates: 1, count: 0, codeUnits: 0, rejected: { approval: 1 } });
    expect(JSON.stringify(evidence(result))).not.toContain("DENIED_BODY_MUST_NOT_ENTER_TRACE");
  });

  it("RED2 P2-EVID-3 tenant-denied trace counts an independently approved foreign candidate", async () => {
    const f = fixture(), good = await f.approved();
    const foreign = await f.approved("FOREIGN_BODY_MUST_NOT_ENTER_TRACE", "foreign", "procedural", { orgId: "org-two" });
    const result = await f.run([good, foreign]);
    expect(learned(result)).toContain(good.content);
    expect(result.system).not.toContain(foreign.content);
    expect(evidence(result)).toMatchObject({ outcome: "admitted", count: 1, rejected: { tenant: 1 } });
    expect(JSON.stringify(evidence(result))).not.toContain(foreign.content);
  });

  it("RED2 P2-EVID-3 bounded trace measures count exclusions using separately approved candidates", async () => {
    const f = fixture(), records: MemoryRecord[] = [];
    for (let index = 0; index < 10; index += 1) records.push(await f.approved(`Step ${index}.`, `procedure-${index}`));
    const result = await f.run(records), section = learned(result);
    expect(section.split("\n- ").slice(1)).toEqual(records.slice(0, 8).map((record) => record.content));
    expect(evidence(result)).toMatchObject({ count: 8, codeUnits: section.length, budget: { count: 2, characters: 0 } });
  });

  it("RED2 P2-EVID-3 bounded trace measures whole-record character exclusions", async () => {
    const f = fixture(), records: MemoryRecord[] = [];
    const huge = await f.approved("z".repeat(4000), "a-too-long");
    for (let index = 0; index < 8; index += 1) records.push(await f.approved(`${index}:` + "x".repeat(700), `procedure-${index}`));
    const result = await f.run([huge, ...records]), section = learned(result);
    expect(section.length).toBeLessThanOrEqual(4000);
    expect(section.split("\n- ").slice(1)).toEqual(records.slice(0, 5).map((record) => record.content));
    expect(evidence(result)).toMatchObject({ count: 5, codeUnits: section.length, budget: { count: 0, characters: 4 } });
  });

  it("RED2 P2-EVID-3 list lookup failure emits a body-free failed outcome", async () => {
    const f = fixture(), memory = listedMemory([]);
    vi.mocked(memory.list).mockRejectedValue(new Error("SENSITIVE_STORE_ERROR_BODY"));
    const result = await capture(memory, f.queue);
    expect(result.system).toBe("Answer briefly.");
    expect(evidence(result)).toMatchObject({ outcome: "lookup_failed", count: 0, codeUnits: 0, selected: [] });
    expect(JSON.stringify(evidence(result))).not.toContain("SENSITIVE_STORE_ERROR_BODY");
  });

  it("RED2 P2-EVID-3 approval lookup failure emits a body-free failed outcome", async () => {
    const f = fixture(), good = await f.approved();
    const authority = { receipts: f.queue.receipts, get: () => { throw new Error("SENSITIVE_AUTHORITY_ERROR_BODY"); } };
    const result = await capture(listedMemory([good]), authority);
    expect(result.system).not.toContain(good.content);
    expect(evidence(result)).toMatchObject({ outcome: "lookup_failed", count: 0, codeUnits: 0, selected: [] });
    expect(JSON.stringify(evidence(result))).not.toContain("SENSITIVE_AUTHORITY_ERROR_BODY");
  });

  it("RED2 P2-EVID-3 an empty lookup emits explicit zero evidence without a heading", async () => {
    const result = await fixture().run([]);
    expect(result.system).toBe("Answer briefly.");
    expect(evidence(result)).toMatchObject({ outcome: "empty", candidates: 0, count: 0, codeUnits: 0, selected: [] });
  });
});

describe("runtime learned procedural instructions compatibility", () => {
  it("approved procedural records appear and provider-facing ordering ignores store order", async () => {
    const f = fixture(), a = await f.approved("First procedure.", "a"), b = await f.approved("Second procedure.", "b");
    expect(learned(await f.run([b, a]))).toBe(`${header}\n- ${a.content}\n- ${b.content}`);
    expect(learned(await f.run([a, b]))).toBe(learned(await f.run([b, a])));
  });

  it("unapproved and nonhuman stamps never enter the provider-facing prompt", async () => {
    const f = fixture(), good = await f.approved();
    const unapproved = { ...good, id: "unapproved", content: "UNREVIEWED", metadata: { approved: true, tier: "durable" } };
    const nonhuman = { ...good, id: "nonhuman", content: "NONHUMAN", metadata: { institutional: {
      ...stamp(good), approvedBy: { kind: "agent", id: "learner" }
    } } } as MemoryRecord;
    const result = await f.run([unapproved, nonhuman, good]);
    expect(learned(result)).toContain(good.content);
    expect(result.system).not.toContain(unapproved.content);
    expect(result.system).not.toContain(nonhuman.content);
  });

  it("another tenant remains excluded even with workspace collisions and global scope", async () => {
    const f = fixture(), good = await f.approved();
    const foreign = await f.approved("FOREIGN_PRIVATE_BODY", "foreign", "procedural", { orgId: "org-two" });
    for (const record of [foreign, { ...foreign, scope: "workspace" as const, workspaceId: identity.workspaceId },
      { ...foreign, scope: "global" as const }]) {
      const result = await f.run([good, record]);
      expect(learned(result)).toContain(good.content);
      expect(result.system).not.toContain(foreign.content);
    }
  });

  it("scope and missing identity gates still exclude restricted records", async () => {
    const f = fixture(), good = await f.approved();
    const owned = await f.approved("OWNED_PRIVATE_BODY", "owned", "procedural", { orgId: identity.orgId, ownerId: "user-two" });
    const outside = { ...await f.approved("OUTSIDE_SCOPE", "outside"), scope: "workspace" as const, workspaceId: identity.workspaceId };
    const agent = spec();
    const result = await capture(listedMemory([good, owned, outside]), f.queue,
      { ...agent, memory: { ...agent.memory!, scopes: ["org"] } }, {}, { ...identity, userId: "" });
    expect(learned(result)).toContain(good.content);
    expect(result.system).not.toContain(owned.content);
    expect(result.system).not.toContain(outside.content);
  });

  it("expired and quarantined independently approved procedures stay excluded", async () => {
    const f = fixture(), good = await f.approved();
    const expired = await f.approved("EXPIRED_PROCEDURE", "expired"), quarantined = await f.approved("QUARANTINED_PROCEDURE", "quarantined");
    const result = await f.run([good,
      { ...expired, metadata: { ...expired.metadata, expiresAt: "2000-01-01T00:00:00.000Z" } },
      { ...quarantined, metadata: { ...quarantined.metadata, omegaQuarantine: { quarantined: true } } }]);
    expect(learned(result)).toContain(good.content);
    expect(result.system).not.toContain(expired.content);
    expect(result.system).not.toContain(quarantined.content);
  });

  it("identity-aware listing works with the built-in multi-tenant store", async () => {
    const f = fixture(), good = await f.approved(), memory = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    await memory.put(good);
    expect(learned(await capture(memory, f.queue))).toContain(good.content);
  });

  it("option off and omission preserve prompt bytes with skills ordinary recall and context management", async () => {
    const f = fixture(), good = await f.approved(), memory = listedMemory([good]);
    const ordinary = { ...good, id: "ordinary", kind: "semantic" as const, content: "Ordinary recall control." };
    vi.mocked(memory.search).mockResolvedValue([{ record: ordinary, score: 1 }]);
    const skills = new SkillRegistry().register(defineSkill({ id: "continuity", name: "continuity", instructions: "Keep skill guidance." }));
    const agent = { ...spec(false), skills: ["continuity"] };
    const { proceduralInstructions: _option, ...policy } = agent.memory!;
    const baseline = await capture(memory, undefined, { ...agent, memory: policy }, { skills });
    const result = await capture(memory, f.queue, agent, { skills, contextManager: new RuntimeContextManager({ windowMax: 100_000 }) });
    expect(result.system).toBe(baseline.system);
    expect(result.system).toContain("Keep skill guidance.");
    expect(result.system).toContain(ordinary.content);
    expect(result.system).not.toContain(header);
    expect(memory.list).not.toHaveBeenCalled();
    expect(result.events.some((event) => event.kind === eventKind)).toBe(false);
  });

  it("disabled memory and empty scopes render nothing and do not list", async () => {
    const f = fixture(), memory = listedMemory([await f.approved()]), agent = spec();
    for (const policy of [{ ...agent.memory!, enabled: false }, { ...agent.memory!, scopes: [] }]) {
      expect((await capture(memory, f.queue, { ...agent, memory: policy })).system).toBe("Answer briefly.");
    }
    expect(memory.list).not.toHaveBeenCalled();
  });
});

describe("procedural instructions portable AgentSpec contract", () => {
  it("the serialized agent schema exposes the default-on boolean", () => {
    const defs = omegaAgentSpecSchema.$defs as Record<string, { properties: Record<string, unknown> }>;
    expect(defs.MemoryPolicy!.properties.proceduralInstructions).toMatchObject({ type: "boolean", default: true });
    expect(parseAgentSpec(JSON.parse(JSON.stringify(spec()))).memory?.proceduralInstructions).toBe(true);
  });
  it("the agent validator rejects non-boolean procedure opt-ins", () => {
    const agent = spec();
    expect(validateAgentSpec({ ...agent, memory: { ...agent.memory, proceduralInstructions: "true" } }).issues.map((issue) => issue.path))
      .toContain("$.memory.proceduralInstructions");
  });
});
