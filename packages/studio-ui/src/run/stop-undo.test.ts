import { StudioClientError, type StudioProjectState, type StudioRunControlAnswer } from "@omega/studio-protocol/client";
import { describe, expect, it, vi } from "vitest";

const native = { kind: "bridge", framework: "langgraph", state: "native", runnable: true };
const projectOf = (run: unknown) => ({ runs: run === undefined ? {} : { run_1: run }, threads: {}, interrupts: {} }) as unknown as StudioProjectState;

describe("Stop and undo", () => {
  it("offers Stop and undo only for a runnable native LangGraph entry's queued or first-attempt run", async () => {
    const m = await import("./stop-undo.js");
    const takes = (entry: unknown) => m.takesStopAndUndo(entry as never);
    expect(takes(native)).toBe(true);
    for (const over of [{ state: "save" }, { state: "replay" }, { framework: "crewai" }, { kind: "omega-agent" }, { runnable: false }]) {
      expect(takes({ ...native, ...over })).toBe(false);
    }
    expect(takes(Object.create(native))).toBe(false);
    expect(takes(undefined)).toBe(false);
    expect(m.runUndoable(projectOf({ status: "queued", attempt: 1 }), "run_1")).toBe(true);
    expect(m.runUndoable(projectOf({ status: "running", attempt: 1 }), "run_1")).toBe(true);
    for (const run of [{ status: "running", attempt: 2 }, { status: "waiting", attempt: 1 }, { status: "paused", attempt: 1 }, { status: "succeeded", attempt: 1 }]) {
      expect(m.runUndoable(projectOf(run), "run_1")).toBe(false);
    }
    expect(m.runUndoable(projectOf(undefined), "run_1")).toBe(false);
    expect(m.runUndoable(projectOf({ status: "running", attempt: 1 }), undefined)).toBe(false);
  });

  it("cancels with rollback and says each refusal in plain words", async () => {
    const m = await import("./stop-undo.js");
    const view = { id: "run_1" } as StudioRunControlAnswer;
    const cancel = vi.fn(async () => view);
    await expect(m.cancelWithUndo({ cancel }, "run_1")).resolves.toBe(view);
    expect(cancel).toHaveBeenCalledWith("run_1", "rollback");
    const refused = (details: Record<string, unknown>) => m.cancelWithUndo({ cancel: async () => { throw new StudioClientError(409, "run_not_cancellable", "raw", details); } }, "run_1").then(() => "ok", (e: Error) => e.message);
    expect(await refused({ rolledBack: "unknown" })).toBe("The turn stopped, but the agent didn't confirm the undo, so the turn is kept as stopped.");
    expect(await refused({ rolledBack: false })).toBe("The turn stopped but couldn't be undone, so it is kept as stopped.");
    expect(await refused({ refusal: "bridge_rollback_not_executing" })).toBe("raw"); // rsi: the server's own words, verbatim
    expect(await refused({ status: "succeeded" })).toBe("This turn already ended, so there is nothing to undo.");
    expect(await refused({})).toBe("raw");
  });

  it("two confirms send one rollback", async () => {
    const m = await import("./stop-undo.js");
    let release: () => void = () => undefined;
    const cancel = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const turn = { busy: { current: false }, cancel, stillHere: () => true, leave: vi.fn(), fail: vi.fn() };
    const first = m.undoTurn(turn);
    await m.undoTurn(turn);
    expect(cancel).toHaveBeenCalledTimes(1);
    release();
    await first;
    expect(turn.leave).toHaveBeenCalledTimes(1);
    const third = m.undoTurn(turn);
    expect(cancel).toHaveBeenCalledTimes(2);
    release();
    await third;
  });

  it("a late undo answer after the person moved to another thread does not navigate or show its error", async () => {
    const m = await import("./stop-undo.js");
    const here = { current: true };
    const done = { busy: { current: false }, cancel: async () => undefined, stillHere: () => here.current, leave: vi.fn(), fail: vi.fn() };
    here.current = false;
    await m.undoTurn(done);
    expect(done.leave).not.toHaveBeenCalled();
    const refused = { busy: { current: false }, cancel: async () => { throw new Error("late"); }, stillHere: () => here.current, leave: vi.fn(), fail: vi.fn() };
    await m.undoTurn(refused);
    expect(refused.fail).not.toHaveBeenCalled();
    here.current = true;
    await m.undoTurn(refused);
    expect(refused.fail).toHaveBeenCalledWith("late");
    await m.undoTurn(done);
    expect(done.leave).toHaveBeenCalledTimes(1);
  });
});
