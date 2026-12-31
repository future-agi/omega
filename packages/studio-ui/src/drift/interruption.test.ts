// Why a turn was interrupted (STUDIO-10X §6.4 "Interrupted"), from what omega dev said about its worker: a save
// restarted it (your code reloaded), it exited on its own (it crashed), or neither, and then omega dev itself stopped,
// said only when the page heard this omega dev's whole history. Restarts are kept once however often a stream replays
// them, and a stream's first frame says whether its replay is whole.
import { describe, expect, it } from "vitest";
import type { StudioDevEvent } from "@omega/studio-protocol/client";
import { applyDevEvent, initialDevState, replayIsWhole, restartBegan, restartEnded, RESTARTS_KEPT, WORKER_START_MS, type DevState } from "./dev-state.js";
import { filesSavedSince, interruptedLead, interruptedNote, interruption, interruptionCause, interruptionWords } from "./interruption.js";

const t = (seconds: number) => new Date(Date.UTC(2026, 9, 18, 7, 30, seconds)).toISOString();
const reloading = (seconds: number): StudioDevEvent => ({ kind: "studio.worker.reloading", at: t(seconds), files: ["entries/support-tools.ts"], inFlight: 1, graceMs: 10_000 });
const reloaded = (seconds: number, reason: "files" | "crash", generation: number): StudioDevEvent =>
  ({ kind: "studio.worker.reloaded", at: t(seconds), reason, generation, pid: 200 + generation, fingerprints: {}, changedEntries: [] });
const exited = (seconds: number): StudioDevEvent => ({ kind: "studio.worker.exited", at: t(seconds), generation: 1, pid: 201, code: 1, signal: null, inFlight: 1 });
const apply = (state: DevState, ...events: StudioDevEvent[]) => events.reduce((current, event) => applyDevEvent(current, event, true), state);

describe("worker restarts", () => {
  it("keeps each restart from its first sign to its new worker, a save and a crash alike", () => {
    let state = apply(initialDevState(undefined), reloading(0));
    expect(state.restarts).toEqual([{ reason: "files", files: ["entries/support-tools.ts"], from: t(0), to: undefined, withinMs: 10_000 + WORKER_START_MS }]);
    // A second save while the first restart is on its way is the same restart.
    state = apply(state, reloading(3), reloaded(11, "files", 2), exited(20), reloaded(21, "crash", 3));
    expect(state.restarts).toMatchObject([{ reason: "files", from: t(0), to: t(11) }, { reason: "crash", from: t(20), to: t(21) }]);
    // A failed load ends the restart too.
    state = apply(state, reloading(30), { kind: "studio.worker.failed", at: t(31), generation: 4, failure: "load", problem: "bad JSON" });
    expect(state.restarts.at(-1)).toMatchObject({ reason: "files", from: t(30), to: t(31) });
  });

  it("a worker that exits on its own during a save's grace: one new worker ends both", () => {
    const state = apply(initialDevState(undefined), reloading(0), exited(4), reloaded(12, "files", 2));
    expect(state.restarts).toMatchObject([{ reason: "files", from: t(0), to: t(12) }, { reason: "crash", from: t(4), to: t(12) }]);
    // The turn its exit interrupted says so; one interrupted at the save's restart says that.
    expect(interruptionCause(t(4), { ...state, fullHistory: true })).toBe("crash");
    expect(interruptionCause(t(11), { ...state, fullHistory: true })).toBe("crash");
    expect(interruptionCause(t(2), { ...state, fullHistory: true })).toBe("reload");
  });

  it("a stream opened again replays the same restarts: they are kept once", () => {
    const once = apply(initialDevState(undefined), reloading(0), reloaded(11, "files", 2));
    expect(apply(once, reloading(0), reloaded(11, "files", 2)).restarts).toEqual(once.restarts);
    expect(restartEnded([], t(5))).toEqual([]);
    const many = Array.from({ length: RESTARTS_KEPT + 5 }, (_, index) => index).reduce(
      (list, index) => restartEnded(restartBegan(list, "files", t(index * 2), 0), t(index * 2 + 1)), [] as ReturnType<typeof restartBegan>);
    expect(many).toHaveLength(RESTARTS_KEPT);
  });

  it("a replay is whole when it starts at this omega dev's first event, or has nothing to replay", () => {
    expect(replayIsWhole({ id: "1", event: "studio.worker.reloading" })).toBe(true);
    expect(replayIsWhole({ id: undefined, event: "studio.replayed" })).toBe(true);
    expect(replayIsWhole({ id: "17", event: "studio.worker.reloading" })).toBe(false);
  });
});

describe("why a turn was interrupted", () => {
  const saved = apply({ ...initialDevState(undefined), fullHistory: true }, reloading(0), reloaded(11, "files", 2), exited(40), reloaded(41, "crash", 3));

  it("inside a save's restart: your code reloaded (never that omega dev stopped)", () => {
    expect(interruptionCause(t(10), saved)).toBe("reload");
    // While the new worker is still on its way, too.
    const onItsWay = apply({ ...initialDevState(undefined), fullHistory: true }, reloading(0));
    expect(interruptionCause(t(10), onItsWay)).toBe("reload");
    // A restart whose end never came (omega dev was stopped during its grace) is over by its bound: a turn found
    // interrupted when omega dev starts again, minutes later, is omega dev's stop, not that save's.
    expect(interruptionCause(new Date(Date.parse(t(0)) + 10_000 + WORKER_START_MS + 60_000).toISOString(), onItsWay)).toBe("stopped");
  });

  it("a reload names the file that began it, so a file nobody meant as code is found at once", () => {
    const began = (...files: string[]) => apply({ ...initialDevState(undefined), fullHistory: true }, { ...reloading(0), files } as StudioDevEvent);
    expect(interruption(t(10), began("nohup.out"))).toEqual({ cause: "reload", files: ["nohup.out"] });
    expect(interruptionWords(interruption(t(10), began("nohup.out")))).toBe("your code reloaded (nohup.out changed)");
    expect(interruptedLead("reload", ["a.ts", "b.ts"])).toBe("Interrupted: your code reloaded (a.ts and b.ts changed)");
    expect(interruptedNote("reload", ["a.ts", "b.ts", "c.ts"])).toBe("Interrupted: your code reloaded (a.ts and 2 other files changed) during this turn. Every finished step is kept.");
    expect(interruptionWords(interruption(t(10), began()))).toBe("your code reloaded");
    expect(interruptionWords(interruption(t(10), { restarts: [], fullHistory: false }))).toBeUndefined();
  });

  it("under an omega dev that is gone, no record says whether it was stopped or reloaded: the words claim neither alone", () => {
    expect(interruptionWords(interruption(t(10), { restarts: [], fullHistory: true }))).toBe("omega dev stopped or reloaded your code");
  });

  it("inside an exit's restart: the worker exited", () => {
    expect(interruptionCause(t(40), saved)).toBe("crash");
  });

  it("says how the worker ended, and with several runs going that any of them may have ended it", () => {
    const after = (event: Partial<Extract<StudioDevEvent, { kind: "studio.worker.exited" }>>) =>
      interruptionWords(interruption(t(4), apply(initialDevState(undefined), { ...exited(4), ...event } as StudioDevEvent)));
    expect(after({ code: 3 })).toBe("the worker running your code exited with code 3");
    expect(after({ code: null, signal: "SIGKILL", inFlight: 2 })).toBe(
      "the worker running your code exited (SIGKILL) (2 runs were going: any of them may have ended it)");
  });

  it("knows the files that were saved after a turn began, each once", () => {
    const state = apply(saved, reloading(50), { ...reloading(60), files: ["b.ts", "entries/support-tools.ts"] } as StudioDevEvent);
    expect(filesSavedSince(t(20), apply(saved, reloading(50), reloaded(51, "files", 4), { ...reloading(60), files: ["b.ts", "entries/support-tools.ts"] } as StudioDevEvent)))
      .toEqual(["b.ts", "entries/support-tools.ts"]);
    expect(filesSavedSince(t(55), state)).toEqual([]);
    expect(filesSavedSince(undefined, state)).toEqual([]);
  });

  it("outside every restart, with this omega dev's whole history: omega dev stopped; without it, no cause", () => {
    expect(interruptionCause(t(25), saved)).toBe("stopped");
    expect(interruptionCause(t(25), { ...saved, fullHistory: false })).toBeUndefined();
    expect(interruptionCause(t(10), { ...saved, fullHistory: false })).toBe("reload");
    expect(interruptionCause(undefined, saved)).toBeUndefined();
    expect(interruptionCause("not a time", saved)).toBeUndefined();
  });

  it("in words", () => {
    expect(interruptedLead("reload")).toBe("Interrupted: your code reloaded");
    expect(interruptedLead("crash")).toBe("Interrupted: the worker running your code exited");
    expect(interruptedLead("stopped")).toBe("Interrupted: omega dev stopped or reloaded your code");
    expect(interruptedLead(undefined)).toBe("Interrupted");
    expect(interruptedNote("reload")).toBe("Interrupted: your code reloaded during this turn. Every finished step is kept.");
    expect(interruptedNote(undefined)).toBe("Interrupted during this turn. Every finished step is kept.");
  });
});
