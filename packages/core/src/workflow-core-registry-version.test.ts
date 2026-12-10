import { expect, it, vi } from "vitest";
import type { GuardrailCheck, GuardrailCheckRegistry } from "./guardrails.js";
import type { AgentSpec } from "./types.js";
import type { AgentWorkflow } from "./workflow.js";

it("shares same-version state while an incompatible version keeps separate registries", async () => {
  const globals = globalThis as Record<symbol, unknown>;
  const names = ["agentSpecGuardrailChecks", "preparedGuardrailChecks", "runLimitErrors"] as const;
  const versionKey = (name: typeof names[number], version: number) => Symbol.for(`omega.${name}.v${version}`);
  const previous = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, versionKey(name, 2)));

  // Simulate an incompatible second version loaded first. These wrapped Maps deliberately do not
  // implement the v1 WeakMap/WeakSet layout. This is a registry fixture, not a released v2 package.
  const future = {
    carried: { version: 2, entries: new Map<object, unknown>() },
    prepared: { version: 2, entries: new Map<object, unknown>() },
    errors: { version: 2, entries: new Map<object, unknown>() }
  };
  const values = [future.carried, future.prepared, future.errors];
  try {
    names.forEach((name, index) => Object.defineProperty(globalThis, versionKey(name, 2), {
      value: values[index], configurable: true, writable: true
    }));
    vi.resetModules();
    const first = await import("./workflow-guardrails.js");
    const firstErrors = await import("./runtime-middleware.js");
    const classifyFirst = (await import("./workflow-run-limit-error.js")).isWorkflowRunLimitError;
    const { GuardrailCheckRegistry } = await import("./guardrails.js");
    vi.resetModules();
    const second = await import("./workflow-guardrails.js");
    const secondErrors = await import("./runtime-middleware.js");
    const classifySecond = (await import("./workflow-run-limit-error.js")).isWorkflowRunLimitError;
    expect(first.attachCarriedGuardrailChecks).not.toBe(second.attachCarriedGuardrailChecks);
    expect(firstErrors.OmegaRunLimitExceededError).not.toBe(secondErrors.OmegaRunLimitExceededError);
    expect(classifyFirst).not.toBe(classifySecond);

    const spec: AgentSpec = { id: "versioned", name: "Versioned", instructions: "Help", model: "fixture", tools: [] };
    const graph: AgentWorkflow = { id: "versioned", name: "Versioned", nodes: [], edges: [] };
    const original: readonly GuardrailCheck[] = [{ id: "policy", check: () => ({ action: "pass" }) }];
    const selected: readonly GuardrailCheck[] = [{ id: "policy", check: () => ({ action: "block", reason: "selected" }) }];
    const registry = new GuardrailCheckRegistry();
    // Use identical object keys in both versions to demonstrate namespace, not merely key, isolation.
    future.carried.entries.set(spec, "v2-carried-layout");
    future.prepared.entries.set(registry, "v2-prepared-layout");
    first.AGENT_SPEC_GUARDRAIL_CHECKS.set(spec, original);
    expect(second.AGENT_SPEC_GUARDRAIL_CHECKS).toBe(first.AGENT_SPEC_GUARDRAIL_CHECKS);
    expect(second.AGENT_SPEC_GUARDRAIL_CHECKS.get(spec)).toBe(original);
    expect(globals[versionKey("agentSpecGuardrailChecks", 1)]).toBe(first.AGENT_SPEC_GUARDRAIL_CHECKS);

    expect(() => {
      first.attachCarriedGuardrailChecks(registry, [{ spec, guardrailChecks: selected }], graph);
      second.attachCarriedGuardrailChecks(registry, [{ spec }], graph);
    }).not.toThrow();
    expect(registry.resolve(spec.id, "policy")).toBe(selected[0]);
    const prepared = globals[versionKey("preparedGuardrailChecks", 1)] as
      WeakMap<GuardrailCheckRegistry, WeakMap<AgentSpec, readonly GuardrailCheck[]>>;
    expect(prepared.get(registry)?.get(spec)).toBe(selected);
    expect(future.carried.entries.get(spec)).toBe("v2-carried-layout");
    expect(future.prepared.entries.get(registry)).toBe("v2-prepared-layout");

    const options = { code: "OMEGA_MODEL_CALL_LIMIT" as const, limit: 1, attempted: 2, turn: 0 };
    const futureError = Object.assign(new Error("v2 limit"), options, { name: "OmegaRunLimitExceededError" });
    future.errors.entries.set(futureError, "v2-error-layout");
    // A different-version brand must not be interpreted as compatible constructor identity.
    expect(classifyFirst(futureError)).toBe(false);
    expect(classifySecond(futureError)).toBe(false);
    const firstError = new firstErrors.OmegaRunLimitExceededError(options);
    const secondError = new secondErrors.OmegaRunLimitExceededError(options);
    expect(classifySecond(firstError)).toBe(true);
    expect(classifyFirst(secondError)).toBe(true);
    const errors = globals[versionKey("runLimitErrors", 1)] as WeakSet<object>;
    expect(errors).toBeInstanceOf(WeakSet);
    expect(errors.has(firstError)).toBe(true);
    expect(errors.has(secondError)).toBe(true);
    expect(errors.has(futureError)).toBe(false);
    expect(future.errors.entries.has(firstError)).toBe(false);
    expect(future.errors.entries.get(futureError)).toBe("v2-error-layout");

    names.forEach((name, index) => {
      expect(globals[versionKey(name, 2)]).toBe(values[index]);
      expect(globals[versionKey(name, 1)]).not.toBe(values[index]);
    });
  } finally {
    names.forEach((name, index) => {
      const descriptor = previous[index];
      if (descriptor) Object.defineProperty(globalThis, versionKey(name, 2), descriptor);
      else Reflect.deleteProperty(globalThis, versionKey(name, 2));
    });
    vi.resetModules();
  }
}, 60_000);
