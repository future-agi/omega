import { describe, expect, it, vi } from "vitest";
import { applyTuiEvent, initialTuiState, type TuiEvent } from "./state.js";
import { createStreamEventBatcher, isLabelOnlyStatusPatch } from "./stream-event-batcher.js";
import type { TuiStatus } from "./types.js";

function manualTimers(): {
  readonly setTimer: (callback: () => void, ms: number) => unknown;
  readonly clearTimer: (handle: unknown) => void;
  readonly fire: () => void;
  readonly pending: () => number;
} {
  const timers = new Map<number, () => void>();
  let next = 0;
  return {
    setTimer: (callback) => { next += 1; timers.set(next, callback); return next; },
    clearTimer: (handle) => { timers.delete(handle as number); },
    fire: () => { for (const [id, callback] of [...timers]) { timers.delete(id); callback(); } },
    pending: () => timers.size,
  };
}

const STATUS: TuiStatus = {
  model: "m", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0, costUsd: 0,
  costPriced: false, bgTasks: 0, busy: true, statusLabel: "thinking",
};

describe("createStreamEventBatcher", () => {
  it("concatenates deltas and keeps only the latest thinking frame and label per flush", () => {
    const timers = manualTimers();
    const emitted: string[] = [];
    const batcher = createStreamEventBatcher({
      delta: (text) => emitted.push(`delta:${text}`),
      thinking: (thinking) => emitted.push(`thinking:${thinking.text}`),
      statusLabel: (label) => emitted.push(`label:${label}`),
    }, timers);
    for (let index = 0; index < 50; index += 1) {
      batcher.thinking({ text: `r${index}`, streaming: true });
      batcher.statusLabel(`p${index}`);
      batcher.delta("x");
    }
    expect(emitted).toEqual([]);
    expect(timers.pending()).toBe(1);
    timers.fire();
    expect(emitted).toEqual(["thinking:r49", "label:p49", `delta:${"x".repeat(50)}`]);
  });

  it("dispatches a fast stream once for each frame Ink paints (30 a second), not more often", () => {
    vi.useFakeTimers();
    let dispatched = 0;
    const batcher = createStreamEventBatcher({
      delta: () => { dispatched += 1; },
      thinking: () => undefined,
      statusLabel: () => undefined,
    });
    for (let ms = 0; ms < 1_000; ms += 5) {
      batcher.delta("x");
      vi.advanceTimersByTime(5);
    }
    batcher.dispose();
    vi.useRealTimers();
    expect(dispatched).toBeGreaterThanOrEqual(27);
    expect(dispatched).toBeLessThanOrEqual(31);
  });

  it("flush dispatches synchronously and cancels the timer; a later event re-arms it", () => {
    const timers = manualTimers();
    const emitted: string[] = [];
    const batcher = createStreamEventBatcher({
      delta: (text) => emitted.push(text),
      thinking: () => undefined,
      statusLabel: () => undefined,
    }, timers);
    batcher.delta("a");
    batcher.flush();
    expect(emitted).toEqual(["a"]);
    expect(timers.pending()).toBe(0);
    batcher.flush();
    expect(emitted).toEqual(["a"]);
    batcher.delta("b");
    expect(timers.pending()).toBe(1);
    batcher.dispose();
    expect(timers.pending()).toBe(0);
    timers.fire();
    expect(emitted).toEqual(["a"]);
  });

  it("yields the same reducer state as dispatching every event one by one", () => {
    const events: TuiEvent[] = [];
    for (let index = 0; index < 30; index += 1) {
      events.push({ type: "thinking", thinking: { text: `reason ${index}`, streaming: true } });
      events.push({ type: "status", status: { statusLabel: `phrase ${index}` } });
      events.push({ type: "streamDelta", text: `t${index} ` });
    }
    const direct = events.reduce(applyTuiEvent, initialTuiState(STATUS));
    let batched = initialTuiState(STATUS);
    const timers = manualTimers();
    const batcher = createStreamEventBatcher({
      delta: (text) => { batched = applyTuiEvent(batched, { type: "streamDelta", text }); },
      thinking: (thinking) => { batched = applyTuiEvent(batched, { type: "thinking", thinking }); },
      statusLabel: (statusLabel) => { batched = applyTuiEvent(batched, { type: "status", status: { statusLabel } }); },
    }, timers);
    for (const event of events) {
      if (event.type === "streamDelta") batcher.delta(event.text);
      else if (event.type === "thinking") batcher.thinking(event.thinking);
      else if (event.type === "status") batcher.statusLabel(event.status.statusLabel!);
    }
    timers.fire();
    expect(batched.streaming).toBe(direct.streaming);
    expect(batched.thinking).toEqual(direct.thinking);
    expect(batched.status).toEqual(direct.status);
  });

  it("only a pure label patch is coalescible; busy/settle frames are not", () => {
    expect(isLabelOnlyStatusPatch({ statusLabel: "reading" })).toBe(true);
    expect(isLabelOnlyStatusPatch({ statusLabel: "ready", busy: false })).toBe(false);
    expect(isLabelOnlyStatusPatch({ busy: false, statusLabel: "ready", settledTurn: true })).toBe(false);
    expect(isLabelOnlyStatusPatch({})).toBe(false);
  });
});
