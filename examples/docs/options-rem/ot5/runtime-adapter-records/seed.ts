// Test helper for filters.ts: a registry holding what a few days of `omega runtime-adapter` use would
// leave in its store. Two adapters: incident-summarizer (an agent runtime behind a webhook) and
// release-flow (a workflow runtime). Dates are fixed so the order of every list is known.
import {
  InMemoryOmegaRuntimeAdapterRegistry,
  createOmegaRuntimeAdapterInvocation,
  createOmegaRuntimeAdapterManifest,
  createOmegaRuntimeAdapterReadiness,
  type CreateOmegaRuntimeAdapterManifestInput
} from "@omega/core";

const summarizer: CreateOmegaRuntimeAdapterManifestInput = {
  id: "incident-summarizer",
  kind: "agent_runtime",
  runtimeProtocols: ["webhook"],
  capabilities: ["agent_run", "tool_call", "trace_export"]
};
const releaseFlow: CreateOmegaRuntimeAdapterManifestInput = {
  id: "release-flow",
  kind: "workflow_runtime",
  runtimeProtocols: ["omega"],
  capabilities: ["workflow_run", "workflow_resume", "trace_export"]
};

export async function seededRegistry() {
  const registry = new InMemoryOmegaRuntimeAdapterRegistry();
  const day = (n: number, hour = 9) => `2026-09-${String(n).padStart(2, "0")}T${String(hour).padStart(2, "0")}:00:00.000Z`;

  await registry.saveManifest({ manifest: summarizer, source: "cli", tags: ["sre"], createdAt: day(20) });
  await registry.saveManifest({ manifest: releaseFlow, source: "admit", createdAt: day(21) });
  await registry.saveManifest({ manifest: { ...summarizer, version: "2.0.0" }, source: "cli", createdAt: day(22) });

  const check = (input: CreateOmegaRuntimeAdapterManifestInput, at: string, resolved: boolean) =>
    createOmegaRuntimeAdapterReadiness(createOmegaRuntimeAdapterManifest(input), {
      ...(input.runtimeProtocols !== undefined ? { requiredProtocols: input.runtimeProtocols } : {}),
      checkedAt: at,
      ...(resolved ? {} : { requiredEvidenceRefs: ["eval:smoke"] })
    });
  await registry.saveReadiness({ readiness: check(summarizer, day(20), true), source: "ci", createdAt: day(20) });
  await registry.saveReadiness({ readiness: check(releaseFlow, day(21), false), source: "cli", createdAt: day(21) });
  await registry.saveReadiness({ readiness: check(summarizer, day(22), false), source: "cli", createdAt: day(22) });

  await registry.saveLifecycle({
    lifecycle: { adapterId: "incident-summarizer", status: "promoted", reviewedAt: day(20, 10) },
    source: "change-board",
    tags: ["q3-review"]
  });
  await registry.saveLifecycle({
    lifecycle: { adapterId: "release-flow", status: "accepted", reviewedAt: day(21, 10) },
    source: "change-board",
    tags: ["q3-review"]
  });
  await registry.saveLifecycle({
    lifecycle: { adapterId: "incident-summarizer", status: "retired", reviewedAt: day(25, 10) },
    source: "cli"
  });

  const call = (id: string, operation: "agent_run" | "tool_call", status: "succeeded" | "failed",
    lineage: { parent?: string; root?: string; children?: string[] }, at: string) =>
    createOmegaRuntimeAdapterInvocation({
      id,
      adapterId: "incident-summarizer",
      operation,
      objective: `Step ${id} of summarizing INC-7`,
      status,
      ...(lineage.parent !== undefined ? { parentInvocationId: lineage.parent } : {}),
      ...(lineage.root !== undefined ? { rootInvocationId: lineage.root } : {}),
      ...(lineage.children !== undefined ? { childInvocationRefs: lineage.children } : {}),
      startedAt: at
    });
  const calls = [
    call("run-1", "agent_run", "succeeded", { children: ["run-1.a", "run-1.b"] }, day(22, 11)),
    call("run-1.a", "tool_call", "failed", { parent: "run-1", root: "run-1" }, day(22, 12)),
    call("run-1.b", "tool_call", "succeeded", { parent: "run-1", root: "run-1" }, day(22, 13))
  ];
  for (const [index, invocation] of calls.entries()) {
    await registry.saveInvocation({ invocation, source: "cli", createdAt: day(22, 11 + index) });
  }
  return registry;
}
