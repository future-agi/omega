import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentContract, assertAgentContractReady, assertAgentContractPolicy, evaluateAgentContractPolicy, OMEGA_AGENT_CONTRACT_POLICIES } from "./agent-contract.js";
import { EchoModelProvider, ProviderRegistry } from "./models.js";
import { defineTool, ToolRegistry } from "./tools.js";
import type { AgentSpec, JsonObject } from "./types.js";

const agent: AgentSpec = { id: "floor", name: "", instructions: "", model: "echo", tools: ["fixture"], sandbox: { mode: "none" } };
const providers = new ProviderRegistry().register(new EchoModelProvider());
function tools(metadata: JsonObject) {
  return new ToolRegistry().register(defineTool({ name: "fixture", description: "", inputSchema: { type: "object" }, annotations: { metadata }, execute: () => ({}) }));
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => [k, canonical(v)]));
  }
  return value;
}
function serialized(contract: ReturnType<typeof createAgentContract>) {
  const { id: _id, fingerprint: _fingerprint, generatedAt: _generatedAt, ...payload } = contract;
  return JSON.stringify(canonical(payload));
}
// Compatibility oracle: the original eight independent seeded UTF-16 scans.
function oldHash(value: string): string {
  return [0x811c9dc5, 0x9e3779b1, 0x85ebca77, 0xc2b2ae3d, 0x27d4eb2f, 0x165667b1, 0xd3a2646c, 0xfd7046c5]
    .map((seed) => {
      let hash = seed >>> 0;
      for (let index = 0; index < value.length; index += 1) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193) >>> 0;
      }
      return (hash >>> 0).toString(16).padStart(8, "0");
    }).join("");
}
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("contract fixed-cost floor", () => {
  it("reads each canonical UTF-16 code unit once across all eight hash seeds", () => {
    const original = String.prototype.charCodeAt;
    const reads = new Map<string, number>();
    const spy = vi.spyOn(String.prototype, "charCodeAt").mockImplementation(function (this: string, index: number) {
      const value = String(this);
      reads.set(value, (reads.get(value) ?? 0) + 1);
      return original.call(this, index);
    });
    const contract = createAgentContract(agent, { providers, tools: tools({}) });
    spy.mockRestore();
    const value = serialized(contract);
    expect(reads.get(value)).toBe(value.length);
    expect(contract.fingerprint).toBe(oldHash(value));
  });

  it.each([
    ["empty", "", {}],
    ["nested", "nested", { type: "object", properties: { payload: { type: "array", items: { type: "string" } } } }],
    ["non-ASCII", "é漢字", { description: "Καλημέρα" }],
    ["surrogates", "😀𐏿", { description: "𝄞\ud800" }]
  ] as const)("preserves legacy fingerprint and ID for %s fixtures", (_label, name, metadata) => {
    const contract = createAgentContract({ ...agent, name }, { providers, tools: tools(metadata) });
    expect(contract.tools[0]?.metadata).toEqual(metadata);
    const expected = oldHash(serialized(contract));
    expect(contract.fingerprint).toBe(expected);
    expect(contract.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(contract.id).toBe(`contract_${expected.slice(0, 12)}`);
  });

  it("keeps key ordering canonical", () => {
    const first = createAgentContract(agent, { providers, tools: tools({ type: "object", properties: { z: { type: "number" }, a: { type: "string" } } }) });
    const second = createAgentContract(agent, { providers, tools: tools({ properties: { a: { type: "string" }, z: { type: "number" } }, type: "object" }) });
    expect(first.fingerprint).toBe(second.fingerprint);
    expect(second.fingerprint).toBe(oldHash(serialized(second)));
  });

  it("rebuilds timestamps, dependency readiness and policy evidence without caching", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const registry = new ProviderRegistry();
    const options = { providers: registry, tools: tools({}) };
    const blocked = createAgentContract(agent, options);
    expect(() => assertAgentContractReady(blocked)).toThrow("Agent contract blocked");
    registry.register(new EchoModelProvider());
    vi.setSystemTime(new Date("2026-01-02T00:00:00Z"));
    const ready = createAgentContract(agent, options);
    expect(() => assertAgentContractReady(ready)).not.toThrow();
    expect(ready.fingerprint).not.toBe(blocked.fingerprint);
    expect(ready.generatedAt).toBe("2026-01-02T00:00:00.000Z");
    expect(blocked.generatedAt).toBe("2026-01-01T00:00:00.000Z");
    vi.setSystemTime(new Date("2026-01-03T00:00:00Z"));
    const fresh = createAgentContract(agent, options);
    expect(fresh).not.toBe(ready);
    expect(fresh.generatedAt).not.toBe(ready.generatedAt);
    expect(fresh.fingerprint).toBe(ready.fingerprint);
    const policy = evaluateAgentContractPolicy(fresh, OMEGA_AGENT_CONTRACT_POLICIES.enterprise);
    expect(() => assertAgentContractPolicy(policy)).toThrow();
    expect(fresh.fingerprint).toBe(oldHash(serialized(fresh)));
  });
});
