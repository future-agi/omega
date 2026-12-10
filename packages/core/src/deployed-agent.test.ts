import { describe, it, expect } from "vitest";
import { deployAgent, AgentExperienceStore } from "./deployed-agent.js";

describe("deployed-agent — Phase 1: deployment record + tenant-isolated experience capture", () => {
  it("deploys an agent with a producer-independent success signal, starting at v0", () => {
    const a = deployAgent({
      agentId: "support-bot",
      tenantScope: "tenant-A",
      spec: "Answer support questions from the docs.",
      tools: ["search_docs"],
      successSignal: { kind: "test-command", command: "pytest -q" },
      createdAt: "2026-06-21T00:00:00Z"
    });
    expect(a.activeVersion).toBe("v0");
    expect(a.tenantScope).toBe("tenant-A");
    expect(a.successSignal.kind).toBe("test-command");
  });

  it("rejects missing tenantScope / spec / signal (the isolation key + grade are mandatory)", () => {
    const base = { agentId: "x", spec: "s", createdAt: "t", successSignal: { kind: "tool-success" } as const };
    // @ts-expect-error missing tenantScope
    expect(() => deployAgent({ ...base })).toThrow();
    expect(() => deployAgent({ ...base, tenantScope: "" })).toThrow();
    expect(() => deployAgent({ ...base, tenantScope: "t", spec: "" })).toThrow();
    // test-command needs a command
    expect(() => deployAgent({ ...base, tenantScope: "t", successSignal: { kind: "test-command", command: "" } })).toThrow();
  });

  it("captures N graded experiences and reads them back (per tenant)", () => {
    const store = new AgentExperienceStore();
    for (let i = 0; i < 5; i++) {
      store.append({
        agentId: "support-bot",
        tenantScope: "tenant-A",
        version: "v0",
        input: `q${i}`,
        outcome: i % 2 === 0 ? "success" : "failure",
        executedScore: i % 2 === 0 ? 1 : 0,
        at: "2026-06-21T00:00:00Z"
      });
    }
    const got = store.read("tenant-A", { agentId: "support-bot" });
    expect(got).toHaveLength(5);
    expect(got.map((e) => e.input)).toEqual(["q0", "q1", "q2", "q3", "q4"]);
  });

  it("TENANT ISOLATION (fail-closed): tenant B cannot read tenant A's experiences, even with the same agentId", () => {
    const store = new AgentExperienceStore();
    store.append({ agentId: "shared-name", tenantScope: "tenant-A", version: "v0", input: "secret-A", outcome: "success", executedScore: 1, at: "t" });
    store.append({ agentId: "shared-name", tenantScope: "tenant-B", version: "v0", input: "data-B", outcome: "success", executedScore: 1, at: "t" });

    const a = store.read("tenant-A", { agentId: "shared-name" });
    const b = store.read("tenant-B", { agentId: "shared-name" });
    expect(a.map((e) => e.input)).toEqual(["secret-A"]); // A sees only A
    expect(b.map((e) => e.input)).toEqual(["data-B"]); // B sees only B
    // an empty/unknown scope sees NOTHING (fail-closed)
    expect(store.read("", { agentId: "shared-name" })).toHaveLength(0);
    expect(store.read("tenant-C", { agentId: "shared-name" })).toHaveLength(0);
  });

  it("successRate is the execution-grounded signal the promotion gate will compare (only graded runs count)", () => {
    const store = new AgentExperienceStore();
    store.append({ agentId: "bot", tenantScope: "t", version: "v0", input: "a", outcome: "success", executedScore: 1, at: "t" });
    store.append({ agentId: "bot", tenantScope: "t", version: "v0", input: "b", outcome: "failure", executedScore: 0, at: "t" });
    store.append({ agentId: "bot", tenantScope: "t", version: "v0", input: "c", outcome: "unknown", at: "t" }); // no executedScore → not counted
    const r = store.successRate("t", "bot");
    expect(r.graded).toBe(2); // the ungraded run is excluded
    expect(r.passed).toBe(1);
    expect(r.rate).toBe(0.5);
  });

  it("DURABLE: serialize/load round-trips the experience substrate (survives a restart), isolation intact", () => {
    const store = new AgentExperienceStore();
    store.append({ agentId: "bot", tenantScope: "tenant-A", version: "v0", input: "a", outcome: "success", executedScore: 1, at: "t" });
    store.append({ agentId: "bot", tenantScope: "tenant-B", version: "v0", input: "secret-B", outcome: "success", executedScore: 1, at: "t" });

    const restored = AgentExperienceStore.load(store.serialize());
    expect(restored.size).toBe(2);
    // the learning signal survives the round-trip
    expect(restored.successRate("tenant-A", "bot")).toEqual({ graded: 1, passed: 1, rate: 1 });
    // tenant isolation is preserved after restore
    expect(restored.read("tenant-A", { agentId: "bot" }).map((e) => e.input)).toEqual(["a"]);
    expect(restored.read("tenant-C")).toHaveLength(0);
    // corrupt payload fails closed
    expect(() => AgentExperienceStore.load("{\"v\":2}")).toThrow();
  });
});
