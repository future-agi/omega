import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { createOmegaAgentMemoryGate, resolveMemoryOptions } from "./memory-options.js";

// AG-036 (plan r3 /shared_contracts/memory_trust_policy): memory.trustPolicy is a host-selected run policy. Omitted
// and explicit "legacy" resolve to legacy with every other resolved field as before; "fallible-evidence-v1" survives
// the resolver's field whitelist; null and unknown values are refused while options are validated, before any
// provider or workspace work. Automatic-memory selection never implies the opt-in policy.
const gate = createOmegaAgentMemoryGate();
const resolve = (extra: Record<string, unknown>) => resolveMemoryOptions({ scope: "project", gate, ...extra } as never);
const INVALID = /memory\.trustPolicy must be "legacy" or "fallible-evidence-v1"/;

describe("memory.trustPolicy resolution (AG-036)", () => {
  it("resolves an omitted policy to legacy and keeps every other resolved field", () => {
    const resolved = resolve({})!;
    expect(resolved.trustPolicy).toBe("legacy");
    expect(resolved).toMatchObject({ scope: "project", gate, redactPii: true, maxRecords: 500, maxRecordChars: 2_000, maxRecallResults: 5, maxBytes: 4_000_000 });
    expect(Object.hasOwn(resolved, "auto")).toBe(false);
    expect(Object.hasOwn(resolved, "retrieval")).toBe(false);
  });

  it("resolves an explicit legacy policy to legacy", () => {
    expect(resolve({ trustPolicy: "legacy" })!.trustPolicy).toBe("legacy");
  });

  it("keeps fallible-evidence-v1 through the resolver, with or without automatic memory", () => {
    expect(resolve({ trustPolicy: "fallible-evidence-v1" })!.trustPolicy).toBe("fallible-evidence-v1");
    const automatic = resolveMemoryOptions({ scope: "default", auto: true, trustPolicy: "fallible-evidence-v1" } as never)!;
    expect(automatic).toMatchObject({ scope: "default", auto: true, trustPolicy: "fallible-evidence-v1" });
  });

  it("never selects fallible-evidence-v1 for automatic memory on its own", () => {
    // The facade's local-session default is exactly { scope: "default", auto: true }.
    expect(resolveMemoryOptions({ scope: "default", auto: true })!.trustPolicy).toBe("legacy");
  });

  it("refuses null and every value outside the two policies", () => {
    for (const value of [null, "", "fallible-evidence", "exposure-v1", "LEGACY", "Fallible-Evidence-V1", true, 1, {}, ["legacy"]]) {
      expect(() => resolve({ trustPolicy: value })).toThrow(INVALID);
    }
  });

  it("leaves memory false and undefined unresolved", () => {
    expect(resolveMemoryOptions(false)).toBeUndefined();
    expect(resolveMemoryOptions(undefined)).toBeUndefined();
  });

  it("refuses an invalid policy at createOmegaAgent before the provider is called or the workspace is touched", async () => {
    let calls = 0;
    const provider = functionModel({ respond: () => { calls += 1; return "ok"; } });
    const missing = path.join(tmpdir(), `omega-agents-trust-policy-${process.pid}-${Date.now()}`);
    await expect(createOmegaAgent({ provider, workspaceRoot: missing, memory: { scope: "project", gate, trustPolicy: null } as never })).rejects.toThrow(INVALID);
    expect(calls).toBe(0);
    expect(existsSync(missing)).toBe(false);
  });
});
