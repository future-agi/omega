/**
 * CLI/TUI & Console Runtime Telemetry Bridge (`createRuntimeTelemetryBridge`).
 *
 * Streams structured telemetry events from `@omega/core` primitives (`MutationLedger`,
 * `PreCompletionVerificationGate`, and `FileRegionLeaseCoordinator`) into a uniform event sink
 * consumed by Omega TUI status lines and Omega Console trace viewers.
 */

import type {
  FileRegionLeaseCoordinator,
  MutationEntry,
  MutationLedger,
  PreCompletionGateResult,
} from "@omega/core";

export type RuntimeTelemetryEvent =
  | {
      readonly type: "omega:mutation";
      readonly timestampMs: number;
      readonly entry: MutationEntry;
    }
  | {
      readonly type: "omega:pre_completion_gate";
      readonly timestampMs: number;
      readonly passed: boolean;
      readonly totalMutations: number;
      readonly failedChecks: readonly string[];
    }
  | {
      readonly type: "omega:region_lease_snapshot";
      readonly timestampMs: number;
      readonly activeLeaseCount: number;
      readonly activeAgentCount: number;
    };

export type RuntimeTelemetrySink = (event: RuntimeTelemetryEvent) => void;

export interface RuntimeTelemetryBridgeOptions {
  readonly ledger?: MutationLedger;
  readonly regionLeases?: FileRegionLeaseCoordinator;
  readonly sink: RuntimeTelemetrySink;
  readonly now?: () => number;
}

export interface RuntimeTelemetryBridge {
  emitGateResult(result: PreCompletionGateResult): void;
  emitRegionLeaseSnapshot(): void;
  dispose(): void;
}

export function createRuntimeTelemetryBridge(
  options: RuntimeTelemetryBridgeOptions,
): RuntimeTelemetryBridge {
  const now = options.now ?? (() => Date.now());
  const unsubscribes: Array<() => void> = [];

  if (options.ledger) {
    unsubscribes.push(
      options.ledger.subscribe((entry) => {
        options.sink({
          type: "omega:mutation",
          timestampMs: entry.timestampMs,
          entry,
        });
      }),
    );
  }

  return {
    emitGateResult(result: PreCompletionGateResult): void {
      options.sink({
        type: "omega:pre_completion_gate",
        timestampMs: now(),
        passed: result.passed,
        totalMutations: result.mutationSummary.totalMutations,
        failedChecks: result.checks.filter((c) => !c.passed).map((c) => c.name),
      });
    },

    emitRegionLeaseSnapshot(): void {
      if (!options.regionLeases) return;
      const active = options.regionLeases.activeLeases();
      const agents = new Set(active.map((l) => l.agentId));
      options.sink({
        type: "omega:region_lease_snapshot",
        timestampMs: now(),
        activeLeaseCount: active.length,
        activeAgentCount: agents.size,
      });
    },

    dispose(): void {
      for (const unsub of unsubscribes) {
        unsub();
      }
      unsubscribes.length = 0;
    },
  };
}
