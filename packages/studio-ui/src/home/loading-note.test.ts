// Home's loading words (STUDIO-10X §6.2): said only from what the page has seen of the worker, never from a slow read.
import { describe, expect, it } from "vitest";
import { applyDevEvent, initialDevState } from "../drift/dev-state.js";
import { loadingView, READING_AGENTS, WORKER_STARTING } from "./loading-note.js";

const running = initialDevState({
  pid: 41, generation: 1, state: "ready", startedAt: "2026-10-17T10:00:00.000Z", typescript: "strip-types", inspector: null, reload: "restart",
  problem: null, failure: null
});

describe("Home's loading view", () => {
  it("shows nothing for 300 ms, then the skeleton, then one line after 2 s", () => {
    expect(loadingView(running, 0)).toEqual({ skeleton: false, note: undefined });
    expect(loadingView(running, 300)).toEqual({ skeleton: true, note: undefined });
    expect(loadingView(running, 2_000).note).toBeDefined();
  });

  it("a slow read while a worker runs names the read, never a worker starting (the verifier's three-tab case)", () => {
    expect(running).toMatchObject({ reloading: false, problem: undefined });
    expect(loadingView(running, 2_000).note).toEqual({ reason: "reading", text: READING_AGENTS });
    expect(loadingView(running, 30_000).note?.text).not.toContain("worker");
  });

  it("a server that runs its code in-process (no worker) never mentions one", () => {
    expect(loadingView(initialDevState(null), 2_000).note).toEqual({ reason: "reading", text: READING_AGENTS });
  });

  it("says the worker is starting only while the page has seen it starting or reloading", () => {
    const starting = initialDevState({
      pid: null, generation: 0, state: "starting", startedAt: null, typescript: "tsx", inspector: null, reload: "restart", problem: null, failure: null
    });
    expect(loadingView(starting, 2_000).note).toEqual({ reason: "worker-starting", text: WORKER_STARTING });
    const reloading = applyDevEvent(running, { kind: "studio.worker.reloading", at: "2026-10-17T10:01:00.000Z", files: ["a.ts"], inFlight: 0, graceMs: 0 },
      true);
    expect(loadingView(reloading, 2_000).note?.reason).toBe("worker-starting");
    const reloaded = applyDevEvent(reloading, {
      kind: "studio.worker.reloaded", at: "2026-10-17T10:01:01.000Z", reason: "files", generation: 2, pid: 42, fingerprints: {}, changedEntries: []
    }, true);
    expect(loadingView(reloaded, 2_000).note?.reason).toBe("reading");
  });

  it("when no worker runs, says so with the server's reason, never that one is starting", () => {
    const failed = applyDevEvent(running, {
      kind: "studio.worker.failed", at: "2026-10-17T10:02:00.000Z", generation: 1, problem: "omega.studio.json is not valid JSON", failure: "load"
    }, true);
    const note = loadingView(failed, 2_000).note;
    expect(note).toEqual({ reason: "worker-stopped", text: "No project worker is running: omega.studio.json is not valid JSON." });
    expect(note?.text).not.toContain("Starting");
  });
});
