// Unit coverage of the real follower. Only readRunView is controlled here; followStudioRun itself
// is never mocked. Fake timers exercise the existing 250ms peer sleep without wall-clock polling.
import type { JsonObject } from "@omega/core";
import type { StudioRunStatus } from "@omega/studio-protocol";
import { describe, expect, it, vi } from "vitest";
import { StudioRunRegistry, type ActiveStudioRun, type StudioRunListener } from "../active-runs.js";
import type { StudioServerState } from "../routes/route.js";
import { readRunView } from "../threads/run-views.js";
import { followStudioRun, type StudioRunFollower, type StudioRunSink } from "./run-follow.js";
import { StudioSecretValues } from "../http/redaction.js";
import { StudioEventLog } from "../runs/event-log.js";
import { StudioRunIndex } from "../runs/run-index.js";
import { SqliteStudioRunStore } from "../runs/sqlite-run-store.js";

vi.mock("../threads/run-views.js", () => ({ readRunView: vi.fn() }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

// The follower's durable reads are awaited through the run store seam: drain those microtask hops (no timers run).
async function settleReads(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

const event = (nodeId: string): JsonObject => ({ kind: "workflow.step.started", nodeId });
type RunView = Awaited<ReturnType<typeof readRunView>>;
const view = (status: StudioRunStatus) => ({ id: "A", status }) as RunView;

function harness() {
  const registry = new StudioRunRegistry();
  const getActive = vi.spyOn(registry.active, "get");
  const history = [event("one"), event("two")];
  const getIndex = vi.fn(() => ({ id: "A", status: "waiting" }));
  const list = vi.fn((_id: string, after = 0) => history.map((item, index) => ({ seq: index + 1, event: item })).filter((item) => item.seq > after));
  const state = {
    calls: { contentLane: "local" },
    reads: { registry },
    devStore: (() => {
      // The fakes stand in for the SQLite core (the follower's synchronous masking read requires one) and are served
      // through the real SQLite run store seam, as Studio's dev store does.
      const index = Object.assign(Object.create(StudioRunIndex.prototype) as StudioRunIndex, { get: getIndex });
      const events = Object.assign(Object.create(StudioEventLog.prototype) as StudioEventLog, { count: () => history.length, list });
      return { index, events, runStore: new SqliteStudioRunStore(index, events) };
    })()
  } as unknown as StudioServerState;
  const sink = { event: vi.fn(), replayed: vi.fn(), end: vi.fn(), error: vi.fn() } satisfies StudioRunSink;
  const listeners = new Set<StudioRunListener>();
  const unlisten = vi.fn(() => { listeners.clear(); });
  const listen = vi.fn((listener: StudioRunListener) => { listeners.add(listener); return unlisten; });
  const activate = () => {
    registry.active.set("A", { events: [...history, event("three")], listen } as unknown as ActiveStudioRun);
  };
  return { state, sink, registry, getActive, getIndex, list, history, activate, listen, listeners, unlisten };
}

describe("run follower stop and sequence guards", () => {
  it.each([
    { label: "absent", secrets: undefined },
    { label: "empty", secrets: new StudioSecretValues() },
    { label: "below the ordinary floor", secrets: new StudioSecretValues(["short"]) },
    { label: "below the inline floor", secrets: new StudioSecretValues([], ["abc"]) }
  ])("ROW28-R14 queries the durable log from the resume cursor when secrets are $label", async ({ secrets }) => {
    vi.mocked(readRunView).mockReset().mockResolvedValue(view("paused"));
    const h = harness();
    const follower = followStudioRun({ ...h.state, secrets }, "A", 1, h.sink);
    try {
      await follower.ready;
      expect(h.list.mock.calls).toEqual([["A", 1], ["A", 2]]);
      expect(h.sink.event.mock.calls).toEqual([[2, h.history[1]]]);
      expect(h.sink.replayed.mock.calls).toEqual([[2]]);
      expect(h.sink.end.mock.calls).toEqual([["paused"]]);
    } finally { follower.stop(); }
  });

  it.each(["stored", "live"])("primes the %s prefix once before emitting any resumed frames", async (mode) => {
    vi.mocked(readRunView).mockReset().mockResolvedValue(view("paused"));
    const h = harness();
    if (mode === "live") h.activate();
    const seen: string[] = [];
    const follower = followStudioRun(h.state, "A", 1, {
      ...h.sink,
      prime: (item) => seen.push(`prime:${String(item.nodeId)}`),
      event: (seq, item) => seen.push(`${seq}:${String(item.nodeId)}`)
    });
    try {
      await follower.ready;
      expect(seen).toEqual(mode === "live" ? ["prime:one", "2:two", "3:three"] : ["prime:one", "2:two"]);
    } finally { follower.stop(); }
  });

  it.each(["stored", "live"])("ROW28-R09 masks split model text only on the served %s copy", async (mode) => {
    vi.mocked(readRunView).mockReset().mockResolvedValue(view("succeeded"));
    const h = harness();
    const secret = "production";
    const delta = (kind: string, text?: string): JsonObject => ({
      kind: "workflow.model.stream", runtimeRunId: "native-call", turn: 0,
      modelStream: { kind: `model.stream.${kind}`, ...(text === undefined ? {} : { text }) }
    });
    const raw = [delta("delta", "produc"), delta("delta", "tion"), delta("completed")];
    const original = JSON.stringify(raw);
    h.history.splice(0, h.history.length, ...(mode === "stored" ? raw : [raw[0]!]));
    if (mode === "live") h.activate();
    const follower = followStudioRun({ ...h.state, secrets: new StudioSecretValues([secret]) }, "A", 0, h.sink);
    try {
      await follower.ready;
      if (mode === "live") {
        const listener = [...h.listeners][0]!;
        listener.event(raw[1]!, 3);
        listener.event(raw[2]!, 4);
      }
      const text = h.sink.event.mock.calls.map(([, value]) => (value.modelStream as { text?: string } | undefined)?.text ?? "").join("");
      expect(text).toBe("[redacted]");
      expect(JSON.stringify(raw), "serving never mutates the execution or durable event copy").toBe(original);
      expect(JSON.stringify(h.history)).toContain("produc");
    } finally { follower.stop(); }
  });

  it.each(["stored", "live"])("ROW28-R12 warms split-value masking before the %s resume cursor without replaying old events", async (mode) => {
    vi.mocked(readRunView).mockReset().mockResolvedValue(view("succeeded"));
    const h = harness();
    const delta = (text: string): JsonObject => ({
      kind: "workflow.model.stream", runtimeRunId: "native-call", turn: 0,
      modelStream: { kind: "model.stream.delta", text }
    });
    const raw = [delta("produc"), delta("tion")];
    const original = JSON.stringify(raw);
    h.history.splice(0, h.history.length, ...(mode === "stored" ? raw : [raw[0]!]));
    if (mode === "live") h.activate();
    const follower = followStudioRun({ ...h.state, secrets: new StudioSecretValues(["production"]) }, "A", 1, h.sink);
    try {
      await follower.ready;
      if (mode === "live") [...h.listeners][0]!.event(raw[1]!, 3);
      const text = h.sink.event.mock.calls.map(([, value]) => (value.modelStream as { text?: string } | undefined)?.text ?? "").join("");
      expect(text).toBe("[redacted]");
      expect(h.sink.event.mock.calls.every(([seq]) => seq > 1)).toBe(true);
      expect(JSON.stringify(raw)).toBe(original);
    } finally { follower.stop(); }
  });

  it.each(["stored", "live"])("ROW28-R16 a value announced after a %s follower started is masked across the resume cursor", async (mode) => {
    vi.mocked(readRunView).mockReset().mockResolvedValue(view("succeeded"));
    const h = harness();
    const delta = (text: string): JsonObject => ({
      kind: "workflow.model.stream", runtimeRunId: "native-call", turn: 0,
      modelStream: { kind: "model.stream.delta", text }
    });
    const raw = [delta("produc"), delta("tion")];
    const original = JSON.stringify(raw);
    const secrets = new StudioSecretValues();
    h.history.splice(0, h.history.length, raw[0]!);
    if (mode === "live") h.activate();
    else h.list.mockImplementation((_id: string, after = 0) => {
      // The worker announces the value while the follower is reading the log; the suffix lands meanwhile.
      if (after > 0 && h.history.length === 1) { secrets.add(["production"]); h.history.push(raw[1]!); }
      return h.history.map((item, index) => ({ seq: index + 1, event: item })).filter((item) => item.seq > after);
    });
    const follower = followStudioRun({ ...h.state, secrets }, "A", 1, h.sink);
    try {
      await follower.ready;
      if (mode === "live") { secrets.add(["production"]); [...h.listeners][0]!.event(raw[1]!, 3); }
      const text = h.sink.event.mock.calls.map(([, value]) => (value.modelStream as { text?: string } | undefined)?.text ?? "").join("");
      expect(text).toBe("[redacted]");
      expect(h.sink.event.mock.calls.every(([seq]) => seq > 1), "the prefix is never re-sent").toBe(true);
      expect(JSON.stringify(raw)).toBe(original);
    } finally { follower.stop(); }
  });

  it("on a run store URL a value announced while the follower reads the log is masked from the URL log, never through the SQLite core", async () => {
    vi.mocked(readRunView).mockReset().mockResolvedValue(view("succeeded"));
    const h = harness();
    const delta = (text: string): JsonObject => ({
      kind: "workflow.model.stream", runtimeRunId: "native-call", turn: 0,
      modelStream: { kind: "model.stream.delta", text }
    });
    const raw = [delta("produc"), delta("tion")];
    const secrets = new StudioSecretValues();
    h.history.splice(0, h.history.length, raw[0]!);
    h.list.mockImplementation((_id: string, after = 0) => {
      if (after > 0 && h.history.length === 1) { secrets.add(["production"]); h.history.push(raw[1]!); }
      return h.history.map((item, index) => ({ seq: index + 1, event: item })).filter((item) => item.seq > after);
    });
    // The run store a URL opens: async reads only, no SQLite core behind them (another server executes the run).
    const runStore = {
      index: { get: async (id: string) => h.getIndex(id) },
      events: { list: async (id: string, after?: number) => h.list(id, after), count: async () => h.history.length }
    };
    const devStore = { ...(h.state.devStore as unknown as Record<string, unknown>), runStoreExternal: true, runStore };
    const follower = followStudioRun({ ...h.state, secrets, devStore } as unknown as StudioServerState, "A", 1, h.sink);
    try {
      await follower.ready;
      expect(h.sink.error).not.toHaveBeenCalled();
      const text = h.sink.event.mock.calls.map(([, value]) => (value.modelStream as { text?: string } | undefined)?.text ?? "").join("");
      expect(text).toBe("[redacted]");
    } finally { follower.stop(); }
  });

  it("R20-RED-04 stop during peer status sleep never constructs a child follower", async () => {
    vi.useFakeTimers();
    vi.mocked(readRunView).mockReset();
    const status = deferred<RunView>();
    vi.mocked(readRunView).mockReturnValue(status.promise);
    const h = harness();
    let follower: StudioRunFollower | undefined;
    try {
      follower = followStudioRun(h.state, "A", 0, h.sink);
      await settleReads();
      expect(readRunView).toHaveBeenCalledTimes(1);
      status.resolve(view("running"));
      // The status continuation is queued before this continuation. It enters exactly one peer sleep.
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(1);
      follower.stop();
      const readsBeforeWake = [h.getActive.mock.calls.length, h.getIndex.mock.calls.length, h.list.mock.calls.length];
      h.activate(); // If restart ignores stop, its child now replays and installs this listener.
      await vi.advanceTimersByTimeAsync(250);
      await follower.ready;
      expect([h.getActive.mock.calls.length, h.getIndex.mock.calls.length, h.list.mock.calls.length]).toEqual(readsBeforeWake);
      expect(h.listen).not.toHaveBeenCalled();
      expect(h.listeners.size).toBe(0);
      expect(h.sink.event.mock.calls.map(([seq]) => seq)).toEqual([1, 2]);
      expect(h.sink.replayed).toHaveBeenCalledTimes(1);
      expect(h.sink.end).not.toHaveBeenCalled();
      expect(h.sink.error).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      // On the unfixed base the second stop also releases the child that appeared after the first stop.
      status.resolve(view("waiting"));
      follower?.stop();
      await vi.runOnlyPendingTimersAsync();
      await follower?.ready;
      follower?.stop();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("R20-CONTROL-07 an unstopped peer transition still follows the next local attempt once", async () => {
    vi.useFakeTimers();
    vi.mocked(readRunView).mockReset();
    const status = deferred<RunView>();
    vi.mocked(readRunView).mockReturnValue(status.promise);
    const h = harness();
    let follower: StudioRunFollower | undefined;
    try {
      follower = followStudioRun(h.state, "A", 0, h.sink);
      await settleReads();
      status.resolve(view("running"));
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(1);
      h.activate();
      await vi.advanceTimersByTimeAsync(250);
      await follower.ready;
      expect(h.listen).toHaveBeenCalledTimes(1);
      expect(h.listeners.size).toBe(1);
      expect(h.sink.event.mock.calls.map(([seq]) => seq)).toEqual([1, 2, 3]);
      expect(h.sink.replayed).toHaveBeenCalledTimes(1);
      follower.stop();
      expect(h.listeners.size).toBe(0);
    } finally {
      status.resolve(view("waiting"));
      follower?.stop();
      await vi.runOnlyPendingTimersAsync();
      await follower?.ready;
      follower?.stop();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("R20-RED-07 a stop from the next attempt's synchronous replay leaves no child listener", async () => {
    vi.useFakeTimers();
    vi.mocked(readRunView).mockReset();
    const status = deferred<RunView>();
    vi.mocked(readRunView).mockReturnValue(status.promise);
    const h = harness();
    let follower: StudioRunFollower | undefined;
    // Writer closure while the child replays: the parent is stopped before the child's handle exists.
    h.sink.event.mockImplementation((seq: number) => { if (seq === 3) follower?.stop(); });
    try {
      follower = followStudioRun(h.state, "A", 0, h.sink);
      await settleReads();
      status.resolve(view("running"));
      await Promise.resolve();
      expect(vi.getTimerCount()).toBe(1);
      h.activate();
      await vi.advanceTimersByTimeAsync(250);
      await follower.ready;
      expect(h.listen).toHaveBeenCalledTimes(1);
      expect(h.sink.event.mock.calls.map(([seq]) => seq)).toEqual([1, 2, 3]);
      expect(h.listeners.size).toBe(0);
      expect(h.unlisten).toHaveBeenCalledTimes(1);
    } finally {
      status.resolve(view("waiting"));
      follower?.stop();
      await vi.runOnlyPendingTimersAsync();
      await follower?.ready;
      follower?.stop();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("R20-CONTROL-08 local replay and live delivery suppress duplicate and decreasing sequences", async () => {
    vi.mocked(readRunView).mockReset();
    const h = harness();
    h.activate();
    const follower = followStudioRun(h.state, "A", 2, h.sink);
    try {
      await follower.ready;
      const listener = [...h.listeners][0]!;
      listener.event(event("duplicate"), 3);
      listener.event(event("old"), 1);
      listener.event(event("four"), 4);
      listener.event(event("four-again"), 4);
      expect(h.sink.event.mock.calls.map(([seq]) => seq)).toEqual([3, 4]);
      expect(h.sink.replayed.mock.calls).toEqual([[3]]);
      expect(readRunView).not.toHaveBeenCalled();
      follower.stop();
      listener.event(event("after-stop"), 5);
      expect(h.sink.event.mock.calls.map(([seq]) => seq)).toEqual([3, 4]);
      expect(h.listeners.size).toBe(0);
    } finally { follower.stop(); }
  });

  it("R20-CONTROL-09 a parked durable follower emits one replay marker and its end without polling", async () => {
    vi.useFakeTimers();
    vi.mocked(readRunView).mockReset();
    vi.mocked(readRunView).mockResolvedValue(view("paused"));
    const h = harness();
    const follower = followStudioRun(h.state, "A", 1, h.sink);
    try {
      await follower.ready;
      expect(h.sink.event.mock.calls.map(([seq]) => seq)).toEqual([2]);
      expect(h.sink.replayed.mock.calls).toEqual([[2]]);
      expect(h.sink.end.mock.calls).toEqual([["paused"]]);
      expect(vi.getTimerCount()).toBe(0);
      h.activate();
      h.registry.touch("A"); // Parked follower does not itself become an indefinite thread stream.
      expect(h.listen).not.toHaveBeenCalled();
      expect(h.sink.event.mock.calls.map(([seq]) => seq)).toEqual([2]);
    } finally { follower.stop(); vi.clearAllTimers(); vi.useRealTimers(); }
  });
});
