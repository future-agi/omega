import stringWidth from "string-width";
import { describe, expect, it, vi } from "vitest";
import { createChatActiveTurnActivity, type ChatActiveTurnActivityUpdate } from "../chat/active-turn-activity.js";
import { emptyChatActiveTurnQueueSnapshot } from "../chat/active-turn-command-queue.js";
import type { OrchestrationLiveRun, OrchestrationRunRegistryEvent } from "../chat/orchestration-script-registry.js";
import type { OrchestrationRunSnapshot } from "../chat/orchestration-script-run.js";
import type { ChatCommandIo } from "../chat/types.js";

const RUN = "osr-aaaaaaaaaaaaaaaa";
const T0 = 1_700_000_000_000;

function run(phase: string | undefined, counts: Partial<OrchestrationRunSnapshot["counts"]>, status: OrchestrationRunSnapshot["status"] = "running"): OrchestrationLiveRun {
  return {
    runId: RUN, scriptSha256: "b".repeat(64), startedAtMs: T0, toolCallId: "call-1",
    ...(phase !== undefined ? { phase } : {}),
    snapshot: {
      runId: RUN, attempt: 1, status, scriptHash: "b".repeat(64), scriptChanged: false,
      counts: { requested: 0, replayed: 0, launched: 0, running: 0, queued: 0, succeeded: 0, failed: 0, ...counts },
      logs: [], limits: {}, sandbox: "inline"
    }
  } as unknown as OrchestrationLiveRun;
}

function fakeRegistry() {
  const listeners = new Set<(event: OrchestrationRunRegistryEvent) => void>();
  let live: OrchestrationLiveRun[] = [];
  return {
    setLive: (next: OrchestrationLiveRun[]) => { live = next; },
    emit: (event: OrchestrationRunRegistryEvent) => [...listeners].forEach((listener) => listener(event)),
    registry: {
      list: () => live,
      get: (runId: string) => live.find((item) => item.runId === runId),
      cancel: () => false,
      subscribe: (listener: (event: OrchestrationRunRegistryEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }
    }
  };
}

function captureTurn(columns: number) {
  const frames: string[] = [];
  const stdout = { columns, isTTY: true, write: (text: string) => { frames.push(text); return true; } };
  const io: ChatCommandIo = { stdout, color: false };
  const activity = createChatActiveTurnActivity({
    io, enabled: true, turn: 2, model: "fixture", maxAttempts: 1,
    getQueueSnapshot: () => emptyChatActiveTurnQueueSnapshot(), interruptHint: "Ctrl-C to interrupt", maxWidth: columns
  });
  return { frames, stdout, io, activity };
}

describe("line-mode orchestration chip", () => {
  it("puts the chip on the activity line while the run is live and prints one settle line", async () => {
    const { createOrchestrationChipLineBridge } = await import("./orchestration-chip-line.js");
    const fake = fakeRegistry();
    const now = { value: T0 + 5_000 };
    const bridge = createOrchestrationChipLineBridge(fake.registry, { now: () => now.value });
    const sets: ChatActiveTurnActivityUpdate[] = [];
    const written: string[] = [];
    const io = { stdout: { write: (text: string) => { written.push(text); return true; } } } as unknown as ChatCommandIo;
    const activity = { set: (next: ChatActiveTurnActivityUpdate) => sets.push(next), refresh: () => {}, start: () => {}, stop: () => {} };
    const end = bridge.beginTurn({ activity, io, json: false });
    const live = run("review", { running: 3 });
    fake.setLive([live]);
    fake.emit({ kind: "started", run: live });
    expect(sets.at(-1)).toMatchObject({ phase: "tool", toolName: "run_orchestration_script", progress: `script ${RUN} · phase review · 3 running · 0 done · 0 failed · 5s` });
    now.value = T0 + 9_000;
    fake.setLive([]);
    fake.emit({ kind: "settled", run: run("review", { succeeded: 2, failed: 1 }, "done") });
    expect(written.join("")).toContain(`script ${RUN} done · 2 done · 1 failed · 9s`);
    expect(written.join("").match(/script osr-/g)).toHaveLength(1);
    end();
    const before = sets.length;
    fake.emit({ kind: "started", run: live });
    expect(sets).toHaveLength(before);
    bridge.dispose();
  });

  it.each([[120, 96], [96, 60]])("fits every activity frame when the terminal shrinks from %i to %i columns", async (initial, resized) => {
    const { createOrchestrationChipLineBridge } = await import("./orchestration-chip-line.js");
    vi.useFakeTimers();
    const fake = fakeRegistry();
    const bridge = createOrchestrationChipLineBridge(fake.registry, { now: () => T0 + 5_000 });
    const { frames, stdout, io, activity } = captureTurn(initial);
    bridge.beginTurn({ activity, io, json: false });
    const live = run("界🧪", { running: 3 });
    try {
      fake.setLive([live]);
      fake.emit({ kind: "started", run: live });
      expect(frames.at(-1)).toContain("界🧪");
      if (initial === 120) expect(frames.at(-1)).toContain(" | ");
      expect(stringWidth(frames.at(-1)!)).toBeLessThanOrEqual(initial);

      stdout.columns = resized;
      frames.length = 0;
      vi.advanceTimersByTime(120);
      expect(frames).toHaveLength(1);
      fake.emit({ kind: "progress", run: live });
      expect(frames).toHaveLength(2);
      for (const frame of frames) {
        expect(frame).toContain(`turn 2 script ${RUN}`);
        expect.soft(stringWidth(frame), frame).toBeLessThanOrEqual(resized);
      }
    } finally {
      bridge.dispose();
      activity.stop();
      vi.useRealTimers();
    }
  });

  it("fits the final settle line, including its indentation, after a shrink", async () => {
    const { createOrchestrationChipLineBridge } = await import("./orchestration-chip-line.js");
    const fake = fakeRegistry();
    const bridge = createOrchestrationChipLineBridge(fake.registry, { now: () => T0 + 3_721_000 });
    const { frames, stdout, io, activity } = captureTurn(96);
    bridge.beginTurn({ activity, io, json: false });
    try {
      const live = run("review", { running: 3 });
      fake.setLive([live]);
      fake.emit({ kind: "started", run: live });
      stdout.columns = 60;
      fake.setLive([]);
      fake.emit({ kind: "settled", run: run("review", { succeeded: 64, failed: 19 }, "paused") });
      const line = frames.join("").split("\n").find((row) => row.startsWith(`  script ${RUN}`))!;
      expect(line).toContain(`script ${RUN} paused · 64 done · 19 failed`);
      expect(stringWidth(line), line).toBeLessThanOrEqual(stdout.columns);
    } finally {
      bridge.dispose();
      activity.stop();
    }
  });

  it("stays quiet under --json", async () => {
    const { createOrchestrationChipLineBridge } = await import("./orchestration-chip-line.js");
    const fake = fakeRegistry();
    const bridge = createOrchestrationChipLineBridge(fake.registry, { now: () => T0 });
    const sets: ChatActiveTurnActivityUpdate[] = [];
    const written: string[] = [];
    const io = { stdout: { write: (text: string) => { written.push(text); return true; } } } as unknown as ChatCommandIo;
    bridge.beginTurn({ activity: { set: (next) => sets.push(next), refresh: () => {}, start: () => {}, stop: () => {} }, io, json: true });
    fake.emit({ kind: "started", run: run("review", { running: 3 }) });
    fake.emit({ kind: "settled", run: run("review", { succeeded: 3 }, "done") });
    expect(sets).toEqual([]);
    expect(written).toEqual([]);
    bridge.dispose();
  });

  it("the activity status line shows the chip as its label", () => {
    const frames: string[] = [];
    const io = { stdout: { write: (text: string) => { frames.push(text); return true; }, isTTY: true } } as unknown as ChatCommandIo;
    const activity = createChatActiveTurnActivity({
      io, enabled: true, turn: 2, model: "fixture", maxAttempts: 1,
      getQueueSnapshot: () => emptyChatActiveTurnQueueSnapshot(), interruptHint: "Ctrl-C to interrupt", maxWidth: 400
    });
    const chip = `script ${RUN} · phase review · 3 running · 0 done · 0 failed · 12s`;
    activity.set({ phase: "tool", toolName: "run_orchestration_script", progress: chip });
    activity.stop();
    expect(frames.join("")).toContain(`turn 2 ${chip}`);
  });
});
