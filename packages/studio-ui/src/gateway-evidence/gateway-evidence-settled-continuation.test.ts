// A continued attempt must be replayed even when the first project snapshot that shows it is already settled
// (GWEV-R7B-B3-SETTLED-CONTINUATION): the drawer stays open after studio.end of a paused attempt 1, another tab
// continues the run and attempt 2 finishes before the next snapshot, so the next observed record is already
// {succeeded, attempt 2}. The harness below is the lifecycle host of gateway-evidence.test.tsx, copied unchanged.
import { type DependencyList, type EffectCallback } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RereadStreamOptions, RereadToken } from "../app/reread-admission.js";
import type { StudioStreamHandlers } from "@omega/studio-protocol/client";
import { useGatewayEvidence } from "./useGatewayEvidence.js";
import type { GatewayEvidenceRow } from "./gateway-evidence.js";

const f = vi.hoisted(() => ({ host: undefined as Host | undefined, read: undefined as any, options: undefined as RereadStreamOptions<GatewayEvidenceRow> | undefined, runs: {} as Record<string, { status: string; attempt: number }> }));
vi.mock("../app/reread-admission.js", () => ({ useRereadStream: (options: RereadStreamOptions<GatewayEvidenceRow>) => { f.options = options; return f.read; } }));
vi.mock("../changes/ProjectProvider.js", () => ({ useProject: () => ({ project: { runs: f.runs } }) }));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  return { ...react,
    useState: (initial: unknown) => f.host ? f.host.state(initial) : react.useState(initial),
    useEffect: (effect: EffectCallback, deps?: DependencyList) => f.host ? f.host.effect(effect, deps) : react.useEffect(effect, deps)
  };
});
const row: GatewayEvidenceRow = { runId: "run-a", nodeId: "draft", sequence: 1, request: {
  requestKey: "http-a", callId: "call-a", executionId: "execution", runtimeRunId: "runtime", model: "demo", turn: 0, phase: "final",
  evidence: { dispatched: true, gatewayRequestId: "01ARZ3NDEKTSV4RRFFQ69G5FAV", clientRequestId: "client-demo-a" }
} };
const event = { kind: "studio.model.gateway", timestamp: "2026-11-06T00:00:00Z", workflowId: "workflow", workflowRunId: "execution", traceId: "trace",
  nodeId: "draft", metadata: { gatewayRequest: row.request } };

// Lifecycle host for the consumer hook. Admission is a fenced fake: stale frames throw if the hook bypasses frame().
class Host {
  cursor = 0; values: unknown[] = []; effects: Array<{ deps: DependencyList | undefined; cleanup: ReturnType<EffectCallback> }> = [];
  pending: Array<() => void> = []; dirty = true; mounted = true; rows: ReturnType<typeof useGatewayEvidence> | undefined;
  constructor(public runId: string | undefined = "run-a") {}
  state(initial: unknown) { const i = this.cursor++; if (!(i in this.values)) this.values[i] = typeof initial === "function" ? initial() : initial;
    return [this.values[i], (value: unknown) => { if (this.mounted) { this.values[i] = value; this.dirty = true; } }]; }
  effect(effect: EffectCallback, deps?: DependencyList) {
    const i = this.cursor++, old = this.effects[i];
    if (old?.deps && deps && old.deps.length === deps.length && deps.every((v, j) => Object.is(v, old.deps![j]))) return;
    this.pending.push(() => { if (typeof old?.cleanup === "function") old.cleanup(); this.effects[i] = { deps, cleanup: effect() }; });
  }
  render() { do { this.cursor = 0; this.dirty = false; f.host = this;
    try { this.rows = useGatewayEvidence(this.runId); } finally { f.host = undefined; }
    for (const apply of this.pending.splice(0)) apply();
  } while (this.dirty); }
  unmount() { this.mounted = false; for (const e of this.effects) if (typeof e?.cleanup === "function") e.cleanup(); }
}
function setup(status = "paused", attemptNumber = 1) {
  f.runs = { "run-a": { status, attempt: attemptNumber } };
  const streams: Array<{ handlers: StudioStreamHandlers; resolve: () => void; reject: (error: unknown) => void }> = [];
  const api = { streamRun: vi.fn((_runId: string, handlers: StudioStreamHandlers) => {
    let resolve!: () => void, reject!: (error: unknown) => void;
    const done = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    streams.push({ handlers, resolve, reject }); return { done };
  }), fork: vi.fn(), run: vi.fn(), resume: vi.fn() };
  let active: { cancel: () => void } | undefined;
  const token = { owner: {}, projectOwner: {}, apiIdentity: api, target: "run-a" } as unknown as RereadToken;
  f.read = { token, projection: { state: "loading", retained: undefined }, current: () => true,
    reread: () => {
      active?.cancel();
      const controller = new AbortController(); let live = true, inside = false, replayed = false;
      const attempt = { signal: controller.signal, current: () => live,
        frame: (apply: () => void) => { if (!live) return false; inside = true; try { apply(); } finally { inside = false; } return true; },
        replayed: (rows: readonly GatewayEvidenceRow[]) => { expect(inside).toBe(true); if (!live || replayed) return false;
          replayed = true; f.read.projection = { state: "ready", retained: rows }; return true; },
        update: (rows: readonly GatewayEvidenceRow[]) => { expect(inside).toBe(true); if (!live || !replayed) return false;
          f.read.projection = { state: "ready", retained: rows }; return true; },
        report: vi.fn(), cancel: () => { live = false; controller.abort(); }
      };
      active = attempt;
      const opened = f.options!.open(api as never, attempt as never);
      void opened.done.then(() => { if (live && !replayed) f.read.projection.state = "error"; }, () => { if (live) f.read.projection.state = "error"; });
      return attempt;
    }
  };
  const host = new Host(); host.render();
  const frame = (index: number, name: string, data: unknown = {}, id: string | undefined = "1") => streams[index]!.handlers.onFrame!({ event: name, id, data: JSON.stringify(data) });
  return { host, streams, api, frame };
}
afterEach(() => { f.host = undefined; });

const later = (requestKey: string) => ({ ...event, metadata: { gatewayRequest: { ...row.request, requestKey } } });
const keys = (shown: { readonly rows: readonly GatewayEvidenceRow[] } | undefined) => shown?.rows.map((item) => item.request.requestKey);
const SETTLED = ["succeeded", "failed", "cancelled", "paused", "waiting", "interrupted"];

// Attempt 1 was followed to its studio.end (paused) and the drawer stays open: a follow that ended is waiting for a push.
function endedAttemptOne() {
  const open = setup("paused", 1);
  open.frame(0, event.kind, event, "41"); open.frame(0, "studio.replayed", {}, "90"); open.frame(0, "studio.end", {}, "99");
  open.host.render();
  expect(open.api.streamRun).toHaveBeenCalledTimes(1); expect(keys(open.host.rows)).toEqual(["http-a"]);
  return open;
}

describe("a continued attempt first observed already settled", () => {
  it.each(SETTLED)("re-follows once from the folded cursor when attempt 2 is first observed %s", (status) => {
    const { host, streams, frame, api } = endedAttemptOne();
    f.runs["run-a"] = { status, attempt: 2 }; host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(2);
    expect(streams[1]!.handlers.lastEventId).toBe("41");
    expect(streams[0]!.handlers.signal!.aborted).toBe(true);
    expect(keys(host.rows)).toEqual(["http-a"]);
    frame(1, event.kind, event, "41"); frame(1, event.kind, later("attempt-2"), "42"); frame(1, "studio.replayed"); host.render();
    expect(keys(host.rows)).toEqual(["http-a", "attempt-2"]);
    frame(1, "studio.end"); host.render(); host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(2);
    expect(api.fork).not.toHaveBeenCalled(); expect(api.run).not.toHaveBeenCalled(); expect(api.resume).not.toHaveBeenCalled();
    host.unmount(); expect(streams[1]!.handlers.signal!.aborted).toBe(true);
  });

  it("coalesces a settled new attempt delivered before the old terminal frame", () => {
    const { host, streams, frame, api } = setup("paused", 1);
    frame(0, event.kind, event, "41"); frame(0, "studio.replayed"); host.render();
    f.runs["run-a"] = { status: "succeeded", attempt: 2 }; host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(1);
    frame(0, "studio.end"); host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(2);
    expect(streams[1]!.handlers.lastEventId).toBe("41");
    frame(1, "studio.replayed"); host.render(); host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(2); expect(keys(host.rows)).toEqual(["http-a"]);
    host.unmount();
  });

  it("re-follows once per newly observed attempt across two settled continuations", () => {
    const { host, streams, frame, api } = endedAttemptOne();
    f.runs["run-a"] = { status: "succeeded", attempt: 2 }; host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(2);
    frame(1, event.kind, later("attempt-2"), "42"); frame(1, "studio.replayed"); frame(1, "studio.end"); host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(2);
    f.runs["run-a"] = { status: "failed", attempt: 3 }; host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(3);
    expect(streams[2]!.handlers.lastEventId).toBe("42");
    expect(streams[1]!.handlers.signal!.aborted).toBe(true);
    frame(2, event.kind, later("attempt-3"), "43"); frame(2, "studio.replayed"); host.render();
    expect(keys(host.rows)).toEqual(["http-a", "attempt-2", "attempt-3"]);
    host.unmount(); expect(streams[2]!.handlers.signal!.aborted).toBe(true);
  });
});

describe("a settled snapshot that was already observed stays inert", () => {
  it("does not re-follow again when the same settled snapshot is observed after the catch-up read", () => {
    const { host, frame, api } = endedAttemptOne();
    f.runs["run-a"] = { status: "succeeded", attempt: 2 }; host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(2);
    // A new record with the same status and attempt, then display updates and the catch-up stream's own terminal frame:
    // each wakes the status effect with a snapshot that equals the last observed one.
    f.runs["run-a"] = { status: "succeeded", attempt: 2 }; host.render();
    frame(1, event.kind, event, "41"); host.render();
    frame(1, "studio.replayed"); host.render();
    frame(1, "studio.end"); host.render();
    f.runs["run-a"] = { status: "succeeded", attempt: 2 }; host.render(); host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(2);
    host.unmount();
  });

  it("does not re-follow on repeated, same-attempt settled or unrelated project updates after the end", () => {
    const { host, frame, api } = endedAttemptOne();
    f.runs["run-a"] = { status: "paused", attempt: 1 }; host.render();
    f.runs["run-a"] = { status: "waiting", attempt: 1 }; host.render();
    f.runs["run-a"] = { status: "succeeded", attempt: 1 }; host.render();
    f.runs["run-a"] = { status: "succeeded", attempt: 1 }; host.render();
    f.runs["run-b"] = { status: "succeeded", attempt: 9 }; host.render();
    frame(0, event.kind, later("late-old"), "200"); host.render(); host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(1); expect(keys(host.rows)).toEqual(["http-a"]);
    host.unmount();
  });

  it.each([false, true])("never auto-retries a terminal studio.error for a settled new attempt (replayed=%s)", (replayed) => {
    const { host, streams, frame, api } = setup("paused", 1);
    frame(0, event.kind, event, "41");
    if (replayed) frame(0, "studio.replayed");
    host.render();
    frame(0, "studio.error", { error: "permanent finalization failure" }); host.render();
    expect(streams[0]!.handlers.signal!.aborted).toBe(true);
    f.runs["run-a"] = { status: "succeeded", attempt: 2 }; host.render(); host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(1);
    expect(keys(host.rows)).toEqual(["http-a"]); expect(host.rows!.failed).toBe(true);
    host.unmount();
  });
});

describe("the executing transition is unchanged", () => {
  it.each(["running", "queued"])("still re-follows once when the same attempt is observed %s after a settled snapshot", (status) => {
    const { host, streams, frame, api } = endedAttemptOne();
    f.runs["run-a"] = { status, attempt: 1 }; host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(2);
    expect(streams[1]!.handlers.lastEventId).toBe("41");
    expect(streams[0]!.handlers.signal!.aborted).toBe(true);
    frame(1, "studio.replayed"); frame(1, "studio.end"); host.render(); host.render();
    f.runs["run-a"] = { status, attempt: 1 }; host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(2); expect(keys(host.rows)).toEqual(["http-a"]);
    host.unmount();
  });
});
