import { describe, expect, it } from "vitest";
import {
  clampRunActivityText,
  createChatRunActivityLedger,
  summarizeRunActivity,
} from "./run-activity-ledger.js";

function clock(): { now: () => number; advance: (ms: number) => void } {
  let t = 1_700_000_000_000;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

describe("X-6 (b) chat run-activity ledger — the per-run accumulator, offered to the model", () => {
  it("is LIVE MID-TURN: a tool that already settled is visible before the turn ends", () => {
    const ledger = createChatRunActivityLedger();
    ledger.beginTurn(1, "find the weather in Delhi");
    ledger.recordToolStart("c1", "web_search");
    ledger.recordToolResult({ id: "c1", name: "web_search", ok: true, elapsedMs: 900 });
    ledger.recordToolStart("c2", "web_fetch");

    // This is the snapshot `harness_status` would return if the model asked "what are you doing?"
    // while `web_fetch` is still outstanding.
    const snap = ledger.snapshot();
    expect(snap.current?.state).toBe("running");
    expect(snap.current?.turn).toBe(1);
    expect(snap.current?.toolsStarted).toBe(2);
    expect(snap.current?.toolsSettled).toBe(1);
    expect(snap.current?.tools).toEqual([{ name: "web_search", ok: true, elapsedMs: 900 }]);
    expect(snap.inFlightTools).toEqual(["web_fetch"]);
    expect(summarizeRunActivity(snap)).toContain("waiting on web_fetch");
  });

  it("SURVIVES THE TURN: the follow-up 'status?' still sees what the previous turn ran and how it failed", () => {
    const ledger = createChatRunActivityLedger();
    ledger.beginTurn(1, "what's the weather");
    ledger.recordToolStart("c1", "web_fetch");
    ledger.recordToolResult({ id: "c1", name: "web_fetch", ok: false, error: "fetch failed: ETIMEDOUT" });
    ledger.settleTurn({ state: "failed", error: "Error: turn aborted" });

    ledger.beginTurn(2, "status");
    const snap = ledger.snapshot();
    expect(snap.current?.turn).toBe(2);
    expect(snap.recentTurns).toHaveLength(1);
    expect(snap.recentTurns[0]).toMatchObject({
      turn: 1,
      state: "failed",
      toolsFailed: 1,
      error: "Error: turn aborted",
    });
    expect(snap.recentTurns[0]?.tools[0]).toMatchObject({ name: "web_fetch", ok: false });
    expect(snap.lastError).toBe("Error: turn aborted");
  });

  it("NEVER LIES: an interrupted turn reports interrupted, not running", () => {
    const time = clock();
    const ledger = createChatRunActivityLedger({ now: time.now });
    ledger.beginTurn(1, "long society run");
    ledger.recordToolStart("c1", "run_task_tree");
    time.advance(5_000);
    ledger.settleTurn({ state: "interrupted" });

    const snap = ledger.snapshot();
    expect(snap.current?.state).toBe("interrupted");
    expect(snap.current?.durationMs).toBe(5_000);
    expect(snap.inFlightTools).toEqual([]);
    expect(summarizeRunActivity(snap)).toContain("No turn is running");
  });

  it("a superseded turn is closed as interrupted rather than dropped", () => {
    const ledger = createChatRunActivityLedger();
    ledger.beginTurn(1, "first");
    ledger.recordToolStart("c1", "shell");
    ledger.beginTurn(2, "second");

    const snap = ledger.snapshot();
    expect(snap.turnsStarted).toBe(2);
    expect(snap.recentTurns[0]).toMatchObject({ turn: 1, state: "interrupted" });
    expect(snap.inFlightTools).toEqual([]);
  });

  it("bounds retained detail without under-reporting the counts", () => {
    const ledger = createChatRunActivityLedger({ maxTurns: 2, maxToolsPerTurn: 2 });
    ledger.beginTurn(1, "many tools");
    for (let i = 0; i < 5; i += 1) {
      ledger.recordToolStart(`c${i}`, `tool_${i}`);
      ledger.recordToolResult({ id: `c${i}`, name: `tool_${i}`, ok: true });
    }
    const current = ledger.snapshot().current;
    expect(current?.toolsStarted).toBe(5);
    expect(current?.toolsSettled).toBe(5);
    expect(current?.tools).toHaveLength(2);
    expect(current?.droppedToolRecords).toBe(3);

    for (let turn = 2; turn <= 5; turn += 1) {
      ledger.beginTurn(turn, `turn ${turn}`);
      ledger.settleTurn({ state: "settled" });
    }
    expect(ledger.snapshot().recentTurns).toHaveLength(2);
  });

  it("redacts and clamps model-facing text", () => {
    const ledger = createChatRunActivityLedger();
    ledger.beginTurn(1, `use this key sk-${"a".repeat(40)} please`);
    ledger.recordToolStart("c1", "shell");
    ledger.recordToolResult({ id: "c1", name: "shell", ok: false, error: `denied for sk-${"b".repeat(40)}` });
    const snap = ledger.snapshot();
    expect(snap.current?.request).not.toContain("aaaaaaaaaa");
    expect(snap.current?.tools[0]?.error).not.toContain("bbbbbbbbbb");
    expect(clampRunActivityText("a".repeat(500))).toHaveLength(160);
  });

  it("an empty session says so instead of implying work happened", () => {
    const snap = createChatRunActivityLedger().snapshot();
    expect(snap.turnsStarted).toBe(0);
    expect(snap.current).toBeUndefined();
    expect(summarizeRunActivity(snap)).toContain("No turn has run in this session yet");
  });

  it("counts a team member's tool call whose start was never observed, and names the lane", () => {
    const ledger = createChatRunActivityLedger();
    ledger.beginTurn(1, "research three vendors");
    // Society/team member lanes report RESULTS only — there is no start event to observe.
    ledger.recordToolResult({ id: "m1-web_search", name: "web_search", ok: true, via: "team: researcher" });
    ledger.recordToolResult({ id: "m2-read_file", name: "read_file", ok: false, error: "ENOENT", via: "team: analyst" });

    const snap = ledger.snapshot();
    expect(snap.toolCallsStarted).toBe(2);
    expect(snap.toolCallsSettled).toBe(2);
    expect(snap.toolCallsFailed).toBe(1);
    expect(snap.current?.tools.map((tool) => tool.via)).toEqual(["team: researcher", "team: analyst"]);
    expect(snap.inFlightTools).toEqual([]);
  });

  it("does not double-count a main-path call that reported both start and result", () => {
    const ledger = createChatRunActivityLedger();
    ledger.beginTurn(1, "one tool");
    ledger.recordToolStart("c1", "shell");
    ledger.recordToolResult({ id: "c1", name: "shell", ok: true });
    const snap = ledger.snapshot();
    expect(snap.toolCallsStarted).toBe(1);
    expect(snap.toolCallsSettled).toBe(1);
  });

  it("records a failure cause even when the tool reported none", () => {
    const ledger = createChatRunActivityLedger();
    ledger.beginTurn(1, "do a thing");
    ledger.recordToolStart("c1", "browser_click");
    ledger.recordToolResult({ id: "c1", name: "browser_click", ok: false });
    expect(ledger.snapshot().lastError).toBe("browser_click: failed with no reported cause");
  });
});
