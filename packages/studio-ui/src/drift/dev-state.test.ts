// The page's dev state from worker events: a reload shows "Reloading…" and then moves the code version; only a
// file reload seen live says "Code reloaded" (replayed ones never do, even when React applies them late); a
// crash restart moves the version quietly; a failed load says why, and so does a worker that keeps exiting.
import { describe, expect, it } from "vitest";
import type { StudioDevEvent } from "@omega/studio-protocol/client";
import {
  applyDevEvent, CODE_RELOADED, devFrameReader, devProblemLine, initialDevState, parseDevFrame, reasonPieces, reloadedNotice, type DevState
} from "./dev-state.js";

const at = "2026-10-13T00:00:00.000Z";
const reloaded = (generation: number, reason: "files" | "crash"): StudioDevEvent =>
  ({ kind: "studio.worker.reloaded", at, reason, generation, pid: 100 + generation, fingerprints: {}, changedEntries: [] });

describe("dev state", () => {
  it("starts from the worker info()", () => {
    expect(initialDevState(null)).toEqual({ generation: 0, reloading: false, problem: undefined, notice: undefined, restarts: [], fullHistory: false, unloaded: [] });
    const worker = {
      pid: null, generation: 3, state: "failed", startedAt: null, typescript: "strip-types", inspector: null, reload: "restart", problem: "bad JSON",
      failure: "load"
    } as const;
    expect(initialDevState(worker)).toMatchObject({ generation: 3, reloading: false, problem: "bad JSON" });
  });

  it("reloading, then reloaded: the version moves and a live file reload gets one notice", () => {
    let state = initialDevState(undefined);
    state = applyDevEvent(state, { kind: "studio.worker.reloading", at, files: ["entries/router.ts"], inFlight: 0, graceMs: 10_000 }, true);
    expect(state.reloading).toBe(true);
    state = applyDevEvent(state, reloaded(2, "files"), true);
    expect(state).toMatchObject({ generation: 2, reloading: false, problem: undefined, notice: { id: 2, text: CODE_RELOADED } });
    expect(state.restarts).toMatchObject([{ reason: "files", from: at, to: at }]);
    const crashed = applyDevEvent(state, reloaded(3, "crash"), true);
    expect(crashed).toMatchObject({ generation: 3, notice: { id: 2 } });
    expect(applyDevEvent(initialDevState(undefined), reloaded(2, "files"), false).notice).toBeUndefined();
    const failed = applyDevEvent(state, {
      kind: "studio.worker.failed", at, generation: 4, failure: "load", problem: "omega.studio.json is not valid JSON"
    }, true);
    expect(failed).toMatchObject({ reloading: false, problem: "omega.studio.json is not valid JSON", failure: "load" });
  });

  it("says what comes of the runs that were going when a file changed: stopped at a time, or waited for, until the new worker", () => {
    const change = (inFlight: number, graceMs: number | null) => ({ kind: "studio.worker.reloading", at, files: ["entries/router.ts"], inFlight, graceMs }) as const;
    const from = initialDevState(undefined);
    expect(applyDevEvent(from, change(0, 10_000), true, 5_000).waits).toBeUndefined();
    const cut = applyDevEvent(from, change(2, 10_000), true, 5_000);
    expect(cut.waits).toEqual({ runs: 2, until: 15_000, files: ["entries/router.ts"] });
    // Replayed on connect: the time is the server's.
    expect(applyDevEvent(from, change(2, 10_000), false, 5_000).waits?.until).toBe(Date.parse(at) + 10_000);
    const deferred = applyDevEvent(from, change(1, null), true, 5_000);
    expect(deferred.waits).toEqual({ runs: 1, until: undefined, files: ["entries/router.ts"] });
    expect(applyDevEvent(cut, reloaded(2, "files"), true).waits).toBeUndefined();
    expect(applyDevEvent(deferred, { kind: "studio.worker.failed", at, generation: 2, failure: "load", problem: "no" } as StudioDevEvent, true).waits).toBeUndefined();
  });

  it("never says the code reloaded fine when a changed entry stopped loading: it names the entry", () => {
    expect(reloadedNotice({ fingerprints: { router: "f1" }, changedEntries: [] })).toBe("Code reloaded");
    expect(reloadedNotice({ fingerprints: { router: "f1", "support-tools": "f2" }, changedEntries: ["support-tools"] })).toBe("Code reloaded");
    expect(reloadedNotice({ fingerprints: { router: "f1", "support-tools": null }, changedEntries: ["support-tools"] })).toBe("Code reloaded, but support-tools didn't load");
    expect(reloadedNotice({ fingerprints: { a: null, b: null }, changedEntries: ["a", "b"] })).toBe("Code reloaded, but 2 agents didn't load");
    const broken = applyDevEvent(initialDevState(undefined), { ...reloaded(2, "files"), fingerprints: { "support-tools": null }, changedEntries: ["support-tools"] } as StudioDevEvent, true);
    expect(broken.notice).toEqual({ id: 2, text: "Code reloaded, but support-tools didn't load" });
  });

  it("keeps the entries the newest worker could not load, replayed or live, until a worker loads them", () => {
    const broken = { ...reloaded(2, "files"), fingerprints: { router: "f1", checkout: null }, changedEntries: ["checkout"] } as StudioDevEvent;
    expect(applyDevEvent(initialDevState(undefined), broken, true).unloaded).toEqual(["checkout"]);
    // Replayed on connect: no notice, but the page still knows checkout does not load.
    const replayed = applyDevEvent(initialDevState(undefined), broken, false);
    expect(replayed).toMatchObject({ notice: undefined, unloaded: ["checkout"] });
    // A reload for another file keeps it while it still does not load, and a worker that loads it clears it.
    const still = applyDevEvent(replayed, { ...reloaded(3, "files"), fingerprints: { router: "f2", checkout: null }, changedEntries: ["router"] } as StudioDevEvent, true);
    expect(still.unloaded).toEqual(["checkout"]);
    const fixed = applyDevEvent(still, { ...reloaded(4, "files"), fingerprints: { router: "f2", checkout: "f3" }, changedEntries: ["checkout"] } as StudioDevEvent, true);
    expect(fixed).toMatchObject({ generation: 4, unloaded: [] });
  });

  it("a page that connects after a reload never says 'Code reloaded', though React runs its updates after studio.replayed", () => {
    // Like React: every frame of one read is handled first, and the queued updaters run afterwards.
    const read = devFrameReader();
    const queued: Array<(state: DevState) => DevState> = [];
    const deliver = (event: string, data: unknown) => {
      const next = read({ event, data: JSON.stringify(data) });
      if (next !== undefined) queued.push((current) => applyDevEvent(current, next.event, next.live));
    };
    const settle = (state: DevState) => queued.splice(0).reduce((current, update) => update(current), state);
    deliver("studio.worker.reloading", { kind: "studio.worker.reloading", at, files: ["entries/router.ts"], inFlight: 0, graceMs: 10_000 });
    deliver("studio.worker.reloaded", reloaded(2, "files"));
    deliver("studio.replayed", {});
    let state = settle(initialDevState(undefined));
    expect(state).toMatchObject({ generation: 2, reloading: false, notice: undefined });
    // A save while the page watches does say it.
    deliver("studio.worker.reloading", { kind: "studio.worker.reloading", at, files: ["entries/router.ts"], inFlight: 0, graceMs: 10_000 });
    deliver("studio.worker.reloaded", reloaded(3, "files"));
    state = settle(state);
    expect(state.notice).toEqual({ id: 3, text: CODE_RELOADED });
  });

  it("names why no worker runs: a project that did not load, or workers that kept exiting (and what starts one again)", () => {
    const crashes = "the worker exited on its own 3 times within 30 s, so it was not started again";
    const looped = applyDevEvent(initialDevState(undefined), { kind: "studio.worker.failed", at, generation: 4, failure: "crashes", problem: crashes }, true);
    expect(looped).toMatchObject({ problem: crashes, failure: "crashes" });
    expect(devProblemLine(looped)).toBe("The worker kept exiting, so Studio stopped restarting it. Save a file to start it again.");
    expect(devProblemLine({ failure: "crashes", reload: "off" }))
      .toBe("The worker kept exiting, so Studio stopped restarting it. Restart omega dev to start it again.");
    expect(devProblemLine({ failure: "load", reload: "restart" })).toBe("The project didn't load. Fix it and save; Studio reloads on its own.");
    expect(devProblemLine({ failure: "load", reload: "off" })).toBe("The project didn't load. Fix it and restart omega dev.");
    const opened = initialDevState({
      pid: null, generation: 4, state: "failed", startedAt: null, typescript: "strip-types", inspector: null, reload: "defer", problem: crashes,
      failure: "crashes"
    });
    expect(opened).toMatchObject({ failure: "crashes", reload: "defer", problem: crashes });
    expect(devProblemLine(opened)).not.toContain("didn't load");
    // A new worker clears it.
    expect(applyDevEvent(looped, reloaded(5, "files"), true)).toMatchObject({ problem: undefined, failure: undefined });
  });

  it("reads only worker frames, and splits a reason into text and code", () => {
    expect(parseDevFrame({ event: "studio.replayed", data: "{}" })).toBeUndefined();
    expect(parseDevFrame({ event: "studio.worker.reloaded", data: "not json" })).toBeUndefined();
    expect(parseDevFrame({ event: "studio.worker.reloaded", data: JSON.stringify(reloaded(2, "files")) })).toMatchObject({ generation: 2 });
    expect(reasonPieces("Can't fork: node `fast` no longer exists")).toEqual([
      { code: false, text: "Can't fork: node " }, { code: true, text: "fast" }, { code: false, text: " no longer exists" }
    ]);
  });
});
