import { describe, expect, it } from "vitest";
import type { OrchestrationLiveRun, OrchestrationRunRegistryEvent } from "../orchestration-script-registry.js";
import type { OrchestrationRunSnapshot } from "../orchestration-script-run.js";
import { applyTuiEvent, initialTuiState, type TuiAppState } from "./state.js";
import type { TuiStatus, TuiTool } from "./types.js";

const STATUS: TuiStatus = {
  model: "echo", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready"
};
const RUN = "osr-aaaaaaaaaaaaaaaa";
const T0 = 1_700_000_000_000;

function run(toolCallId: string | undefined, counts: Partial<OrchestrationRunSnapshot["counts"]>): OrchestrationLiveRun {
  return {
    runId: RUN, scriptSha256: "c".repeat(64), startedAtMs: T0, phase: "review",
    ...(toolCallId !== undefined ? { toolCallId } : {}),
    snapshot: {
      runId: RUN, attempt: 1, status: "running", scriptHash: "c".repeat(64), scriptChanged: false,
      counts: { requested: 0, replayed: 0, launched: 0, running: 0, queued: 0, succeeded: 0, failed: 0, ...counts },
      logs: [], limits: {}, sandbox: "inline"
    }
  } as unknown as OrchestrationLiveRun;
}

describe("full-screen orchestration chip on the tool row", () => {
  it("replaces the running row's detail with the chip and leaves a settled row alone", async () => {
    const { watchOrchestrationToolRows } = await import("../orchestration-script-chip.js");
    const listeners = new Set<(event: OrchestrationRunRegistryEvent) => void>();
    const registry = {
      list: () => [] as OrchestrationLiveRun[],
      get: () => undefined,
      cancel: () => false,
      subscribe: (listener: (event: OrchestrationRunRegistryEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }
    };
    const emit = (event: OrchestrationRunRegistryEvent) => [...listeners].forEach((listener) => listener(event));
    let state: TuiAppState = initialTuiState(STATUS);
    const onTool = (tool: TuiTool) => { state = applyTuiEvent(state, { type: "tool", tool }); };
    const settledIds = new Set<string>();
    const stop = watchOrchestrationToolRows(registry, {
      onTool,
      isRunning: (id) => state.tools.some((tool) => tool.id === id) && !settledIds.has(id),
      now: () => T0 + 3_000
    });
    onTool({ id: "call-1", name: "run_orchestration_script", state: "running", detail: "script preview" });
    emit({ kind: "progress", run: run("call-1", { running: 3 }) });
    expect(state.tools).toEqual([
      { id: "call-1", name: "run_orchestration_script", state: "running", detail: `script ${RUN} · phase review · 3 running · 0 done · 0 failed · 3s` }
    ]);
    // A run without a tool call id, or for a call that is not on screen, draws nothing.
    emit({ kind: "progress", run: run(undefined, { running: 1 }) });
    emit({ kind: "progress", run: run("call-other", { running: 1 }) });
    expect(state.tools).toHaveLength(1);
    onTool({ id: "call-1", name: "run_orchestration_script", state: "ok", summary: "done" });
    settledIds.add("call-1");
    emit({ kind: "progress", run: run("call-1", { running: 0, succeeded: 3 }) });
    emit({ kind: "settled", run: run("call-1", { succeeded: 3 }) });
    expect(state.tools).toEqual([]);
    stop();
  }, 60_000);
});
