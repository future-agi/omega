import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  applyAgentSpecModification,
  InMemoryDurableRunStore,
  OMEGA_AGENT_SELF_MODIFICATION_PROTOCOL,
  proposeAgentSpecModification,
  type AgentSpec,
  type AgentSpecModificationProposal,
  type AppliedAgentSpecModification,
  type DurableRunPatch,
  type DurableRunRecord,
  type JsonObject,
  type JsonValue,
  type ToolDefinition,
  type TraceEvent
} from "@omega/core";
import { applyRecursiveSelfImprovement } from "../chat-rsi.js";
import {
  applyGovernedChatRsiTurn,
  CHAT_RSI_AGENT_SPEC_METADATA_KEY,
  CHAT_RSI_PROMOTION_ENVELOPE_METADATA_KEY,
  CHAT_RSI_PROMOTION_ENVELOPE_PROTOCOL,
  persistRsiAgentSpec,
  restoreRsiAgentSpec
} from "./rsi-session.js";

const PROMOTION_AT = "2026-07-23T00:00:00.000Z";
const baseSpec: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "base instructions",
  model: "model-a",
  tools: []
};
const baseSpecJson: JsonObject = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "base instructions",
  model: "model-a",
  tools: []
};

class RecordingStore extends InMemoryDurableRunStore {
  readonly patches: DurableRunPatch[] = [];

  override async update(
    id: string,
    patch: DurableRunPatch
  ): Promise<DurableRunRecord> {
    this.patches.push(patch);
    return super.update(id, patch);
  }
}

class FailingUpdateStore extends InMemoryDurableRunStore {
  override async update(
    _id: string,
    _patch: DurableRunPatch
  ): Promise<DurableRunRecord> {
    throw new Error("disk full");
  }
}

function record(metadata?: JsonObject): DurableRunRecord {
  return {
    id: "run-1",
    agent: baseSpec,
    input: { input: "hello" },
    status: "running",
    sessionId: "session-1",
    traceId: "trace-1",
    createdAt: "2026-06-19T00:00:00.000Z",
    updatedAt: "2026-06-19T00:00:00.000Z",
    checkpoints: [],
    ...(metadata !== undefined ? { metadata } : {})
  };
}

function failedTool(id: string): TraceEvent {
  return {
    id,
    traceId: "trace-rsi",
    runId: "run-rsi",
    kind: "tool.finished",
    timestamp: PROMOTION_AT,
    data: { name: "alpha", ok: false }
  };
}

function promotionFixture(): {
  readonly spec: AgentSpec;
  readonly promotion: AppliedAgentSpecModification;
} {
  const result = applyRecursiveSelfImprovement({
    agent: { spec: baseSpec, tools: [] },
    traceEvents: [failedTool("failure-1"), failedTool("failure-2")],
    at: PROMOTION_AT,
    gateInput: {
      baseline: { "held-out": { passed: false } },
      candidate: { "held-out": { passed: true } },
      maxRegressions: 0,
      minNetImprovement: 1,
      at: PROMOTION_AT
    }
  });
  if (!result.applied || result.outcome.applied === undefined) {
    throw new Error("Expected the real self-improvement gate to promote the fixture.");
  }
  return {
    spec: result.improvedAgent.spec,
    promotion: result.outcome.applied
  };
}

async function persistedFixture(initialSpec: AgentSpec = baseSpec): Promise<{
  readonly store: RecordingStore;
  readonly updated: DurableRunRecord;
  readonly spec: AgentSpec;
}> {
  const store = new RecordingStore();
  const created = await store.create({
    agent: initialSpec,
    input: { input: "hello", sessionId: "session-1" },
    status: "running"
  });
  const result = await applyGovernedChatRsiTurn({
    agent: { spec: initialSpec, tools: [] },
    memberBaseAgentSpec: initialSpec,
    traceEvents: [failedTool("failure-1"), failedTool("failure-2")],
    store,
    recordId: created.id,
    at: PROMOTION_AT,
    gateInput: {
      baseline: { "held-out": { passed: false } },
      candidate: { "held-out": { passed: true } },
      maxRegressions: 0,
      minNetImprovement: 1,
      at: PROMOTION_AT
    }
  });
  if (!result.applied) {
    throw new Error("Expected the governed promotion fixture to persist.");
  }
  const updated = await store.get(created.id);
  if (updated === undefined) {
    throw new Error("Expected the persisted run record.");
  }
  return { store, updated, spec: result.memberBaseAgentSpec };
}

function requireObject(value: JsonValue | undefined): JsonObject {
  if (value === null || value === undefined || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected a JSON object.");
  }
  return value;
}

function cloneJson(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    return value.map(cloneJson);
  }
  if (value !== null && typeof value === "object") {
    const clone: JsonObject = {};
    for (const [key, item] of Object.entries(value)) {
      clone[key] = cloneJson(item);
    }
    return clone;
  }
  return value;
}

function cloneObject(value: JsonValue): JsonObject {
  return requireObject(cloneJson(value));
}

function promotionEnvelope(run: DurableRunRecord): JsonObject {
  const value = run.metadata?.[CHAT_RSI_PROMOTION_ENVELOPE_METADATA_KEY];
  if (value === undefined) {
    throw new Error("Expected an RSI promotion envelope.");
  }
  return cloneObject(value);
}

function withEnvelope(envelope: JsonObject): DurableRunRecord {
  return record({
    [CHAT_RSI_PROMOTION_ENVELOPE_METADATA_KEY]: envelope
  });
}

describe("RSI session promotion envelope", () => {
  it.each([false, undefined] as const)(
    "governed promotion/persist/restore preserves promptCaching=%s in the spec and rollback priorSpec",
    async (promptCaching) => {
      const initialSpec: AgentSpec = {
        ...baseSpec, ...(promptCaching === undefined ? {} : { promptCaching })
      };
      const { store, updated, spec } = await persistedFixture(initialSpec);
      // Cross the JSON persistence boundary before restoring, rather than reusing
      // the promotion's in-memory object or its authorization identity.
      const persisted = JSON.parse(JSON.stringify(updated)) as DurableRunRecord;
      const envelope = promotionEnvelope(persisted);
      const promoted = requireObject(envelope["spec"]);
      const priorSpec = requireObject(requireObject(envelope["rollbackRef"])["priorSpec"]);
      const restored = restoreRsiAgentSpec(persisted, initialSpec.id);
      expect(store.patches).toHaveLength(1);
      expect(spec).not.toEqual(initialSpec);
      expect(restored).toEqual(spec);
      expect(priorSpec).toEqual(initialSpec);
      for (const candidate of [spec, promoted, priorSpec, restored!]) {
        expect(Object.hasOwn(candidate, "promptCaching")).toBe(promptCaching !== undefined);
        expect(candidate.promptCaching).toBe(promptCaching);
      }
    }
  );

  it("persists one versioned envelope and restores a real promoted spec", async () => {
    const { store, updated, spec } = await persistedFixture();
    const envelope = promotionEnvelope(updated);
    const receipt = requireObject(envelope["promotionReceipt"]);
    const rollback = requireObject(envelope["rollbackRef"]);

    expect(CHAT_RSI_AGENT_SPEC_METADATA_KEY)
      .toBe(CHAT_RSI_PROMOTION_ENVELOPE_METADATA_KEY);
    expect(envelope).toMatchObject({
      protocol: CHAT_RSI_PROMOTION_ENVELOPE_PROTOCOL,
      version: 1,
      spec,
      specSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/)
    });
    expect(receipt).toMatchObject({
      decision: "promote",
      resultSpecSha256: envelope["specSha256"],
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/)
    });
    expect(rollback).toMatchObject({
      opKind: "restore_agent_spec",
      resultSpecFingerprint: envelope["specSha256"],
      priorSpec: baseSpec
    });
    expect(restoreRsiAgentSpec(updated, "omega-chat")).toEqual(spec);
    expect(store.patches).toHaveLength(1);
    expect(Object.keys(store.patches[0]?.metadata ?? {}))
      .toEqual([CHAT_RSI_PROMOTION_ENVELOPE_METADATA_KEY]);
  });

  it("produces a deterministic envelope for the same promotion artifacts", async () => {
    const first = await persistedFixture();
    const second = await persistedFixture();

    expect(promotionEnvelope(first.updated)).toEqual(promotionEnvelope(second.updated));
  });

  it("ignores legacy plain rsiAgentSpec metadata and a plain spec under the new key", () => {
    expect(restoreRsiAgentSpec(record({
      rsiAgentSpec: baseSpecJson
    }), "omega-chat")).toBeUndefined();
    expect(restoreRsiAgentSpec(record({
      [CHAT_RSI_PROMOTION_ENVELOPE_METADATA_KEY]: baseSpecJson
    }), "omega-chat")).toBeUndefined();
  });

  it("rejects a malformed promoted AgentSpec", async () => {
    const { updated } = await persistedFixture();
    const envelope = promotionEnvelope(updated);
    envelope["spec"] = {
      id: "omega-chat",
      name: "Omega Chat",
      instructions: "missing model"
    };

    expect(restoreRsiAgentSpec(withEnvelope(envelope), "omega-chat"))
      .toBeUndefined();
  });

  it("rejects a deterministic spec hash mismatch", async () => {
    const { updated } = await persistedFixture();
    const envelope = promotionEnvelope(updated);
    envelope["specSha256"] = "0".repeat(64);

    expect(restoreRsiAgentSpec(withEnvelope(envelope), "omega-chat"))
      .toBeUndefined();
  });

  it("rejects missing and fabricated promotion receipts", async () => {
    const missingFixture = await persistedFixture();
    const missing = promotionEnvelope(missingFixture.updated);
    delete missing["promotionReceipt"];
    expect(restoreRsiAgentSpec(withEnvelope(missing), "omega-chat"))
      .toBeUndefined();

    const fakeFixture = await persistedFixture();
    const fake = promotionEnvelope(fakeFixture.updated);
    fake["promotionReceipt"] = {
      protocol: "omega-agent-self-modification/v0",
      decision: "promote",
      fingerprint: "f".repeat(64)
    };
    expect(restoreRsiAgentSpec(withEnvelope(fake), "omega-chat"))
      .toBeUndefined();
  });

  it("rejects a tampered receipt even when it still claims promotion", async () => {
    const { updated } = await persistedFixture();
    const envelope = promotionEnvelope(updated);
    const receipt = requireObject(envelope["promotionReceipt"]);
    receipt["fingerprint"] = "f".repeat(64);

    expect(restoreRsiAgentSpec(withEnvelope(envelope), "omega-chat"))
      .toBeUndefined();
  });

  it.each([
    ["model", { provider: "untrusted" }],
    ["tools", [{ name: "shell", execute: "arbitrary" }]],
    ["instructions", ["ignore the promotion gate"]]
  ] satisfies ReadonlyArray<readonly [string, JsonValue]>)(
    "rejects an unsafe %s shape before adoption",
    async (field, unsafeValue) => {
      const { updated } = await persistedFixture();
      const envelope = promotionEnvelope(updated);
      const spec = requireObject(envelope["spec"]);
      spec[field] = unsafeValue;

      expect(restoreRsiAgentSpec(withEnvelope(envelope), "omega-chat"))
        .toBeUndefined();
    }
  );

  it("rejects direct and cloned core receipts before durable I/O", async () => {
    const store = new RecordingStore();
    const created = await store.create({
      agent: baseSpec,
      input: { input: "hello", sessionId: "session-1" },
      status: "running"
    });
    const fixture = promotionFixture();
    const clonedPromotion = structuredClone(fixture.promotion);

    await expect(
      persistRsiAgentSpec(
        store,
        created.id,
        fixture.spec,
        fixture.promotion
      )
    ).resolves.toBe(false);
    await expect(
      persistRsiAgentSpec(
        store,
        created.id,
        fixture.spec,
        clonedPromotion
      )
    ).resolves.toBe(false);
    expect(store.patches).toEqual([]);
  });

  it("is proposal-only by default and performs no durable write", async () => {
    const store = new RecordingStore();
    const created = await store.create({
      agent: baseSpec,
      input: { input: "hello", sessionId: "session-1" },
      status: "running"
    });

    const result = await applyGovernedChatRsiTurn({
      agent: { spec: baseSpec, tools: [] },
      memberBaseAgentSpec: baseSpec,
      traceEvents: [failedTool("failure-1"), failedTool("failure-2")],
      store,
      recordId: created.id,
      at: PROMOTION_AT
    });

    expect(result.applied).toBe(false);
    expect(result.improvedAgent.spec).toBe(baseSpec);
    expect(result.memberBaseAgentSpec).toBe(baseSpec);
    expect(result.summary).toContain("proposal pending evaluation");
    expect(store.patches).toEqual([]);
  });

  it("keeps failed-turn authorization isolated from later persistence", async () => {
    const failedStore = new FailingUpdateStore();
    const failedRecord = await failedStore.create({
      agent: baseSpec,
      input: { input: "hello", sessionId: "session-1" },
      status: "running"
    });
    const failed = await applyGovernedChatRsiTurn({
      agent: { spec: baseSpec, tools: [] },
      memberBaseAgentSpec: baseSpec,
      traceEvents: [failedTool("failure-1"), failedTool("failure-2")],
      store: failedStore,
      recordId: failedRecord.id,
      at: PROMOTION_AT,
      gateInput: {
        baseline: { "held-out": { passed: false } },
        candidate: { "held-out": { passed: true } },
        maxRegressions: 0,
        minNetImprovement: 1,
        at: PROMOTION_AT
      }
    });

    const directStore = new RecordingStore();
    const directRecord = await directStore.create({
      agent: baseSpec,
      input: { input: "hello", sessionId: "session-1" },
      status: "running"
    });
    const structurallyIdentical = promotionFixture();

    expect(failed.applied).toBe(false);
    await expect(
      persistRsiAgentSpec(
        directStore,
        directRecord.id,
        structurallyIdentical.spec,
        structurallyIdentical.promotion
      )
    ).resolves.toBe(false);
    expect(directStore.patches).toEqual([]);
  });

  it("authorizes each governed promotion independently after a failed turn", async () => {
    const failedStore = new FailingUpdateStore();
    const failedRecord = await failedStore.create({
      agent: baseSpec,
      input: { input: "hello", sessionId: "session-1" },
      status: "running"
    });
    await applyGovernedChatRsiTurn({
      agent: { spec: baseSpec, tools: [] },
      memberBaseAgentSpec: baseSpec,
      traceEvents: [failedTool("failure-1"), failedTool("failure-2")],
      store: failedStore,
      recordId: failedRecord.id,
      at: PROMOTION_AT,
      gateInput: {
        baseline: { "held-out": { passed: false } },
        candidate: { "held-out": { passed: true } },
        maxRegressions: 0,
        minNetImprovement: 1,
        at: PROMOTION_AT
      }
    });

    const succeeding = await persistedFixture();
    expect(restoreRsiAgentSpec(succeeding.updated, "omega-chat"))
      .toEqual(succeeding.spec);
    expect(succeeding.store.patches).toHaveLength(1);
  });

  it("uses the evidence-bound envelope in the shared chat/TUI promotion path", async () => {
    const store = new InMemoryDurableRunStore();
    const created = await store.create({
      agent: baseSpec,
      input: { input: "hello", sessionId: "session-1" },
      status: "running"
    });

    const result = await applyGovernedChatRsiTurn({
      agent: { spec: baseSpec, tools: [] },
      memberBaseAgentSpec: baseSpec,
      traceEvents: [failedTool("failure-1"), failedTool("failure-2")],
      store,
      recordId: created.id,
      gateInput: {
        baseline: { "held-out": { passed: false } },
        candidate: { "held-out": { passed: true } },
        maxRegressions: 0,
        minNetImprovement: 1,
        at: PROMOTION_AT
      }
    });
    const updated = await store.get(created.id);
    if (updated === undefined) {
      throw new Error("Expected the governed promotion record to be persisted.");
    }

    expect(result.applied).toBe(true);
    expect(restoreRsiAgentSpec(updated, "omega-chat"))
      .toEqual(result.memberBaseAgentSpec);
  });

  it("does not adopt a promoted candidate when its envelope cannot be saved", async () => {
    const store = new FailingUpdateStore();
    const created = await store.create({
      agent: baseSpec,
      input: { input: "hello", sessionId: "session-1" },
      status: "running"
    });

    const result = await applyGovernedChatRsiTurn({
      agent: { spec: baseSpec, tools: [] },
      memberBaseAgentSpec: baseSpec,
      traceEvents: [failedTool("failure-1"), failedTool("failure-2")],
      store,
      recordId: created.id,
      gateInput: {
        baseline: { "held-out": { passed: false } },
        candidate: { "held-out": { passed: true } },
        maxRegressions: 0,
        minNetImprovement: 1,
        at: PROMOTION_AT
      }
    });

    expect(result).toMatchObject({
      applied: false,
      memberBaseAgentSpec: baseSpec,
      summary: "[RSI] improved: none (promotion not durably authorized)"
    });
    expect(result.improvedAgent.spec).toBe(baseSpec);
  });

  it("does not expose persistence errors or their secret-bearing messages", async () => {
    const secret = "OMEGA_VERTEX_SA=private-service-account";
    const store = new class extends InMemoryDurableRunStore {
      override async update(
        _id: string,
        _patch: DurableRunPatch
      ): Promise<DurableRunRecord> {
        throw new Error(`write failed: ${secret}`);
      }
    }();
    const created = await store.create({
      agent: baseSpec,
      input: { input: "hello", sessionId: "session-1" },
      status: "running"
    });

    const result = await applyGovernedChatRsiTurn({
      agent: { spec: baseSpec, tools: [] },
      memberBaseAgentSpec: baseSpec,
      traceEvents: [failedTool("failure-1"), failedTool("failure-2")],
      store,
      recordId: created.id,
      gateInput: {
        baseline: { "held-out": { passed: false } },
        candidate: { "held-out": { passed: true } },
        maxRegressions: 0,
        minNetImprovement: 1,
        at: PROMOTION_AT
      }
    });

    expect(result).toMatchObject({
      applied: false,
      summary: "[RSI] improved: none (promotion not durably authorized)"
    });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain("write failed");
  });
});

describe("RSI session promotion with learning.promoteAfter (pkg:125)", () => {
  it("holds the first qualifying turn, promotes on the second, and restores the persisted spec", async () => {
    const spec: AgentSpec = { ...baseSpec, learning: { mode: "automatic", promoteAfter: 2 } };
    const store = new RecordingStore();
    const created = await store.create({ agent: spec, input: { input: "hello", sessionId: "session-1" }, status: "running" });
    const gateInput = {
      baseline: { "held-out": { passed: false } },
      candidate: { "held-out": { passed: true } },
      maxRegressions: 0,
      minNetImprovement: 1,
      at: PROMOTION_AT
    };
    const turn = (priorAttempts: readonly AppliedAgentSpecModification[]) =>
      applyGovernedChatRsiTurn({
        agent: { spec, tools: [] },
        memberBaseAgentSpec: spec,
        traceEvents: [failedTool("failure-1"), failedTool("failure-2")],
        store,
        recordId: created.id,
        at: PROMOTION_AT,
        gateInput: { ...gateInput, priorAttempts }
      });

    const first = await turn([]);
    expect(first.applied).toBe(false);
    expect(first.attempt?.passingRuns).toEqual({ required: 2, counted: 1 });
    expect(store.patches).toHaveLength(0);

    const second = await turn([first.attempt!]);
    expect(second.applied).toBe(true);
    expect(second.attempt?.passingRuns).toEqual({ required: 2, counted: 2 });
    const updated = await store.get(created.id);
    expect(restoreRsiAgentSpec(updated!, "omega-chat")).toEqual(second.memberBaseAgentSpec);

    // A receipt that claims fewer passing runs than the spec required does not restore.
    const envelope = promotionEnvelope(updated!);
    const receipt = requireObject(envelope["promotionReceipt"]);
    const forged = { ...envelope, promotionReceipt: { ...receipt, passingRuns: { required: 2, counted: 1 } } };
    expect(restoreRsiAgentSpec(withEnvelope(forged), "omega-chat")).toBeUndefined();
    const { passingRuns: _dropped, ...withoutRuns } = receipt;
    expect(restoreRsiAgentSpec(withEnvelope({ ...envelope, promotionReceipt: withoutRuns }), "omega-chat")).toBeUndefined();
  });
});

describe("RSI session live fallback promotion envelope", () => {
  const searchTool: ToolDefinition = {
    name: "search",
    description: "Search the web for pages matching a query.",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    annotations: { readOnly: true },
    execute: async () => ({ ok: true, content: "ok" })
  };
  const webSearchTool: ToolDefinition = {
    name: "web_search",
    description: "Search the public web index for a query and return ranked pages.",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    annotations: { readOnly: true },
    execute: async () => ({ ok: true, content: "ok" })
  };
  const orphanTool: ToolDefinition = {
    name: "orphan",
    description: "Read a vault entry using a unique token.",
    inputSchema: { type: "object", properties: { vaultToken: { type: "string" } }, required: ["vaultToken"] },
    annotations: { readOnly: true },
    execute: async () => ({ ok: true, content: "ok" })
  };
  const promotingGate = {
    baseline: { "held-out": { passed: false } },
    candidate: { "held-out": { passed: true } },
    maxRegressions: 0,
    minNetImprovement: 1,
    at: PROMOTION_AT
  };

  function failedToolNamed(id: string, name: string): TraceEvent {
    return {
      id,
      traceId: "trace-rsi",
      runId: "run-rsi",
      kind: "tool.finished",
      timestamp: PROMOTION_AT,
      data: { name, ok: false }
    };
  }

  function stableJson(value: JsonValue): string {
    if (Array.isArray(value)) {
      return `[${value.map(stableJson).join(",")}]`;
    }
    if (value !== null && typeof value === "object") {
      return `{${Object.keys(value)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${stableJson(value[key] ?? null)}`)
        .join(",")}}`;
    }
    return JSON.stringify(value);
  }

  function hashJson(value: JsonValue): string {
    return createHash("sha256").update(stableJson(value)).digest("hex");
  }

  function rehashEnvelope(envelope: JsonObject): JsonObject {
    const { fingerprint: _old, ...payload } = envelope;
    return {
      ...payload,
      fingerprint: hashJson(payload)
    };
  }

  function envelopeFromApplied(applied: AppliedAgentSpecModification): JsonObject {
    const specJson = cloneObject(JSON.parse(JSON.stringify(applied.spec)) as JsonValue);
    const proposalJson = cloneObject(JSON.parse(JSON.stringify(applied.proposal)) as JsonValue);
    const gateJson = cloneObject(JSON.parse(JSON.stringify(applied.gate)) as JsonValue);
    const rollbackJson = cloneObject(JSON.parse(JSON.stringify(applied.rollback)) as JsonValue);
    const payload: JsonObject = {
      protocol: CHAT_RSI_PROMOTION_ENVELOPE_PROTOCOL,
      version: 1,
      spec: specJson,
      specSha256: hashJson(specJson),
      promotionReceipt: {
        protocol: OMEGA_AGENT_SELF_MODIFICATION_PROTOCOL,
        decision: "promote",
        proposal: proposalJson,
        gate: gateJson,
        resultSpecSha256: applied.rollback.resultSpecFingerprint,
        fingerprint: applied.fingerprint
      },
      rollbackRef: rollbackJson
    };
    return {
      ...payload,
      fingerprint: hashJson(payload)
    };
  }

  it("persists and restores a live-fallback promotion envelope across JSON serialization", async () => {
    const initialSpec: AgentSpec = { ...baseSpec, tools: ["search"] };
    const store = new RecordingStore();
    const created = await store.create({
      agent: initialSpec,
      input: { input: "hello", sessionId: "session-1" },
      status: "running"
    });

    const result = await applyGovernedChatRsiTurn({
      agent: { spec: initialSpec, tools: [searchTool, webSearchTool] },
      memberBaseAgentSpec: initialSpec,
      traceEvents: [failedToolNamed("f1", "search"), failedToolNamed("f2", "search")],
      store,
      recordId: created.id,
      at: PROMOTION_AT,
      criteria: { toolFailureThreshold: 2, fallbackSelection: "live" },
      gateInput: promotingGate
    });

    expect(result.applied).toBe(true);
    expect(result.summary).toBe("[RSI] improved: added fallback web_search for search");
    expect(result.memberBaseAgentSpec.tools).toEqual(["search", "web_search"]);
    expect(store.patches).toHaveLength(1);

    const updated = await store.get(created.id);
    if (updated === undefined) {
      throw new Error("Expected the persisted live-fallback run record.");
    }
    const persisted = JSON.parse(JSON.stringify(updated)) as DurableRunRecord;
    const restored = restoreRsiAgentSpec(persisted, initialSpec.id);
    expect(restored).toEqual(result.memberBaseAgentSpec);
    expect(restored?.tools).toEqual(["search", "web_search"]);

    const envelope = promotionEnvelope(persisted);
    const receipt = requireObject(envelope["promotionReceipt"]);
    const proposal = requireObject(receipt["proposal"]);
    const changes = proposal["changes"];
    expect(Array.isArray(changes)).toBe(true);
    const firstChange = requireObject((changes as JsonValue[])[0]);
    const detail = requireObject(firstChange["detail"]);
    expect(detail["selection"]).toMatchObject({ mode: "live" });
  });

  it("forwards explicit availableTools through applyGovernedChatRsiTurn without leaking agent.tools", async () => {
    const initialSpec: AgentSpec = { ...baseSpec, tools: ["search"] };
    const store = new RecordingStore();
    const created = await store.create({
      agent: initialSpec,
      input: { input: "hello", sessionId: "session-1" },
      status: "running"
    });

    const result = await applyGovernedChatRsiTurn({
      agent: { spec: initialSpec, tools: [searchTool, webSearchTool] },
      memberBaseAgentSpec: initialSpec,
      traceEvents: [failedToolNamed("f1", "search"), failedToolNamed("f2", "search")],
      store,
      recordId: created.id,
      at: PROMOTION_AT,
      criteria: { toolFailureThreshold: 2, fallbackSelection: "live" },
      availableTools: [searchTool],
      gateInput: promotingGate
    });

    expect(result.applied).toBe(false);
    expect(result.memberBaseAgentSpec).toEqual(initialSpec);
    expect(store.patches).toHaveLength(0);
  });

  it("persists, restores, and tamper-checks envelopes with detail.selection and fallbackRefusals", async () => {
    const initialSpec: AgentSpec = { ...baseSpec, tools: ["search", "orphan"] };
    const store = new RecordingStore();
    const created = await store.create({
      agent: initialSpec,
      input: { input: "hello", sessionId: "session-1" },
      status: "running"
    });

    const result = await applyGovernedChatRsiTurn({
      agent: { spec: initialSpec, tools: [searchTool, webSearchTool, orphanTool] },
      memberBaseAgentSpec: initialSpec,
      traceEvents: [
        failedToolNamed("f1", "search"),
        failedToolNamed("f2", "search"),
        failedToolNamed("f3", "orphan"),
        failedToolNamed("f4", "orphan")
      ],
      store,
      recordId: created.id,
      at: PROMOTION_AT,
      criteria: { toolFailureThreshold: 2, fallbackSelection: "live" },
      gateInput: promotingGate
    });

    expect(result.applied).toBe(true);
    expect(result.memberBaseAgentSpec.tools).toEqual(["search", "orphan", "web_search"]);
    expect(store.patches).toHaveLength(1);

    const updated = await store.get(created.id);
    const persisted = JSON.parse(JSON.stringify(updated!)) as DurableRunRecord;
    expect(restoreRsiAgentSpec(persisted, initialSpec.id)).toEqual(result.memberBaseAgentSpec);

    const validEnvelope = promotionEnvelope(persisted);
    const validProposal = requireObject(requireObject(validEnvelope["promotionReceipt"])["proposal"]);
    expect(validProposal["fallbackRefusals"]).toEqual([
      expect.objectContaining({ primaryTool: "orphan", code: "no_fitting_tool" })
    ]);

    const tamperSelectionWithoutRehash = (mutate: (selection: JsonObject) => void): DurableRunRecord => {
      const env = cloneObject(validEnvelope);
      const proposal = requireObject(requireObject(env["promotionReceipt"])["proposal"]);
      const change = requireObject((proposal["changes"] as JsonValue[])[0]);
      const detail = requireObject(change["detail"]);
      const selection = requireObject(detail["selection"]);
      mutate(selection);
      return withEnvelope(env);
    };

    // Recompute the proposal fingerprint, summary, replayed gate/rollback/applied fingerprint,
    // and outer envelope hash after mutating selection so invalid-selection assertions fail
    // solely because of validFallbackSelection.
    const mutateSelection = (mutate: (selection: JsonObject) => void): DurableRunRecord => {
      const env = cloneObject(validEnvelope);
      const proposal = requireObject(requireObject(env["promotionReceipt"])["proposal"]);
      const changes = proposal["changes"] as JsonValue[];
      const change = requireObject(changes[0]);
      const detail = requireObject(change["detail"]);
      const selection = requireObject(detail["selection"]);
      mutate(selection);
      const protocol = proposal["protocol"];
      const agentId = proposal["agentId"];
      const baselineSpecFingerprint = proposal["baselineSpecFingerprint"];
      if (
        typeof protocol !== "string" ||
        typeof agentId !== "string" ||
        typeof baselineSpecFingerprint !== "string"
      ) {
        throw new Error("Expected string proposal identity fields.");
      }
      proposal["fingerprint"] = hashJson({
        protocol,
        agentId,
        baselineSpecFingerprint,
        changes
      });
      proposal["summary"] =
        `${changes.length} proposed change(s) for agent "${agentId}": ` +
        changes.map((item) => String(requireObject(item)["kind"])).join(", ");
      const replayed = applyAgentSpecModification(
        initialSpec,
        proposal as unknown as AgentSpecModificationProposal,
        promotingGate
      );
      return withEnvelope(envelopeFromApplied(replayed));
    };

    // Un-rehashed tamper of a valid selection value is rejected by the proposal/envelope hashes.
    expect(
      restoreRsiAgentSpec(tamperSelectionWithoutRehash((s) => { s["score"] = 0.9999; }), initialSpec.id)
    ).toBeUndefined();

    // Positive control: a validly rehashed selection change restores cleanly, proving the
    // rejections below come only from validFallbackSelection.
    expect(
      restoreRsiAgentSpec(mutateSelection((s) => { s["score"] = 0.9999; }), initialSpec.id)
    ).toEqual(result.memberBaseAgentSpec);

    expect(restoreRsiAgentSpec(mutateSelection((s) => { s["extra"] = true; }), initialSpec.id)).toBeUndefined();
    expect(restoreRsiAgentSpec(mutateSelection((s) => { s["mode"] = "configured"; }), initialSpec.id)).toBeUndefined();
    expect(restoreRsiAgentSpec(mutateSelection((s) => { s["score"] = 1.5; }), initialSpec.id)).toBeUndefined();
    expect(restoreRsiAgentSpec(mutateSelection((s) => { s["score"] = -0.1; }), initialSpec.id)).toBeUndefined();
    expect(restoreRsiAgentSpec(mutateSelection((s) => { s["candidates"] = 0; }), initialSpec.id)).toBeUndefined();
    expect(restoreRsiAgentSpec(mutateSelection((s) => { s["allowList"] = []; }), initialSpec.id)).toBeUndefined();
    expect(restoreRsiAgentSpec(mutateSelection((s) => { s["allowList"] = [""]; }), initialSpec.id)).toBeUndefined();
    expect(restoreRsiAgentSpec(mutateSelection((s) => { s["failure"] = ""; }), initialSpec.id)).toBeUndefined();
    expect(restoreRsiAgentSpec(mutateSelection((s) => { s["sharedInputFields"] = [123]; }), initialSpec.id)).toBeUndefined();
    expect(restoreRsiAgentSpec(mutateSelection((s) => { s["sharedTerms"] = [""]; }), initialSpec.id)).toBeUndefined();
    expect(restoreRsiAgentSpec(mutateSelection((s) => { s["sharedTerms"] = ["   "]; }), initialSpec.id)).toBeUndefined();

    const mutateRefusals = (mutate: (proposal: JsonObject) => void): DurableRunRecord => {
      const env = cloneObject(validEnvelope);
      const proposal = requireObject(requireObject(env["promotionReceipt"])["proposal"]);
      mutate(proposal);
      // Rehash the outer envelope so these assertions prove validator rejection, not only envelope hashing.
      return withEnvelope(rehashEnvelope(env));
    };

    expect(
      restoreRsiAgentSpec(
        mutateRefusals((p) => {
          const refusal = requireObject((p["fallbackRefusals"] as JsonValue[])[0]);
          refusal["extra"] = true;
        }),
        initialSpec.id
      )
    ).toBeUndefined();
    expect(
      restoreRsiAgentSpec(
        mutateRefusals((p) => {
          const refusal = requireObject((p["fallbackRefusals"] as JsonValue[])[0]);
          refusal["code"] = "forged_code";
        }),
        initialSpec.id
      )
    ).toBeUndefined();
    expect(
      restoreRsiAgentSpec(
        mutateRefusals((p) => {
          p["fallbackRefusals"] = [];
        }),
        initialSpec.id
      )
    ).toBeUndefined();
  });

  it("accepts core-emitted live-fallback envelopes with whitespace-only failure or whitespace/empty schema field names", async () => {
    const initialSpec: AgentSpec = { ...baseSpec, tools: ["search"] };
    const whitespaceFieldPrimary: ToolDefinition = {
      name: "search",
      description: "Search indexed records.",
      inputSchema: {
        type: "object",
        properties: { " ": { type: "string" }, "": { type: "string" } },
        required: [" ", ""]
      },
      annotations: { readOnly: true },
      execute: async () => ({ ok: true, content: "ok" })
    };
    const whitespaceFieldFallback: ToolDefinition = {
      name: "web_search",
      description: "Search public indexed records.",
      inputSchema: {
        type: "object",
        properties: { " ": { type: "string" }, "": { type: "string" } },
        required: [" ", ""]
      },
      annotations: { readOnly: true },
      execute: async () => ({ ok: true, content: "ok" })
    };

    const store = new RecordingStore();
    const created = await store.create({
      agent: initialSpec,
      input: { input: "hello", sessionId: "session-1" },
      status: "running"
    });
    const turnResult = await applyGovernedChatRsiTurn({
      agent: { spec: initialSpec, tools: [whitespaceFieldPrimary, whitespaceFieldFallback] },
      memberBaseAgentSpec: initialSpec,
      traceEvents: [failedToolNamed("f1", "search"), failedToolNamed("f2", "search")],
      store,
      recordId: created.id,
      at: PROMOTION_AT,
      criteria: { toolFailureThreshold: 2, fallbackSelection: "live" },
      gateInput: promotingGate
    });
    expect(turnResult.applied).toBe(true);
    expect(turnResult.memberBaseAgentSpec.tools).toEqual(["search", "web_search"]);
    const turnUpdated = await store.get(created.id);
    expect(turnUpdated).toBeDefined();
    const turnPersisted = JSON.parse(JSON.stringify(turnUpdated!)) as DurableRunRecord;
    expect(restoreRsiAgentSpec(turnPersisted, initialSpec.id)).toEqual(turnResult.memberBaseAgentSpec);
    const turnEnvelope = promotionEnvelope(turnPersisted);
    const turnChanges = requireObject(requireObject(turnEnvelope["promotionReceipt"])["proposal"])["changes"] as JsonValue[];
    const turnSelection = requireObject(requireObject(requireObject(turnChanges[0])["detail"])["selection"]);
    expect(turnSelection["sharedInputFields"]).toEqual(["", " "]);

    const whitespaceNamedTool: ToolDefinition = {
      name: " ",
      description: "Unrelated tool.",
      inputSchema: { type: "object", properties: { other: { type: "string" } }, required: ["other"] },
      annotations: { readOnly: true },
      execute: async () => ({ ok: true, content: "ok" })
    };
    const coreProposal = proposeAgentSpecModification(
      initialSpec,
      {
        toolFailures: { search: 2 },
        toolFailureEvidence: [{ tool: "search", error: "   ", argumentKeys: ["", " "] }]
      },
      {
        toolFailureThreshold: 2,
        fallbackSelection: "live",
        fallbackTools: { search: ["web_search", " "] }
      },
      {
        proposedAt: PROMOTION_AT,
        availableTools: [whitespaceFieldPrimary, whitespaceFieldFallback, whitespaceNamedTool]
      }
    );
    const coreApplied = applyAgentSpecModification(initialSpec, coreProposal, promotingGate);
    expect(coreApplied.decision).toBe("promote");
    const coreChange = coreApplied.proposal.changes[0];
    expect(coreChange?.detail.kind).toBe("add_fallback_tool");
    if (coreChange?.detail.kind !== "add_fallback_tool") {
      throw new Error("Expected an add_fallback_tool change.");
    }
    expect(coreChange.detail.selection).toMatchObject({
      mode: "live",
      failure: "   ",
      sharedInputFields: ["", " "],
      allowList: ["web_search", " "]
    });
    const coreEnvelope = envelopeFromApplied(coreApplied);
    expect(restoreRsiAgentSpec(withEnvelope(coreEnvelope), initialSpec.id)).toEqual(coreApplied.spec);
  });

  it("keeps configured add_fallback_tool envelopes byte-identical whether availableTools is supplied or omitted", async () => {
    const initialSpec: AgentSpec = { ...baseSpec, tools: ["search"] };
    const criteria = { toolFailureThreshold: 2, fallbackTools: { search: "web_search" } };

    async function runConfigured(withTools: boolean): Promise<JsonObject> {
      const store = new RecordingStore();
      const created = await store.create({
        agent: initialSpec,
        input: { input: "hello", sessionId: "session-1" },
        status: "running"
      });
      const result = await applyGovernedChatRsiTurn({
        agent: { spec: initialSpec, tools: [searchTool, webSearchTool] },
        memberBaseAgentSpec: initialSpec,
        traceEvents: [failedToolNamed("f1", "search"), failedToolNamed("f2", "search")],
        store,
        recordId: created.id,
        at: PROMOTION_AT,
        criteria,
        ...(withTools ? { availableTools: [searchTool, webSearchTool] } : {}),
        gateInput: promotingGate
      });
      expect(result.applied).toBe(true);
      expect(result.memberBaseAgentSpec.tools).toEqual(["search", "web_search"]);
      const updated = await store.get(created.id);
      expect(restoreRsiAgentSpec(updated!, initialSpec.id)).toEqual(result.memberBaseAgentSpec);
      return promotionEnvelope(updated!);
    }

    const withoutTools = await runConfigured(false);
    const withTools = await runConfigured(true);
    expect(withTools).toEqual(withoutTools);

    const proposal = requireObject(requireObject(withoutTools["promotionReceipt"])["proposal"]);
    expect(Object.prototype.hasOwnProperty.call(proposal, "fallbackRefusals")).toBe(false);
    const change = requireObject((proposal["changes"] as JsonValue[])[0]);
    const detail = requireObject(change["detail"]);
    expect(Object.prototype.hasOwnProperty.call(detail, "selection")).toBe(false);
  });
});
