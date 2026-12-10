import { InMemoryOmegaDurableTaskJournalStore, type ToolExecutionContext } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeLaneLauncher, RUN_A, TEST_ROSTER, waitUntil } from "./orchestration-script.test-helper.js";
import type { OrchestrationLiveRun, OrchestrationRunRegistryEvent } from "./orchestration-script-registry.js";
import type { OrchestrationRunSnapshot } from "./orchestration-script-run.js";

const loadChip = () => import("./orchestration-script-chip.js");

const T0 = 1_700_000_000_000;

function liveRun(overrides: {
  phase?: string;
  counts?: Partial<OrchestrationRunSnapshot["counts"]>;
  status?: OrchestrationRunSnapshot["status"];
  toolCallId?: string;
} = {}): OrchestrationLiveRun {
  const counts = { requested: 0, replayed: 0, launched: 0, running: 0, queued: 0, succeeded: 0, failed: 0, ...overrides.counts };
  const snapshot = {
    runId: RUN_A, attempt: 1, status: overrides.status ?? "running", scriptHash: "a".repeat(64), scriptChanged: false,
    counts, logs: [], limits: {}, sandbox: "inline"
  } as unknown as OrchestrationRunSnapshot;
  return {
    runId: RUN_A, scriptSha256: "a".repeat(64), startedAtMs: T0,
    ...(overrides.phase !== undefined ? { phase: overrides.phase } : {}),
    ...(overrides.toolCallId !== undefined ? { toolCallId: overrides.toolCallId } : {}),
    snapshot
  } as OrchestrationLiveRun;
}

describe("formatOrchestrationElapsed", () => {
  it.each([
    [0, "0s"],
    [-5, "0s"],
    [999, "0s"],
    [9_000, "9s"],
    [59_999, "59s"],
    [60_000, "1m 00s"],
    [65_000, "1m 05s"],
    [3_599_000, "59m 59s"],
    [3_600_000, "1h 00m"],
    [3_720_000, "1h 02m"],
    [26 * 3_600_000 + 7 * 60_000, "26h 07m"]
  ])("%d ms -> %s", async (ms, text) => {
    const { formatOrchestrationElapsed } = await loadChip();
    expect(formatOrchestrationElapsed(ms)).toBe(text);
  });
});

describe("formatOrchestrationChip", () => {
  it("prints the exact chip for a run in phase review with 3 running", async () => {
    const { formatOrchestrationChip } = await loadChip();
    const run = liveRun({ phase: "review", counts: { running: 3 } });
    expect(formatOrchestrationChip(run, T0 + 12_000)).toBe(`script ${RUN_A} · phase review · 3 running · 0 done · 0 failed · 12s`);
  });

  it("shows a dash when no phase is named", async () => {
    const { formatOrchestrationChip } = await loadChip();
    expect(formatOrchestrationChip(liveRun(), T0 + 65_000)).toBe(`script ${RUN_A} · phase – · 0 running · 0 done · 0 failed · 1m 05s`);
  });

  it("counts replayed agents as done", async () => {
    const { formatOrchestrationChip } = await loadChip();
    const run = liveRun({ phase: "fetch", counts: { running: 1, succeeded: 2, replayed: 5, failed: 1 } });
    expect(formatOrchestrationChip(run, T0)).toBe(`script ${RUN_A} · phase fetch · 1 running · 7 done · 1 failed · 0s`);
  });

  it("shows queued after running only when lanes wait", async () => {
    const { formatOrchestrationChip } = await loadChip();
    expect(formatOrchestrationChip(liveRun({ counts: { running: 4, queued: 2 } }), T0)).toBe(
      `script ${RUN_A} · phase – · 4 running · 2 queued · 0 done · 0 failed · 0s`
    );
    expect(formatOrchestrationChip(liveRun({ counts: { running: 4, queued: 0 } }), T0)).not.toContain("queued");
  });

  it("escapes a hostile phase name so no control or bidi character reaches the terminal", async () => {
    const { formatOrchestrationChip } = await loadChip();
    const hostile = "ok\u001b[2J\u202Eevil\u2066x\u2069\u200B\u0085\r\nend‹";
    const chip = formatOrchestrationChip(liveRun({ phase: hostile }), T0);
    expect(chip).toContain("phase ok‹U+001B›[2J‹U+202E›evil‹U+2066›x‹U+2069›‹U+200B›‹U+0085›‹U+000D›");
    expect(chip).toContain("end‹U+2039›");
    // eslint-disable-next-line no-control-regex
    expect(chip).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u200B-\u200F\u202A-\u202E\u2066-\u2069]/u);
    expect(chip.split("\n")).toHaveLength(1);
  });
});

describe("formatOrchestrationSettleLine", () => {
  it("prints the final line with the status, done, failed and elapsed", async () => {
    const { formatOrchestrationSettleLine } = await loadChip();
    const run = liveRun({ status: "done", counts: { succeeded: 2, replayed: 1, failed: 1 } });
    expect(formatOrchestrationSettleLine(run, T0 + 3_720_000)).toBe(`script ${RUN_A} done · 3 done · 1 failed · 1h 02m`);
  });
});

describe("watchOrchestrationRunChips", () => {
  afterEach(() => vi.useRealTimers());

  it("sends a chip on start and progress, ticks each second while live, and a settle line once", async () => {
    vi.useFakeTimers();
    const { watchOrchestrationRunChips } = await loadChip();
    const listeners = new Set<(event: OrchestrationRunRegistryEvent) => void>();
    let live: OrchestrationLiveRun[] = [];
    const registry = {
      list: () => live,
      get: (runId: string) => live.find((run) => run.runId === runId),
      cancel: () => false,
      subscribe: (listener: (event: OrchestrationRunRegistryEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }
    };
    const emit = (event: OrchestrationRunRegistryEvent) => [...listeners].forEach((listener) => listener(event));
    let now = T0;
    const chips: string[] = [];
    const settled: string[] = [];
    const stop = watchOrchestrationRunChips(registry, {
      onChip: (run, chip) => chips.push(`${run.toolCallId}:${chip}`),
      onSettled: (_run, line) => settled.push(line)
    }, { now: () => now });
    const run = liveRun({ phase: "review", counts: { running: 3 }, toolCallId: "call-1" });
    live = [run];
    emit({ kind: "started", run });
    expect(chips.at(-1)).toBe(`call-1:script ${RUN_A} · phase review · 3 running · 0 done · 0 failed · 0s`);
    now = T0 + 2_000;
    vi.advanceTimersByTime(1_000);
    expect(chips.at(-1)).toBe(`call-1:script ${RUN_A} · phase review · 3 running · 0 done · 0 failed · 2s`);
    const final = liveRun({ phase: "review", status: "done", counts: { succeeded: 2, failed: 1 }, toolCallId: "call-1" });
    live = [];
    emit({ kind: "settled", run: final });
    expect(settled).toEqual([`script ${RUN_A} done · 2 done · 1 failed · 2s`]);
    const count = chips.length;
    vi.advanceTimersByTime(5_000);
    expect(chips).toHaveLength(count);
    stop();
    emit({ kind: "started", run });
    expect(chips).toHaveLength(count);
  });

  it("does nothing without a registry", async () => {
    const { watchOrchestrationRunChips } = await loadChip();
    const stop = watchOrchestrationRunChips(undefined, { onChip: () => { throw new Error("no chip expected"); } });
    stop();
  });
});

describe("a real run through the tool reports its chip through the registry", () => {
  it("phase review with 3 running lanes, then 2 done and 1 failed", async () => {
    const [{ createOrchestrationScriptTool }, { createInlineInterpreterHost }, { createOrchestrationRunRegistry }, { formatOrchestrationChip, formatOrchestrationSettleLine }] = await Promise.all([
      import("./orchestration-script-tool.js"),
      import("./orchestration-script-inline-host.test-helper.js"),
      import("./orchestration-script-registry.js"),
      loadChip()
    ]);
    const runs = createOrchestrationRunRegistry();
    const launcher = new FakeLaneLauncher({ mode: "manual" });
    const tool = createOrchestrationScriptTool({
      permissionMode: () => "full-access",
      getLauncher: () => launcher,
      getSubagents: () => TEST_ROSTER,
      openJournal: () => new InMemoryOmegaDurableTaskJournalStore(),
      host: createInlineInterpreterHost(),
      env: {},
      newRunId: () => RUN_A,
      now: () => T0,
      runs
    });
    const events: OrchestrationRunRegistryEvent[] = [];
    runs.subscribe((event) => events.push(event));
    const script = [
      'phase("review");',
      'const out = await parallel(["a", "b", "c"], async (x) => { try { return await agent(x); } catch { return "failed"; } });',
      "return out;"
    ].join("\n");
    const pending = tool.execute({ script }, { toolCallId: "call-chip-1" } as unknown as ToolExecutionContext);
    await waitUntil(() => events.some((event) => event.run.phase === "review" && event.run.snapshot.counts.running === 3));
    const reviewing = events.find((event) => event.run.phase === "review" && event.run.snapshot.counts.running === 3)!.run;
    expect(reviewing.toolCallId).toBe("call-chip-1");
    expect(runs.get(RUN_A)?.toolCallId).toBe("call-chip-1");
    expect(formatOrchestrationChip(reviewing, T0 + 4_000)).toBe(`script ${RUN_A} · phase review · 3 running · 0 done · 0 failed · 4s`);
    launcher.settlePrompt("a");
    launcher.settlePrompt("b");
    launcher.settlePrompt("c", { status: "failed", error: "lane failed" });
    await pending;
    const settled = events.find((event) => event.kind === "settled")?.run;
    expect(settled?.toolCallId).toBe("call-chip-1");
    expect(settled?.phase).toBe("review");
    expect(formatOrchestrationSettleLine(settled!, T0 + 9_000)).toBe(`script ${RUN_A} done · 2 done · 1 failed · 9s`);
    expect(runs.list()).toEqual([]);
  });
});
