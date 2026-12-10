import { describe, expect, it } from "vitest";
import {
  SLASH_CANCEL_GRACE_MS,
  createSlashDispatchRegistry,
  formatSlashCancelNote,
  formatSlashLateResult,
  isSlashStopRejection,
  settleSlashCancel,
  slashCommandToken,
} from "./slash-cancel.js";

const never = new Promise<never>(() => {});
const instantWait = (): Promise<void> => Promise.resolve();

describe("slash dispatch registry", () => {
  it("hands each dispatch its own signal and names it by its command token", () => {
    const registry = createSlashDispatchRegistry();
    const a = registry.begin("/compact --keep 2", { holdsHud: true });
    const b = registry.begin("/cost", { holdsHud: false });
    expect(a.command).toBe("/compact");
    expect(b.command).toBe("/cost");
    expect(a.signal).not.toBe(b.signal);
    expect(registry.live().map((ticket) => ticket.id)).toEqual([a.id, b.id]);
  });

  it("cancelAll aborts and DISOWNS every live dispatch, and reports whether one held the HUD", () => {
    const registry = createSlashDispatchRegistry();
    const a = registry.begin("/delegate coder fix it", { holdsHud: true });
    const b = registry.begin("/status", { holdsHud: false });
    const cancelled = registry.cancelAll();
    expect(cancelled?.tickets.map((ticket) => ticket.command)).toEqual(["/delegate", "/status"]);
    expect(cancelled?.releasedHud).toBe(true);
    expect(a.signal.aborted).toBe(true);
    expect(b.signal.aborted).toBe(true);
    expect(registry.owns(a)).toBe(false);
    expect(registry.owns(b)).toBe(false);
    expect(registry.live()).toEqual([]);
    expect(registry.cancelAll()).toBeUndefined(); // nothing left to stop
  });

  it("disowns BEFORE aborting, so a synchronous abort listener already sees itself disowned", () => {
    const registry = createSlashDispatchRegistry();
    const ticket = registry.begin("/plan ship it", { holdsHud: true });
    let ownedDuringAbort: boolean | undefined;
    ticket.signal.addEventListener("abort", () => { ownedDuringAbort = registry.owns(ticket); });
    registry.cancelAll();
    expect(ownedDuringAbort).toBe(false);
  });

  it("holdsHud ignores the asking dispatch and dispatches that never claimed the HUD", () => {
    const registry = createSlashDispatchRegistry();
    const slow = registry.begin("/delegate researcher audit", { holdsHud: true });
    const quick = registry.begin("/cost", { holdsHud: true });
    const midTurn = registry.begin("/status", { holdsHud: false });
    expect(registry.holdsHud(quick)).toBe(true); // the slow one still runs
    registry.end(slow);
    expect(registry.holdsHud(quick)).toBe(false);
    expect(registry.holdsHud()).toBe(true);
    registry.end(quick);
    expect(registry.holdsHud()).toBe(false);
    void midTurn;
  });

  it("keeps a cancelled dispatch's settlement for the verification until it ends", () => {
    const registry = createSlashDispatchRegistry();
    const ticket = registry.begin("/doctor", { holdsHud: true });
    const settlement = Promise.resolve("done");
    registry.attach(ticket, settlement);
    registry.cancelAll();
    expect(registry.settlementOf(ticket)).toBe(settlement);
    registry.end(ticket);
    expect(registry.settlementOf(ticket)).toBeUndefined();
  });
});

describe("settleSlashCancel — the receipt says what really happened", () => {
  const stoppedSignal = (): AbortSignal => {
    const controller = new AbortController();
    controller.abort();
    return controller.signal;
  };

  it("a dispatch that REJECTS with the stop is `stopped`", async () => {
    const signal = stoppedSignal();
    await expect(settleSlashCancel({ settled: Promise.reject(signal.reason), signal, wait: () => never }))
      .resolves.toEqual({ outcome: "stopped" });
    const wrapped = Object.assign(new Error("run failed"), { cause: new DOMException("aborted", "AbortError") });
    await expect(settleSlashCancel({ settled: Promise.reject(wrapped), signal, wait: () => never }))
      .resolves.toEqual({ outcome: "stopped" });
  });

  it("a dispatch that rejects for ANOTHER reason just after the stop shows that failure, not 'stopped'", async () => {
    const signal = stoppedSignal();
    const error = Object.assign(new Error("getaddrinfo ENOTFOUND registry.example"), { code: "ENOTFOUND" });
    await expect(settleSlashCancel({ settled: Promise.reject(error), signal, wait: () => never }))
      .resolves.toEqual({ outcome: "failed", error });
  });

  it("a dispatch that resolves anyway is `finished` (its own output speaks)", async () => {
    await expect(settleSlashCancel({ settled: Promise.resolve(undefined), signal: stoppedSignal(), wait: () => never }))
      .resolves.toEqual({ outcome: "finished" });
  });

  it("a dispatch that ignores the stop past the grace is `detached`", async () => {
    await expect(settleSlashCancel({ settled: never, signal: stoppedSignal(), wait: instantWait }))
      .resolves.toEqual({ outcome: "detached" });
  });

  it("waits the configured grace, defaulting to under a second", async () => {
    const waited: number[] = [];
    await settleSlashCancel({ settled: never, signal: stoppedSignal(), wait: async (ms) => { waited.push(ms); } });
    expect(waited).toEqual([SLASH_CANCEL_GRACE_MS]);
    expect(SLASH_CANCEL_GRACE_MS).toBeLessThan(1_000);
  });
});

describe("isSlashStopRejection", () => {
  it("recognises the stop in every shape it arrives in, and nothing else", () => {
    const controller = new AbortController();
    controller.abort();
    const { signal } = controller;
    expect(isSlashStopRejection(signal.reason, signal)).toBe(true);
    expect(isSlashStopRejection(Object.assign(new Error("x"), { name: "SlashQuestionCancelled" }), signal)).toBe(true);
    expect(isSlashStopRejection(Object.assign(new Error("x"), { code: "UND_ERR_ABORTED" }), signal)).toBe(true);
    expect(isSlashStopRejection(new Error("bad config: missing key"), signal)).toBe(false);
    expect(isSlashStopRejection("a string", signal)).toBe(false);
  });
});

describe("slash cancel copy", () => {
  it("names the command and never claims a stop the verification did not see", () => {
    expect(formatSlashCancelNote("/compact", "stopped")).toBe("⊘ interrupted — stopped /compact.");
    expect(formatSlashCancelNote("/mcp", "detached")).toBe("⊘ stopped waiting for /mcp — it may still finish in the background.");
    expect(formatSlashCancelNote("/plan", "finished")).toBeUndefined();
    expect(formatSlashCancelNote("/mcp", "failed")).toBeUndefined(); // the real failure card speaks
  });

  it("keeps the whole dispatched line on the ticket for the failure card", () => {
    expect(createSlashDispatchRegistry().begin("/mcp add docs --url x", { holdsHud: true }).line).toBe("/mcp add docs --url x");
  });

  it("labels a late result by whether the user had stopped waiting for it", () => {
    expect(formatSlashLateResult("/doctor", "all green", true)).toBe("↳ /doctor finished in the background after you stopped waiting:\nall green");
    expect(formatSlashLateResult("/plan", "plan aborted · 1 ran", false)).toBe("↳ /plan ended after the stop:\nplan aborted · 1 ran");
    expect(formatSlashLateResult("/doctor", "  ", true)).toBe("↳ /doctor finished in the background after you stopped waiting.");
  });

  it("slashCommandToken takes the verb", () => {
    expect(slashCommandToken("  /task-tree run build a parser  ")).toBe("/task-tree");
  });
});
