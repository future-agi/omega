import { type DependencyList, type EffectCallback } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RereadStreamOptions, RereadToken } from "../app/reread-admission.js";
import type { StudioStreamHandlers } from "@omega/studio-protocol/client";
import { GatewayEvidenceRows } from "./GatewayEvidence.js";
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
  cursor = 0; values: unknown[] = []; effects: Array<{ deps?: DependencyList; cleanup: ReturnType<EffectCallback> }> = [];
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

describe("gateway evidence display and read lifecycle", () => {
  it.each([true, false, "unknown"] as const)("shows %s as transport wording, never accounting", (dispatched) => {
    const html = renderToStaticMarkup(<GatewayEvidenceRows rows={[{ ...row, request: { ...row.request, evidence: { ...row.request.evidence, dispatched } } }]} />);
    expect(html).toContain(`Provider request attempted: ${dispatched === true ? "yes" : dispatched === false ? "no" : "unknown"}`);
    expect(html).toContain("Gateway request 01ARZ3NDEKTSV4RRFFQ69G5FAV"); expect(html).toContain("Your request id client-demo-a");
    expect(html).not.toMatch(/charge|charged|cost|debit|payment|bill/i);
  });
  it("escapes client text and keeps missing ids independent", () => {
    const html = renderToStaticMarkup(<GatewayEvidenceRows rows={[{ ...row, request: { ...row.request,
      evidence: { dispatched: "unknown", gatewayRequestId: null, clientRequestId: "<script>demo</script>" } } }]} />);
    expect(html).toContain("Gateway request unknown"); expect(html).toContain("&lt;script&gt;"); expect(html).not.toContain("<script>");
    const missingEcho = renderToStaticMarkup(<GatewayEvidenceRows rows={[{ ...row, request: { ...row.request,
      evidence: { ...row.request.evidence, clientRequestId: null } } }]} />);
    expect(missingEcho).toContain("Your request id unknown"); expect(missingEcho).toContain(row.request.evidence.gatewayRequestId!);
  });
  it.each(["studio.error", "studio.end"])("keeps early evidence through %s and a same-target failed replacement", async (terminal) => {
    const { host, streams, frame, api } = setup();
    frame(0, event.kind, event); host.render(); expect(host.rows!.rows).toHaveLength(1);
    frame(0, "studio.replayed"); host.render();
    frame(0, terminal, { error: "cancelled or partial stop" }); streams[0]!.resolve(); await Promise.resolve(); host.render();
    expect(host.rows!.rows).toHaveLength(1);
    f.read.reread();
    streams[1]!.reject(Error("read failed")); await Promise.resolve(); host.render();
    expect(host.rows!.rows).toHaveLength(1);
    expect(api.fork).not.toHaveBeenCalled(); expect(api.run).not.toHaveBeenCalled(); expect(api.resume).not.toHaveBeenCalled();
    expect(api.streamRun).toHaveBeenCalledWith("run-a", expect.objectContaining({ lastEventId: "0", signal: expect.anything() }));
    host.unmount(); expect(streams[1]!.handlers.signal!.aborted).toBe(true);
  });
  it("replays after remount, fences superseded callbacks and hides another target immediately", () => {
    const { host, frame } = setup();
    frame(0, event.kind, event); frame(0, "studio.replayed"); host.render();
    f.read.reread(); frame(0, event.kind, { ...event, metadata: { gatewayRequest: { ...row.request, requestKey: "stale" } } });
    host.render(); expect(host.rows!.rows).toHaveLength(1);
    f.read.token = { ...f.read.token, owner: {}, projectOwner: {}, apiIdentity: {}, target: "run-b" };
    f.read.projection = { state: "loading", retained: undefined }; host.runId = "run-b"; host.render();
    expect(host.rows!.rows).toEqual([]);
    host.unmount(); frame(0, event.kind, event); expect(host.rows!.rows).toEqual([]);
    const fresh = setup(); fresh.frame(0, event.kind, event); fresh.frame(0, "studio.replayed"); fresh.host.render();
    expect(fresh.host.rows!.rows[0]!.request.evidence).toEqual(row.request.evidence); fresh.host.unmount();
  });
  it("EOF is not a synthetic empty replay barrier", async () => {
    const { host, streams, frame } = setup();
    frame(0, event.kind, event); streams[0]!.resolve(); await Promise.resolve(); host.render();
    expect(f.read.projection.state).toBe("error"); expect(host.rows!.rows).toHaveLength(1); host.unmount();
  });
});


describe("gateway evidence terminal and resumed stream custody", () => {
  it.each([false, true])("closes studio.error immediately, retaining evidence (replayed=%s)", (replayed) => {
    const { host, streams, frame, api } = setup();
    frame(0, event.kind, event, "41");
    if (replayed) frame(0, "studio.replayed");
    host.render();
    frame(0, "studio.error", { error: "permanent finalization failure" });
    host.render();
    expect(streams[0]!.handlers.signal!.aborted).toBe(true);
    expect(host.rows!.rows).toHaveLength(1);
    expect(host.rows!.failed).toBe(true);
    frame(0, event.kind, { ...event, metadata: { gatewayRequest: { ...row.request, requestKey: "after-error" } } }, "42");
    f.runs["run-a"] = { status: "running", attempt: 2 };
    host.render(); host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(1);
    expect(host.rows!.rows).toHaveLength(1);
    expect(host.rows!.failed).toBe(true);
    host.unmount();
  });

  it("does not reopen a terminal failure when admission's epoch changes", () => {
    const { host, frame, api } = setup();
    frame(0, event.kind, event); frame(0, "studio.replayed");
    frame(0, "studio.error"); host.render();
    f.read.token = { ...f.read.token, epoch: 2 };
    host.render();
    f.runs["run-a"] = { status: "running", attempt: 2 }; host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(1);
    expect(host.rows!.rows).toHaveLength(1);
    expect(host.rows!.failed).toBe(true);
    host.unmount();
  });

  it("permits a new target and a fresh mount after a terminal failure", () => {
    const { host, frame, api, streams } = setup();
    frame(0, event.kind, event); frame(0, "studio.replayed"); frame(0, "studio.error"); host.render();
    expect(streams[0]!.handlers.signal!.aborted).toBe(true);
    f.read.token = { ...f.read.token, owner: {}, target: "run-b" };
    f.read.projection = { state: "loading", retained: undefined };
    host.runId = "run-b"; host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(2);
    expect(api.streamRun).toHaveBeenLastCalledWith("run-b", expect.objectContaining({ lastEventId: "0" }));
    expect(host.rows!.rows).toEqual([]);
    host.unmount(); expect(streams[1]!.handlers.signal!.aborted).toBe(true);
    const fresh = setup();
    expect(fresh.api.streamRun).toHaveBeenCalledTimes(1);
    fresh.frame(0, event.kind, event); fresh.frame(0, "studio.replayed"); fresh.host.render();
    expect(fresh.host.rows!.rows).toHaveLength(1); expect(fresh.host.rows!.failed).toBe(false);
    fresh.host.unmount();
  });

  it.each(["paused", "waiting", "interrupted"])("re-follows the same %s run from its folded cursor when project status resumes", async (status) => {
    const { host, streams, frame, api } = setup(status);
    frame(0, event.kind, event, "41"); frame(0, "studio.replayed", {}, "90");
    frame(0, "studio.end", {}, "99"); streams[0]!.resolve(); await Promise.resolve(); host.render();
    expect(host.rows!.rows).toHaveLength(1);
    f.runs["run-a"] = { status: "running", attempt: 2 }; host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(2);
    expect(streams[1]!.handlers.lastEventId).toBe("41");
    expect(streams[0]!.handlers.signal!.aborted).toBe(true);
    expect(host.rows!.rows).toHaveLength(1);
    frame(1, event.kind, event, "41");
    frame(1, event.kind, { ...event, metadata: { gatewayRequest: { ...row.request, requestKey: "http-b" } } }, "42");
    frame(1, "studio.replayed"); host.render();
    expect(host.rows!.rows.map((item) => item.request.requestKey)).toEqual(["http-a", "http-b"]);
    expect(host.rows!.rows[1]!.sequence).toBeGreaterThan(host.rows!.rows[0]!.sequence);
    frame(0, event.kind, { ...event, metadata: { gatewayRequest: { ...row.request, requestKey: "late-old" } } }, "200");
    host.render(); host.render();
    expect(host.rows!.rows).toHaveLength(2); expect(api.streamRun).toHaveBeenCalledTimes(2);
    expect(api.fork).not.toHaveBeenCalled(); expect(api.run).not.toHaveBeenCalled(); expect(api.resume).not.toHaveBeenCalled();
    host.unmount(); expect(streams[1]!.handlers.signal!.aborted).toBe(true);
  });

  it("observes a same-attempt waiting-to-running decision and a later queued continuation", () => {
    const { host, streams, frame, api } = setup("waiting");
    frame(0, event.kind, event, "41"); frame(0, "studio.replayed"); frame(0, "studio.end"); host.render();
    f.runs["run-a"] = { status: "running", attempt: 1 }; host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(2);
    frame(1, event.kind, { ...event, metadata: { gatewayRequest: { ...row.request, requestKey: "http-b" } } }, "42");
    frame(1, "studio.replayed");
    f.runs["run-a"] = { status: "paused", attempt: 1 }; host.render();
    frame(1, "studio.end"); host.render();
    f.runs["run-a"] = { status: "queued", attempt: 2 }; host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(3);
    expect(streams[2]!.handlers.lastEventId).toBe("42");
    f.runs["run-a"] = { status: "running", attempt: 2 }; host.render();
    frame(2, "studio.replayed"); host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(3); expect(host.rows!.rows).toHaveLength(2);
    host.unmount(); expect(streams[2]!.handlers.signal!.aborted).toBe(true);
  });

  it("coalesces a project resume delivered before the old terminal frame", () => {
    const { host, streams, frame, api } = setup();
    frame(0, event.kind, event, "41"); frame(0, "studio.replayed"); host.render();
    f.runs["run-a"] = { status: "running", attempt: 2 }; host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(1);
    frame(0, "studio.end"); host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(2);
    expect(streams[1]!.handlers.lastEventId).toBe("41");
    frame(1, "studio.replayed"); host.render(); host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(2);
    host.unmount();
  });

  it("uses attempt changes even when the settled status was coalesced out of the project snapshot", () => {
    const { host, streams, frame, api } = setup("running", 1);
    frame(0, event.kind, event, "41"); frame(0, "studio.replayed"); frame(0, "studio.end"); host.render();
    f.runs["run-a"] = { status: "running", attempt: 1 }; host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(1);
    f.runs["run-a"] = { status: "running", attempt: 2 }; host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(2);
    expect(streams[1]!.handlers.lastEventId).toBe("41");
    host.unmount();
  });

  it("does not reconnect on unrelated, unchanged or settled project updates", () => {
    const { host, frame, api } = setup();
    frame(0, event.kind, event); frame(0, "studio.replayed"); frame(0, "studio.end"); host.render();
    f.runs["run-b"] = { status: "running", attempt: 2 }; host.render();
    f.runs["run-a"] = { status: "paused", attempt: 1 }; host.render();
    // Same-attempt settled status changes only. A different attempt first seen settled is a catch-up reread
    // (gateway-evidence-settled-continuation.test.ts), so the former attempt 2 here would now rightly follow.
    f.runs["run-a"] = { status: "waiting", attempt: 1 }; host.render();
    f.runs["run-a"] = { status: "succeeded", attempt: 1 }; host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(1); expect(host.rows!.rows).toHaveLength(1);
    host.unmount();
  });

  it("owns a rejected replacement after a resumed stream, not only the initial follow", async () => {
    const { host, frame, streams, api } = setup();
    frame(0, event.kind, event, "41"); frame(0, "studio.replayed"); frame(0, "studio.end"); host.render();
    f.runs["run-a"] = { status: "running", attempt: 2 }; host.render();
    expect(api.streamRun).toHaveBeenCalledTimes(2);
    frame(1, "studio.replayed"); host.render();
    f.read.reread();
    expect(streams[1]!.handlers.signal!.aborted).toBe(true);
    expect(streams[2]!.handlers.lastEventId).toBe("0");
    streams[2]!.reject(Error("replacement read failed")); await Promise.resolve(); host.render();
    expect(host.rows!.rows).toHaveLength(1);
    host.unmount(); expect(streams[2]!.handlers.signal!.aborted).toBe(true);
  });
});
