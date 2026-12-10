import { describe, it, expect } from "vitest";
import { planExecution, renderCapabilityRefusal, type ExecutionPlan } from "./plan-execution.js";
import { modelCapabilitySetFrom, type ModelCapabilityKey } from "./capabilities.js";
import { createBuiltinModelRegistry } from "./registry.js";
import type { ModelRequest } from "../types.js";

const REF = { providerId: "openai", endpointId: "codex", modelId: "gpt-5.6-terra" };

function request(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent: { id: "a1", name: "a", instructions: "", model: "gpt-5.6-terra" },
    messages: [],
    tools: [],
    modalities: ["text"],
    ...overrides
  } as ModelRequest;
}

function codexCapabilities() {
  const resolution = createBuiltinModelRegistry().resolveRoute({ ref: REF });
  if (!resolution.ok) throw new Error(resolution.message);
  return resolution.route;
}

describe("I5 — `unknown` never causes an optional parameter to be sent", () => {
  const OPTIONAL: readonly {
    readonly capability: ModelCapabilityKey;
    readonly field: keyof ModelRequest;
    readonly value: unknown;
  }[] = [
    { capability: "temperature", field: "temperature", value: 0.7 },
    { capability: "reasoningEffort", field: "reasoningEffort", value: "high" }
  ];

  for (const entry of OPTIONAL) {
    for (const value of ["unknown", "no"] as const) {
      it(`omits ${String(entry.field)} when ${entry.capability} resolves ${value}`, () => {
        const plan = planExecution({
          ref: REF,
          request: request({ [entry.field]: entry.value } as Partial<ModelRequest>),
          capabilities: modelCapabilitySetFrom(
            { [entry.capability]: value, nonStreaming: "yes", streaming: "yes" },
            "catalog"
          ),
          limits: {}
        });
        expect(plan.kind).toBe("degraded");
        if (plan.kind !== "degraded") return;
        expect(plan.request[entry.field]).toBeUndefined();
        expect(plan.adjustments[0]?.capability).toBe(entry.capability);
        expect(plan.adjustments[0]?.explicit).toBe(true);
      });
    }
  }

  it("sends the parameter when the capability is proven `yes`", () => {
    const plan = planExecution({
      ref: REF,
      request: request({ temperature: 0.7 }),
      capabilities: modelCapabilitySetFrom(
        { temperature: "yes", nonStreaming: "yes", streaming: "yes" },
        "catalog"
      ),
      limits: {}
    });
    expect(plan.kind).toBe("proceed");
    if (plan.kind !== "proceed") return;
    expect(plan.request.temperature).toBe(0.7);
  });

  it("is a no-op when the caller never set the parameter", () => {
    const plan = planExecution({
      ref: REF,
      request: request(),
      capabilities: modelCapabilitySetFrom({ nonStreaming: "yes", streaming: "yes" }, "catalog"),
      limits: {}
    });
    expect(plan.kind).toBe("proceed");
  });
});

describe("the 2026-07-24 outage, replayed through the registry", () => {
  it("drops the temperature the deliverable engines set instead of taking a 400", () => {
    const route = codexCapabilities();
    const plan = planExecution({
      ref: REF,
      request: request({ temperature: 0.2 }),
      capabilities: route.capabilities,
      limits: route.limits
    });
    expect(plan.kind).toBe("degraded");
    if (plan.kind !== "degraded") return;
    expect(plan.request.temperature).toBeUndefined();
    expect(plan.adjustments.map((a) => a.capability)).toContain("temperature");
    expect(plan.adjustments[0]?.detail).toContain("temperature=false");
  });

  it("swaps a generate() call onto the stream transport, silently — it is semantics-preserving", () => {
    const route = codexCapabilities();
    const plan = planExecution({
      ref: REF,
      request: request(),
      capabilities: route.capabilities,
      limits: route.limits,
      mode: "generate"
    });
    expect(plan.kind).toBe("degraded");
    if (plan.kind !== "degraded") return;
    expect(plan.mode).toBe("stream");
    expect(plan.adjustments.some((a) => a.kind === "stream_drain" && !a.explicit)).toBe(true);
  });

  it("drops tool_choice:none rather than failing the finalization turn", () => {
    const route = codexCapabilities();
    const plan = planExecution({
      ref: REF,
      request: request({ toolChoice: "none" }),
      capabilities: route.capabilities,
      limits: route.limits,
      mode: "stream"
    });
    expect(plan.kind).toBe("degraded");
    if (plan.kind !== "degraded") return;
    expect(plan.request.toolChoice).toBeUndefined();
  });

  it("still refuses a maxOutputTokens the route cannot enforce, exactly as today", () => {
    const route = codexCapabilities();
    const plan = planExecution({
      ref: REF,
      request: request({ maxOutputTokens: 4096 }),
      capabilities: route.capabilities,
      limits: route.limits
    });
    expect(plan.kind).toBe("refuse");
    if (plan.kind !== "refuse") return;
    expect(plan.refusal.code).toBe("output_cap_unenforceable");
  });
});

describe("I6 — `unknown` never satisfies a declared task need", () => {
  const table: readonly {
    readonly need: ModelCapabilityKey;
    readonly resolved: "no" | "unknown";
    readonly code: string;
  }[] = [
    { need: "visionInput", resolved: "unknown", code: "capability_unproven" },
    { need: "visionInput", resolved: "no", code: "capability_unsupported" },
    { need: "toolCalling", resolved: "unknown", code: "capability_unproven" },
    { need: "toolCalling", resolved: "no", code: "capability_unsupported" },
    { need: "audioInput", resolved: "unknown", code: "capability_unproven" },
    { need: "structuredOutput", resolved: "unknown", code: "capability_unproven" }
  ];

  for (const row of table) {
    it(`refuses ${row.need} when it resolves ${row.resolved}`, () => {
      const plan = planExecution({
        ref: REF,
        request: request(),
        capabilities: modelCapabilitySetFrom(
          { [row.need]: row.resolved, nonStreaming: "yes", streaming: "yes" },
          "catalog"
        ),
        limits: {},
        needs: { [row.need]: true }
      });
      expect(plan.kind).toBe("refuse");
      if (plan.kind !== "refuse") return;
      expect(plan.refusal.code).toBe(row.code);
      expect(plan.refusal.capability).toBe(row.need);
    });
  }

  it("proceeds when the need is proven", () => {
    const plan = planExecution({
      ref: REF,
      request: request(),
      capabilities: modelCapabilitySetFrom(
        { visionInput: "yes", nonStreaming: "yes", streaming: "yes" },
        "catalog"
      ),
      limits: {},
      needs: { visionInput: true }
    });
    expect(plan.kind).toBe("proceed");
  });

  it("reroutes instead of refusing when a fallback is declared and degradation is allowed", () => {
    const plan = planExecution({
      ref: REF,
      request: request(),
      capabilities: modelCapabilitySetFrom({ visionInput: "no" }, "catalog"),
      limits: {},
      needs: { visionInput: true },
      hasFallback: true
    });
    expect(plan.kind).toBe("reroute");
  });

  it("never reroutes on a managed/metered route, where degrade defaults to `never`", () => {
    const plan = planExecution({
      ref: REF,
      request: request(),
      capabilities: modelCapabilitySetFrom(
        { visionInput: "no", honorsMaxOutputTokens: "yes" },
        "catalog"
      ),
      limits: {
        contextTokens: { value: 1000, source: "catalog" },
        inputTokens: { value: 900, source: "catalog" },
        outputTokens: { value: 100, source: "catalog" }
      },
      needs: { visionInput: true },
      hasFallback: true,
      metered: true
    });
    expect(plan.kind).toBe("refuse");
  });
});

describe("semantic degradations require opt-in", () => {
  const noTools = modelCapabilitySetFrom(
    { toolCalling: "no", nonStreaming: "yes", streaming: "yes" },
    "catalog"
  );
  const withTools = request({
    tools: [{ name: "t", description: "d", parameters: { type: "object", properties: {} } }]
  } as Partial<ModelRequest>);

  it("refuses to silently drop tools under the default policy", () => {
    const plan = planExecution({ ref: REF, request: withTools, capabilities: noTools, limits: {} });
    expect(plan.kind).toBe("refuse");
  });

  it("drops them when the caller opted in, and says so", () => {
    const plan: ExecutionPlan = planExecution({
      ref: REF,
      request: withTools,
      capabilities: noTools,
      limits: {},
      degrade: "allow"
    });
    expect(plan.kind).toBe("degraded");
    if (plan.kind !== "degraded") return;
    expect(plan.request.tools).toEqual([]);
    expect(plan.adjustments.some((a) => a.kind === "tools_removed")).toBe(true);
  });
});

describe("metered routes refuse guessed limits", () => {
  it("refuses when any limit had to fall back to the floor", () => {
    const plan = planExecution({
      ref: REF,
      request: request(),
      capabilities: modelCapabilitySetFrom({ nonStreaming: "yes", streaming: "yes" }, "catalog"),
      limits: { contextTokens: { value: 100, source: "catalog" } },
      metered: true
    });
    expect(plan.kind).toBe("refuse");
    if (plan.kind !== "refuse") return;
    expect(plan.refusal.code).toBe("limit_unknown");
  });
});

describe("refusals are legible", () => {
  it("names the need, the route, the resolved value AND its source", () => {
    const plan = planExecution({
      ref: REF,
      request: request(),
      capabilities: modelCapabilitySetFrom(
        {
          visionInput: {
            value: "no",
            source: "catalog",
            note: "models.dev catalog, 2026-07-26 — modalities.input"
          }
        },
        "catalog"
      ),
      limits: {},
      needs: { visionInput: true }
    });
    expect(plan.kind).toBe("refuse");
    if (plan.kind !== "refuse") return;
    const rendered = renderCapabilityRefusal(plan.refusal);
    expect(rendered).toContain("openai/codex/gpt-5.6-terra");
    expect(rendered).toContain("models.dev catalog, 2026-07-26");
    expect(rendered).toContain("fix:");
  });
});
