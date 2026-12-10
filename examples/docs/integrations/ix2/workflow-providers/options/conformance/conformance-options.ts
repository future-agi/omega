// OmegaWorkflowRuntimeAdapterConformanceOptions: the checks without the kit. The lifecycle you
// record, which calls run, what they must return, where the records go, the headers every call
// carries, and the request-boundary checks.
import { InMemoryOmegaRuntimeAdapterRegistry } from "@omega/core";
import { runOmegaWorkflowRuntimeAdapterConformance } from "@omega/workflow-runtime-adapter";
import { startOmegaLocalWorkflowRuntimeProvider } from "@omega/workflow-local-provider";

export async function main() {
  const provider = await startOmegaLocalWorkflowRuntimeProvider({ id: "invoice-batch" });
  const registry = new InMemoryOmegaRuntimeAdapterRegistry(); // (1)
  const base = {
    manifest: provider.manifest,
    registry,
    source: "ci",
    readinessOptions: { rollbackRef: "rollback:invoice-batch-1.3" }, // (2)
    checkedAt: "2026-09-25T09:00:00.000Z",
    headers: provider.headers // (6)
  };
  try {
    const runs = {
      "promoted": await runOmegaWorkflowRuntimeAdapterConformance({
        ...base,
        lifecycleStatus: "promoted",
        reviewerId: "release-bot",
        reason: "Nightly smoke passed"
      }),
      "accepted only": await runOmegaWorkflowRuntimeAdapterConformance({
        ...base,
        lifecycleStatus: "accepted" // (3)
      }),
      // (4) No dispatch, so no poll either.
      "no calls": await runOmegaWorkflowRuntimeAdapterConformance({ ...base, dispatch: false }),
      "expects waiting": await runOmegaWorkflowRuntimeAdapterConformance({
        ...base,
        dispatch: { objective: "Check invoices", expectedStatus: "waiting" }, // (5)
        poll: false
      }),
      "boundary checked": await runOmegaWorkflowRuntimeAdapterConformance({
        ...base,
        requestBoundary: true // (7)
      })
    };
    for (const [label, report] of Object.entries(runs)) {
      const notPassed = report.gates.filter((gate) => gate.status !== "passed");
      const detail =
        notPassed.map((gate) => `${gate.id}=${gate.status}`).join(", ") || "every gate passed";
      console.log(`${label.padEnd(16)} ${report.status}: ${detail}`);
    }
    const refusals = runs["boundary checked"].gates.filter((gate) => gate.id.startsWith("request_boundary_"));
    const refused = refusals.filter((gate) => gate.status === "passed").length;
    console.log(`request boundary: ${refused}/${refusals.length} gates passed`);
    const calls = await registry.listInvocations({ adapterId: "invoice-batch" });
    const sources = [...new Set(calls.map((record) => record.source))].join(", ");
    console.log(`registry: ${calls.length} call records, source ${sources}`);
    return runs;
  } finally {
    await provider.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
