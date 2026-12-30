import { describe, expect, it } from "vitest";
import {
  FileRegionLeaseCoordinator,
  MutationLedger,
  PreCompletionVerificationGate,
} from "@omega/core";
import {
  createRuntimeTelemetryBridge,
  type RuntimeTelemetryEvent,
} from "./runtime-telemetry-bridge.js";

describe("createRuntimeTelemetryBridge", () => {
  it("streams mutation, pre-completion gate, and region-lease events to TUI/Console sink", async () => {
    const events: RuntimeTelemetryEvent[] = [];
    const ledger = new MutationLedger({ now: () => 1_000 });
    const regionLeases = new FileRegionLeaseCoordinator({ now: () => 1_000 });

    const bridge = createRuntimeTelemetryBridge({
      ledger,
      regionLeases,
      sink: (ev) => events.push(ev),
      now: () => 2_000,
    });

    ledger.recordMutation({ category: "file", action: "edit", target: "src/index.ts" });
    regionLeases.acquire("worker-1", [{ path: "src/index.ts", range: { startLine: 1, endLine: 10 } }]);
    bridge.emitRegionLeaseSnapshot();

    const gate = new PreCompletionVerificationGate({
      ledger,
      checkGitPatch: () => ({ ok: true, detail: "clean" }),
    });
    bridge.emitGateResult(await gate.evaluate());

    expect(events.map((e) => e.type)).toEqual([
      "omega:mutation",
      "omega:region_lease_snapshot",
      "omega:pre_completion_gate",
    ]);
    bridge.dispose();
  });
});
