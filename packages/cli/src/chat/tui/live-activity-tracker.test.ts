import { describe, expect, it } from "vitest";
import {
  createLiveActivityTracker,
  createToolHearing,
  SETTLE_REPORT_MIN_MS,
} from "./live-activity-tracker.js";
import { formatTurnSettle } from "./live-activity.js";

const T0 = 1_700_000_000_000;

describe("what running tools let hear", () => {
  const S = 1_000;
  const shell = (id: string, state: "running" | "ok" = "running") =>
    ({ id, name: "shell", state, detail: `sh ${id}.sh` }) as const;

  it("knows since when a command runs, its last line with words, and when it falls silent", () => {
    const h = createToolHearing();
    h.tool(shell("a"), T0);
    expect(h.heard(["a"], T0 + 19 * S)).toEqual({ since: T0 });
    expect(h.heard(["a"], T0 + 20 * S)).toEqual({ since: T0, quiet: "no output for 20s" });
    h.printed("a", ["one", "\u001b[32m  two  \u001b[0m", "   "], T0 + 25 * S);
    h.tool(shell("a"), T0 + 26 * S); // told again: it began when it began
    expect(h.heard(["a"], T0 + 30 * S)).toEqual({ since: T0, line: "two" });
    expect(h.heard(["a"], T0 + 65 * S)).toEqual({
      since: T0,
      line: "two",
      quiet: "no output for 40s",
    });
    h.tool(shell("a", "ok"), T0 + 66 * S);
    expect(h.heard(["a"], T0 + 67 * S)).toBeUndefined();
  });

  it("does not count the time in which something else was waited for", () => {
    const h = createToolHearing();
    h.tool(shell("a"), T0);
    h.excuse(T0 + 30 * S);
    expect(h.heard(["a"], T0 + 49 * S)?.quiet).toBeUndefined();
    expect(h.heard(["a"], T0 + 52 * S)?.quiet).toBe("no output for 22s");
  });

  it("calls several silent only when all of them are, and says no line of one as if it were of all", () => {
    const h = createToolHearing();
    h.tool(shell("a"), T0);
    h.tool(shell("b"), T0);
    h.printed("b", ["ready"], T0 + 10 * S);
    expect(h.heard(["a", "b"], T0 + 25 * S)).toEqual({});
    expect(h.heard(["a", "b"], T0 + 40 * S)).toEqual({ quiet: "no output for 30s" });
  });

  it("says of a page and a search that no answer comes, and nothing of a tool that nobody hears", () => {
    const h = createToolHearing();
    const page = { name: "web_fetch", state: "running", detail: "https://shop.example" } as const;
    h.tool({ id: "p", ...page }, T0);
    h.tool({ id: "s", name: "web_search", state: "running", detail: "rent" }, T0);
    h.tool({ id: "x", name: "shop_get_order", state: "running" }, T0);
    expect(h.heard(["p"], T0 + 45 * S)).toEqual({ quiet: "no answer for 45s" });
    expect(h.heard(["s"], T0 + 45 * S)).toEqual({ quiet: "no answer for 45s" });
    expect(h.heard(["x"], T0 + 45 * S)).toEqual({});
    expect(h.heard(["p", "x"], T0 + 45 * S)).toEqual({});
  });
});

describe("a tool of which nobody hears how far it is", () => {
  it.each([
    "shell_output",
    "shell_kill",
    "wait_for_team",
    "python_session",
    "run_orchestration_script",
    "run_task_tree",
    "browser_wait",
    "computer_wait",
    "load_skill",
    "wide_research",
    "view_image",
    "extract_pdf",
    "recall",
    "shop_get_order",
    "society:web_fetch",
    "society:shell",
])("%s is not called silent", (name) => {
    const h = createToolHearing();
    h.tool({ id: "x", name, state: "running", detail: "42" }, T0);
    expect(h.heard(["x"], T0 + 45_000)?.quiet).toBeUndefined();
  });
});

describe("live activity tracker", () => {
  it("starts a period on the rising busy edge and measures silence from the last real event", () => {
    const t = createLiveActivityTracker(T0);
    expect(t.status({ busy: true, statusLabel: "thinking" }, T0 + 100)).toBeUndefined();
    expect(t.snapshot()).toMatchObject({
      busy: true,
      busySince: T0 + 100,
      lastDataAt: T0 + 100,
      outputChars: 0,
    });
    t.delta("Hello", T0 + 2_000);
    t.delta("", T0 + 9_000); // an empty delta proves nothing
    expect(t.snapshot()).toMatchObject({ lastDataAt: T0 + 2_000, outputChars: 5 });
    t.status({ statusLabel: "verifying answer grounding" }, T0 + 3_000);
    expect(t.snapshot()).toMatchObject({ lastDataAt: T0 + 3_000, labelSince: T0 + 3_000 });
    t.status({ statusLabel: "verifying answer grounding" }, T0 + 5_000); // same label: no news
    expect(t.snapshot().labelSince).toBe(T0 + 3_000);
  });

  it("counts reasoning once, even as the controller's 4,000-character window slides", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true }, T0);
    const first = "a".repeat(3_990) + "0123456789";
    t.thinking(first, T0 + 1);
    const slid = first.slice(30) + "x".repeat(30);
    t.thinking(slid, T0 + 2);
    t.thinking(slid, T0 + 3); // a repeat adds nothing
    expect(t.snapshot()).toMatchObject({ outputChars: 4_030, lastDataAt: T0 + 2 });
  });

  it("settles as done with the tools it ran and the output it streamed", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true, statusLabel: "thinking" }, T0);
    t.tool({ id: "a", state: "running" }, T0 + 10);
    t.tool({ id: "a", state: "ok" }, T0 + 20);
    t.tool({ id: "b", state: "running" }, T0 + 30);
    t.tool({ id: "b", state: "failed" }, T0 + 40);
    t.delta("x".repeat(400), T0 + 50);
    expect(t.status({ busy: false, statusLabel: "ready" }, T0 + 12_000)).toEqual({
      outcome: "done",
      elapsedMs: 12_000,
      tools: 2,
      outputChars: 400,
    });
  });

  it("says how many steps did not run and how many failed, like the row in the chat", () => {
    const settled = (...outputs: readonly (string | undefined)[]) => {
      const t = createLiveActivityTracker(T0);
      t.status({ busy: true, statusLabel: "thinking" }, T0);
      outputs.forEach((output, at) => {
        const tool = { id: `t${at}`, name: "shell", detail: `sh ${at}.sh` } as const;
        t.tool({ ...tool, state: "running", call: `c${at}` }, T0 + 10);
        for (let times = 0; times < 2; times += 1)
          t.tool(output === undefined ? { ...tool, state: "ok", output: "ok" } : { ...tool, state: "failed", output }, T0 + 20);
      });
      return t.status({ busy: false, statusLabel: "ready" }, T0 + 12_000)!;
    };
    const no = "Not run: you said no. [TUI-TOOL-002]";
    const leftOut = "Not run: because of your no to cart.js. [TUI-TOOL-005]";
    expect(settled(no, leftOut, "Error: no", undefined, leftOut).leftOpen).toBe("3 not run, 1 failed");
    expect(formatTurnSettle(settled(no, leftOut, undefined))).toBe("✓ done in 12s · 3 tools · 2 not run");
    // The controls: every step ran.
    expect(settled("Error: no", undefined)).not.toHaveProperty("leftOpen");
    expect(settled(undefined)).not.toHaveProperty("leftOpen");
  });

  it("a call held on its approval card is still open, and a no to it counts as not run", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true, statusLabel: "thinking" }, T0);
    const tool = { id: "d", name: "file_delete", detail: "notes.txt" } as const;
    t.tool({ ...tool, state: "queued" }, T0 + 10);
    t.tool({ ...tool, state: "awaiting-approval" }, T0 + 20);
    t.tool({ ...tool, state: "failed", output: "Not run: you said no. [TUI-TOOL-002]" }, T0 + 30);
    expect(t.status({ busy: false, statusLabel: "ready" }, T0 + 12_000)?.leftOpen).toBe("1 not run");
  });

  it("settles as interrupted on the interrupted label", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true, statusLabel: "thinking" }, T0);
    expect(t.status({ busy: false, statusLabel: "interrupted" }, T0 + 9_000)).toMatchObject({
      outcome: "interrupted",
      elapsedMs: 9_000,
    });
  });

  it("settles as failed with the reason the controller posted, even when the frame says ready", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true, statusLabel: "thinking" }, T0);
    t.message(
      "system",
      "Message failed: the provider rate limited this request.\n[TUI-TURN-001]",
      T0 + 3_000,
    );
    expect(t.status({ busy: false, statusLabel: "ready" }, T0 + 4_000)).toEqual({
      outcome: "failed",
      elapsedMs: 4_000,
      tools: 0,
      outputChars: 0,
      reason: "the provider rate limited this request",
    });
    // The next period starts clean.
    t.status({ busy: true, statusLabel: "thinking" }, T0 + 5_000);
    t.delta("ok", T0 + 5_100);
    expect(t.status({ busy: false, statusLabel: "ready" }, T0 + 8_000)).toMatchObject({
      outcome: "done",
    });
  });

  it("names what the last message says failed, not the technical cause behind it", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true, statusLabel: "thinking" }, T0);
    const cause =
      "Message failed: the AI provider rejected the current credential.\n[TUI-TURN-001]";
    t.message("system", cause, T0 + 1_000);
    t.message("system", "Your Claude sign-in has ended.", T0 + 1_001, "Claude sign-in ended");
    expect(t.status({ busy: false, statusLabel: "ready" }, T0 + 2_000)).toMatchObject({
      outcome: "failed",
      reason: "Claude sign-in ended",
    });
  });

  it("a failure notice followed by more work (a failover re-run) does not decide the outcome", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true, statusLabel: "thinking" }, T0);
    t.message(
      "system",
      "Message failed: the provider rate limited this request.\n[TUI-TURN-001]",
      T0 + 1_000,
    );
    t.message(
      "system",
      "⇄ failover — gpt-5 was rate limited; switched to claude-opus-4-8, re-running this turn",
      T0 + 1_100,
    );
    t.delta("answer", T0 + 2_000);
    expect(t.status({ busy: false, statusLabel: "ready" }, T0 + 3_000)).toMatchObject({
      outcome: "done",
    });
  });

  it("keeps the newest reasoning summary for the stale-label check", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true }, T0);
    t.thinking("**Reading the loader**", T0 + 1);
    t.thinking("**Reading the loader**\n**Checking the env**", T0 + 2);
    expect(t.snapshot().reasoningLabel).toBe("Checking the env");
    t.status({ busy: false }, T0 + 3);
    t.status({ busy: true }, T0 + 4);
    expect(t.snapshot().reasoningLabel).toBeUndefined();
  });

  it("a failed or error frame is a failure without a reason", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true }, T0);
    expect(t.status({ busy: false, statusLabel: "failed" }, T0 + 1)).toMatchObject({
      outcome: "failed",
    });
    expect(t.status({ busy: false }, T0 + 2)).toBeUndefined(); // no second edge
  });

  it("stays quiet for session start-up and for a blink-fast command", () => {
    const boot = createLiveActivityTracker(T0);
    boot.status({ busy: true, statusLabel: "starting" }, T0);
    expect(boot.status({ busy: false, statusLabel: "ready" }, T0 + 5_000)).toBeUndefined();
    boot.status({ busy: true, statusLabel: "compacting context" }, T0 + 6_000);
    expect(boot.status({ busy: false, statusLabel: "ready" }, T0 + 16_000)).toBeUndefined();
    const quick = createLiveActivityTracker(T0);
    quick.status({ busy: true, statusLabel: "running /status" }, T0);
    expect(
      quick.status({ busy: false, statusLabel: "ready" }, T0 + SETTLE_REPORT_MIN_MS - 1),
    ).toBeUndefined();
    quick.status({ busy: true, statusLabel: "running /plan" }, T0 + 10_000);
    expect(
      quick.status({ busy: false, statusLabel: "ready" }, T0 + 10_000 + SETTLE_REPORT_MIN_MS),
    ).toMatchObject({ outcome: "done" });
  });

  it("a shell line that ran and failed says so, however quick it was", () => {
    const t = createLiveActivityTracker(T0);
    const line = (commandEnd: string | undefined, took: number) => {
      t.status({ busy: true, statusLabel: "shell: make" }, T0);
      const settle = t.status(
        { busy: false, statusLabel: "ready", ...(commandEnd === undefined ? {} : { commandEnd }) },
        T0 + took,
      );
      return settle === undefined ? undefined : formatTurnSettle(settle);
    };
    expect(line(undefined, 100)).toBeUndefined();
    expect(line(undefined, 3_000)).toBe("✓ done in 3s");
    expect(line("exit 7", 3_000)).toBe("✗ failed after 3s — exit 7");
    // The failure on the screen would look like the end of the next one.
    expect(line(undefined, 100)).toBe("✓ done in 0s");
    expect(line(undefined, 100)).toBeUndefined();
    expect(line("timed out", 100)).toBe("✗ failed after 0s — timed out");
    expect(line("stopped", 3_000)).toBe("■ interrupted after 3s");
  });

  it("a turn in the same busy period keeps its own end", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true, statusLabel: "thinking" }, T0);
    t.delta("All of it.", T0 + 5);
    expect(
      t.status({ busy: false, statusLabel: "ready", commandEnd: "exit 1" }, T0 + 3_000),
    ).toMatchObject({ outcome: "done" });
  });

  it("remembers when each running tool started, for the slow-tool note", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true }, T0);
    t.tool({ id: "a", state: "queued" }, T0 + 1);
    t.tool({ id: "a", state: "running" }, T0 + 5);
    t.tool({ id: "b", state: "running" }, T0 + 9);
    t.tool({ id: "a", state: "running" }, T0 + 20); // a repeat keeps the first start
    expect(t.oldestToolSince(["a", "b"])).toBe(T0 + 5);
    expect(t.oldestToolSince(["b"])).toBe(T0 + 9);
    expect(t.oldestToolSince(["zzz"])).toBeUndefined();
    t.tool({ id: "a", state: "ok" }, T0 + 30);
    expect(t.oldestToolSince(["a", "b"])).toBe(T0 + 9);
  });

  it("remembers a provider failover", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true }, T0);
    t.message(
      "system",
      "⇄ failover — gpt-5 was rate limited; switched to claude-opus-4-8, re-running this turn",
      T0 + 7,
    );
    expect(t.snapshot().failover).toEqual({
      from: "gpt-5",
      reason: "rate limited",
      to: "claude-opus-4-8",
      at: T0 + 7,
    });
  });

  it("a one-off status notice is not the phase and not data from the model", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true, statusLabel: "thinking" }, T0);
    const note =
      "sleep-inhibitor: `systemd-inhibit` unavailable — this machine may sleep during long turns.";
    t.status({ statusLabel: note }, T0 + 500);
    expect(t.snapshot()).toMatchObject({
      phaseLabel: "thinking",
      lastDataAt: T0,
      labelSince: T0,
      statusNotice: { text: note, at: T0 + 500 },
    });
  });

  it("an answered approval resets the silence clock", () => {
    const t = createLiveActivityTracker(T0);
    t.status({ busy: true }, T0);
    t.touch(T0 + 40_000);
    expect(t.snapshot().lastDataAt).toBe(T0 + 40_000);
  });
});
