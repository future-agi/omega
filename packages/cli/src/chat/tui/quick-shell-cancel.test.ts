/**
 * T5 unit suite — the cancellable-lane state machine behind "Esc cancels a running `!cmd`".
 *
 * The end-to-end proof (a real spawned process that must be dead after Esc) lives in
 * `turn-cancel.test.ts`; this file pins the invariants that proof cannot see: that the abort is
 * actually delivered, that a cancelled run is DISOWNED so its late settle can never touch the
 * successor, and that the receipt's claim is verified rather than assumed.
 */
import { describe, expect, it } from "vitest";
import {
  createQuickShellCancelRegistry,
  formatQuickShellCancelNote,
  formatQuickShellCancelUnstopped,
  verifyQuickShellCancel,
} from "./quick-shell-cancel.js";

describe("quick-shell cancel registry", () => {
  it("hands each run a signal and aborts it on cancel — the cancel the sandbox turns into a kill", () => {
    const registry = createQuickShellCancelRegistry();
    const ticket = registry.begin("sleep 60");
    expect(ticket.signal.aborted).toBe(false);
    let abortsSeen = 0;
    ticket.signal.addEventListener("abort", () => { abortsSeen += 1; });

    registry.cancelAll();

    expect(ticket.signal.aborted).toBe(true);
    expect(abortsSeen).toBe(1);
  });

  it("DISOWNS a cancelled run, and owns a run started after the cancel", () => {
    const registry = createQuickShellCancelRegistry();
    const cancelled = registry.begin("sleep 60");
    expect(registry.owns(cancelled)).toBe(true);

    registry.cancelAll();

    // The killed run's late `.then/.finally` must post nothing: not its output, not an error, and
    // not the "ready" frame that would clear a SUCCESSOR's busy state.
    expect(registry.owns(cancelled)).toBe(false);
    const successor = registry.begin("echo hi");
    expect(registry.owns(successor)).toBe(true);
    // …and cancelling the successor must not resurrect ownership of the earlier run.
    registry.cancelAll();
    expect(registry.owns(cancelled)).toBe(false);
    expect(registry.owns(successor)).toBe(false);
  });

  it("reports exactly the live command lines, and nothing once a run has ended", () => {
    const registry = createQuickShellCancelRegistry();
    const first = registry.begin("sleep 60");
    const second = registry.begin("pnpm test");
    expect(registry.liveCommands()).toEqual(["sleep 60", "pnpm test"]);

    registry.end(first);
    expect(registry.liveCommands()).toEqual(["pnpm test"]);

    registry.end(second);
    // Esc with nothing running must find no lane to cancel — that is what keeps an idle Esc silent.
    expect(registry.liveCommands()).toEqual([]);
    expect(registry.cancelAll().commands).toEqual([]);
  });

  it("lists each live run with its id and start time, for /processes (f0000)", () => {
    const registry = createQuickShellCancelRegistry();
    const before = Date.now();
    const first = registry.begin("sleep 6");
    const second = registry.begin("pnpm test");
    const runs = registry.liveRuns();
    expect(runs.map((run) => ({ id: run.id, command: run.command }))).toEqual([
      { id: first.id, command: "sleep 6" },
      { id: second.id, command: "pnpm test" }
    ]);
    expect(runs.every((run) => run.startedAt >= before && run.startedAt <= Date.now())).toBe(true);
    registry.end(first);
    expect(registry.liveRuns().map((run) => run.id)).toEqual([second.id]);
  });

  it("abort(id) stops ONE run through its own signal and keeps it owned, so it settles normally", () => {
    const registry = createQuickShellCancelRegistry();
    const target = registry.begin("sleep 60");
    const bystander = registry.begin("pnpm test");

    expect(registry.abort(target.id)).toBe("sleep 60");

    expect(target.signal.aborted).toBe(true);
    expect(bystander.signal.aborted).toBe(false);
    // Not disowned: the run still reports how it ended and still ends the busy period when it settles.
    expect(registry.owns(target)).toBe(true);
    expect(registry.owns(bystander)).toBe(true);
    expect(registry.liveCommands()).toEqual(["sleep 60", "pnpm test"]);
    expect(registry.abort(9999)).toBeUndefined();
  });

  it("exposes the run's real settlement as the evidence a cancel took", async () => {
    const registry = createQuickShellCancelRegistry();
    const ticket = registry.begin("sleep 60");
    let finish: () => void = () => {};
    registry.attach(ticket, new Promise<void>((resolve) => { finish = resolve; }));

    const cancellation = registry.cancelAll();
    let settled = false;
    void cancellation.settled.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled, "settled must not resolve while the process is still running").toBe(false);

    finish();
    await cancellation.settled;
    expect(settled).toBe(true);
  });

  it("a rejected settlement still resolves the cancellation (a failed command is a stopped command)", async () => {
    const registry = createQuickShellCancelRegistry();
    const ticket = registry.begin("false");
    registry.attach(ticket, Promise.reject(new Error("boom")).catch((error: unknown) => { throw error; }));
    await expect(registry.cancelAll().settled).resolves.toBeUndefined();
  });
});

describe("quick-shell cancel receipts", () => {
  it("names the command it stopped and says the output is dropped", () => {
    expect(formatQuickShellCancelNote(["sleep 60"])).toBe(
      "⊘ interrupted — stopped the shell command `sleep 60`; its output is discarded."
    );
  });

  it("counts and lists multiple cancelled commands", () => {
    expect(formatQuickShellCancelNote(["sleep 60", "pnpm test"])).toBe(
      "⊘ interrupted — stopped 2 shell commands (`sleep 60`, `pnpm test`); their output is discarded."
    );
  });

  it("elides a very long command instead of flooding the transcript", () => {
    const note = formatQuickShellCancelNote([`echo ${"x".repeat(200)}`]);
    const shown = /`([^`]*)`/u.exec(note)?.[1] ?? "";
    expect(shown.endsWith("…")).toBe(true);
    expect(shown.length).toBe(60);
    expect(note).not.toContain("x".repeat(61));
  });

  it("the unstopped warning names the command and points at /processes", () => {
    const warning = formatQuickShellCancelUnstopped(["sleep 60"]);
    expect(warning).toContain("`sleep 60`");
    expect(warning).toContain("/processes");
    expect(warning).toMatch(/still running/);
  });
});

describe("verifyQuickShellCancel — the receipt must not outrun the OS", () => {
  const neverWait = (): Promise<void> => new Promise<void>(() => {});

  it("a run that settles on the abort alone needs no kill sweep", async () => {
    let sweeps = 0;
    const verdict = await verifyQuickShellCancel({
      settled: Promise.resolve(),
      hints: ["sleep 60"],
      killTree: async () => { sweeps += 1; },
      wait: neverWait,
    });
    expect(verdict).toEqual({ stopped: true, usedKillTree: false });
    expect(sweeps).toBe(0);
  });

  it("a run that ignores the abort gets the kill-tree backstop, and stopping there counts as stopped", async () => {
    let resolveSettled: () => void = () => {};
    const settled = new Promise<void>((resolve) => { resolveSettled = resolve; });
    const sweptHints: string[][] = [];
    const verdict = await verifyQuickShellCancel({
      settled,
      hints: ["sleep 60"],
      killTree: async (hints) => {
        sweptHints.push([...hints]);
        resolveSettled(); // the sweep is what finally killed it
      },
      // First wait (grace) elapses; the second is only reached if the sweep did not work.
      wait: async () => {},
      graceMs: 1,
      escalationMs: 1,
    });
    expect(sweptHints).toEqual([["sleep 60"]]);
    expect(verdict).toEqual({ stopped: true, usedKillTree: true });
  });

  it("reports stopped:false when the command survives both the abort and the sweep — never a lying receipt", async () => {
    const verdict = await verifyQuickShellCancel({
      settled: new Promise<void>(() => {}), // never settles: the command is still running
      hints: ["sleep 60"],
      killTree: async () => {},
      wait: async () => {},
      graceMs: 1,
      escalationMs: 1,
    });
    expect(verdict).toEqual({ stopped: false, usedKillTree: true });
  });

  it("a throwing kill sweep does not swallow the verdict", async () => {
    const verdict = await verifyQuickShellCancel({
      settled: new Promise<void>(() => {}),
      hints: ["sleep 60"],
      killTree: async () => { throw new Error("ps unavailable"); },
      wait: async () => {},
      graceMs: 1,
      escalationMs: 1,
    });
    expect(verdict.stopped).toBe(false);
  });
});
