import { formatFailoverReceipt } from "../durable-turn.js";
import { describe, expect, it } from "vitest";
import {
  appendedChars,
  describeLiveActivity,
  fitLiveActivity,
  formatActivityElapsed,
  formatTokenEstimate,
  formatTurnSettle,
  parseFailoverNotice,
  parseRetryLabel,
  runningToolsPhrase,
  stallThresholdsFromEnv,
  turnFailureReason,
  INTERRUPT_HINT,
  QUIET_NOTICE_MS,
  SLOW_TOOL_NOTICE_MS,
  STALL_NOTICE_MS,
  STALLED_HINT,
  WAITING_PHASE,
  type LiveActivityInput,
} from "./live-activity.js";
import { formatTransportRetryStatus, formatTurnRetryStatus } from "./turn-retry.js";

const T0 = 1_700_000_000_000;

function input(over: Partial<LiveActivityInput> = {}): LiveActivityInput {
  return {
    now: T0,
    busySince: T0,
    lastDataAt: T0,
    statusLabel: "thinking",
    labelSince: T0,
    tools: [],
    answerStreaming: false,
    outputChars: 0,
    ...over,
  };
}

const lineText = (over: Partial<LiveActivityInput>, columns = 120): string =>
  fitLiveActivity(describeLiveActivity(input(over)), columns)
    .map((s) => s.text)
    .join("");

describe("formatting", () => {
  it("formats elapsed time compactly", () => {
    expect(formatActivityElapsed(0)).toBe("0s");
    expect(formatActivityElapsed(-5)).toBe("0s");
    expect(formatActivityElapsed(Number.NaN)).toBe("0s");
    expect(formatActivityElapsed(12_900)).toBe("12s");
    expect(formatActivityElapsed(64_000)).toBe("1m 04s");
    expect(formatActivityElapsed(3_725_000)).toBe("1h 02m");
  });

  it("estimates tokens from characters (chars / 4), marked as an estimate", () => {
    expect(formatTokenEstimate(0)).toBeUndefined();
    expect(formatTokenEstimate(3)).toBe("~1 token");
    expect(formatTokenEstimate(3_360)).toBe("~840 tokens");
    expect(formatTokenEstimate(4_800)).toBe("~1.2k tokens");
    expect(formatTokenEstimate(48_000)).toBe("~12k tokens");
  });

  it("counts what a sliding reasoning window appended", () => {
    expect(appendedChars("", "abc")).toBe(3);
    expect(appendedChars("abc", "abcdef")).toBe(3);
    const before = "x".repeat(10) + "the quick brown fox jumps over the lazy dog and keeps running";
    const after = before.slice(20) + " far away";
    expect(appendedChars(before, after)).toBe(" far away".length);
    expect(appendedChars("something old entirely", "brand new reasoning")).toBe(
      "brand new reasoning".length,
    );
    expect(appendedChars("abc", "")).toBe(0);
  });
});

describe("runningToolsPhrase", () => {
  it("groups like tools into one plain phrase", () => {
    expect(
      runningToolsPhrase([
        { id: "1", name: "read_file", state: "running", detail: "a.ts" },
        { id: "2", name: "file_read", state: "running", detail: "b.ts" },
        { id: "3", name: "read_file", state: "running", detail: "c.ts" },
      ]),
    ).toBe("reading 3 files");
  });

  it("names a test run and other shell commands by what they do", () => {
    expect(
      runningToolsPhrase([
        { id: "1", name: "shell", state: "running", detail: "pnpm vitest run src" },
      ]),
    ).toBe("running tests");
    expect(
      runningToolsPhrase([
        { id: "1", name: "bash", state: "running", detail: "cargo test -p core" },
      ]),
    ).toBe("running tests");
    expect(
      runningToolsPhrase([
        { id: "1", name: "shell", state: "running", detail: "git status --short" },
      ]),
    ).toBe("running git status");
  });

  it("joins two kinds, counts the rest, and ignores finished or queued rows", () => {
    expect(
      runningToolsPhrase([
        { id: "1", name: "read_file", state: "running" },
        { id: "2", name: "grep", state: "running" },
        { id: "3", name: "web_search", state: "running" },
        { id: "4", name: "write_file", state: "ok" },
        { id: "5", name: "write_file", state: "queued" },
      ]),
    ).toBe("reading 1 file · searching the code · +1 more");
    expect(runningToolsPhrase([{ id: "1", name: "read_file", state: "ok" }])).toBeUndefined();
  });

  it("covers the web, the browser, helpers and unknown MCP tools", () => {
    expect(
      runningToolsPhrase([
        { id: "1", name: "web_fetch", state: "running", detail: "https://docs.example.com/a" },
      ]),
    ).toBe("fetching docs.example.com");
    expect(runningToolsPhrase([{ id: "1", name: "browser_click", state: "running" }])).toBe(
      "using the browser",
    );
    expect(
      runningToolsPhrase([
        { id: "1", name: "society:file_read", state: "running" },
        { id: "2", name: "elastic:grep", state: "running" },
      ]),
    ).toBe("2 helpers working");
    expect(runningToolsPhrase([{ id: "1", name: "github_create_issue", state: "running" }])).toBe(
      "using Github Create Issue",
    );
  });
});

describe("parsers", () => {
  it("reads both retry labels the controller paints (turn-retry.ts)", () => {
    expect(
      parseRetryLabel(
        formatTurnRetryStatus({
          retry: 1,
          maxRetries: 2,
          delayMs: 4000,
          reason: "rate limited",
          error: new Error("429"),
        }),
      ),
    ).toEqual({ kind: "retrying", attempt: 1, max: 2, reason: "rate limited", delayMs: 4000 });
    expect(
      parseRetryLabel(
        formatTransportRetryStatus({
          retry: 2,
          maxRetries: 3,
          delayMs: 1500,
          reason: "network error",
          error: new Error("x"),
        }),
      ),
    ).toEqual({ kind: "reconnecting", attempt: 2, max: 3, reason: "network error", delayMs: 1500 });
    expect(parseRetryLabel("thinking")).toBeUndefined();
  });

  it("reads a failover receipt", () => {
    expect(
      parseFailoverNotice(
        "⇄ failover — gpt-5 was rate limited; switched to claude-opus-4-8, re-running this turn",
      ),
    ).toEqual({ from: "gpt-5", reason: "rate limited", to: "claude-opus-4-8" });
    expect(
      parseFailoverNotice(
        formatFailoverReceipt({
          from: "gpt-5",
          to: "OpenRouter",
          reason: "rate limited",
          switchBack: "/model openai gpt-5",
        }),
      ),
    ).toEqual({ from: "gpt-5", reason: "rate limited", to: "OpenRouter" });
    expect(parseFailoverNotice("hello")).toBeUndefined();
  });

  it("recognises a turn-ending failure and keeps its plain-words cause", () => {
    expect(
      turnFailureReason(
        "Message failed: the provider rate limited this request.\nTry again in a minute.\n[TUI-TURN-001]",
      ),
    ).toBe("the provider rate limited this request");
    expect(
      turnFailureReason(
        "Insufficient Future AGI Gateway credits (balance: $0.0000, required: $0.0100).\nTop up: …\n[TUI-CREDITS-402]",
      ),
    ).toContain("Insufficient Future AGI Gateway credits");
    expect(
      turnFailureReason("Not finished: the last steps brought nothing new, so Omega stopped.\n[TUI-TURN-001]"),
    ).toBe("the last steps brought nothing new, so Omega stopped");
    // A tool failure is not a turn failure.
    expect(turnFailureReason("✗ shell failed [TUI-TOOL-001]")).toBeUndefined();
    expect(turnFailureReason("[TUI-TURN-001]")).toBe("the turn could not finish");
  });

  it("reads the stall threshold override, falling back on anything odd", () => {
    expect(stallThresholdsFromEnv({ OMEGA_TUI_STALL_NOTICE_MS: "4000" })).toEqual({
      quietAfterMs: 2000,
      stallAfterMs: 4000,
    });
    expect(stallThresholdsFromEnv({ OMEGA_TUI_STALL_NOTICE_MS: "-1" })).toEqual({
      quietAfterMs: QUIET_NOTICE_MS,
      stallAfterMs: STALL_NOTICE_MS,
    });
    expect(stallThresholdsFromEnv({ OMEGA_TUI_STALL_NOTICE_MS: "soon" })).toEqual({
      quietAfterMs: QUIET_NOTICE_MS,
      stallAfterMs: STALL_NOTICE_MS,
    });
    expect(stallThresholdsFromEnv(undefined)).toEqual({
      quietAfterMs: QUIET_NOTICE_MS,
      stallAfterMs: STALL_NOTICE_MS,
    });
  });
});

describe("describeLiveActivity", () => {
  it("says thinking, with the latest reasoning summary, the elapsed time and the way to stop", () => {
    const view = describeLiveActivity(
      input({
        now: T0 + 8_000,
        lastDataAt: T0 + 7_500,
        thinkingText: "**Planning the migration**\nfirst I will",
        thinkingStreaming: true,
        outputChars: 1200,
      }),
    );
    expect(view).toMatchObject({
      tone: "working",
      phase: "thinking",
      summary: "Planning the migration",
      elapsed: "8s",
      counter: "~300 tokens",
      hint: INTERRUPT_HINT,
    });
  });

  it("the controller mirrors the reasoning summary into the label; it still reads as thinking", () => {
    const view = describeLiveActivity(
      input({
        statusLabel: "Planning the migration",
        thinkingText: "**Planning the migration**",
        thinkingStreaming: false,
      }),
    );
    expect(view.phase).toBe("thinking");
    expect(view.summary).toBe("Planning the migration");
  });

  it("switches to writing once the answer streams", () => {
    expect(
      describeLiveActivity(
        input({ answerStreaming: true, thinkingText: "**x**", thinkingStreaming: true }),
      ).phase,
    ).toBe("writing");
  });

  it("names running tools, and says when one has been running a long time", () => {
    const tools = [{ id: "1", name: "shell", state: "running" as const, detail: "npm test" }];
    expect(describeLiveActivity(input({ tools, oldestToolSince: T0 })).phase).toBe("running tests");
    const slow = describeLiveActivity(
      input({ tools, oldestToolSince: T0, now: T0 + SLOW_TOOL_NOTICE_MS + 2_000, lastDataAt: T0 }),
    );
    expect(slow).toMatchObject({ tone: "slow", notice: "still running after 1m 02s" });
  });

  describe("a command that runs", () => {
    const LONG = "./scripts/release/build-everything-for-all-platforms.sh --with-every-option";
    const at = (
      seconds: number,
      toolNow?: LiveActivityInput["toolNow"],
      detail = "bash build.sh",
    ) =>
      describeLiveActivity(
        input({
          tools: [{ id: "1", name: "shell", state: "running", detail }],
          oldestToolSince: T0 + 5_000,
          now: T0 + seconds * 1_000,
          ...(toolNow === undefined ? {} : { toolNow }),
        }),
      );
    const line = (view: ReturnType<typeof at>, columns: number): string =>
      fitLiveActivity(view, columns)
        .map(({ text }) => text)
        .join("");

    it("says which one, for how long, and what it printed last", () => {
      const heard = { since: T0 + 5_000, line: "compiling src/part4.js" };
      expect(at(50, heard)).toMatchObject({ tone: "working" });
      expect(line(at(50, heard), 120)).toBe(
        "running bash build.sh for 45s · compiling src/part4.js  50s · esc to interrupt",
      );
      // One that began with the turn has one time.
      expect(line(at(50, { ...heard, since: T0 }), 120)).toBe(
        "running bash build.sh for 50s · compiling src/part4.js · esc to interrupt",
      );
      // A long one that prints is not called slow.
      expect(at(300, heard)).toMatchObject({ tone: "working" });
      expect(at(300, heard).notice).toBeUndefined();
      // The first seconds are no news.
      expect(line(at(6, { since: T0 + 5_000 }), 120)).toBe(
        "running bash build.sh  6s · esc to interrupt",
      );
    });

    it("says in a quiet tone that nothing comes, and that it still runs", () => {
      const silent = at(65, { since: T0 + 5_000, line: "linking", quiet: "no output for 40s" });
      expect(silent).toMatchObject({ tone: "quiet", notice: "no output for 40s, still running" });
      expect(line(silent, 120)).toBe(
        "running bash build.sh for 1m 00s · linking — no output for 40s, still running  1m 05s · esc to interrupt",
      );
      expect(at(65, { quiet: "no answer for 40s" }).notice).toBe(
        "no answer for 40s, still waiting",
      );
    });

    it.each([80, 60, 50])(
      "keeps the time and the last line of a long command in %i columns",
      (columns) => {
        const heard = { since: T0 + 5_000, line: "compiling src/part4.js, the longest one" };
        const words = line(at(50, heard, LONG), columns);
        expect(words).toMatch(/^running .*… for 45s · compiling/u);
        expect([...words].length).toBeLessThanOrEqual(columns - 3);
      },
    );

    it.each([80, 60, 50])(
      "keeps the silence of a long command and the key that stops it in %i columns",
      (columns) => {
        const heard = { since: T0 + 5_000, line: "linking all of it", quiet: "no output for 40s" };
        const words = line(at(65, heard, LONG), columns);
        expect(words).toMatch(/^running .* — no output for 40s · esc to stop$/u);
        expect([...words].length).toBeLessThanOrEqual(columns - 3);
      },
    );

    it("names what it waits for before its silence, and keeps the old words where nothing is heard", () => {
      const waits = describeLiveActivity(
        input({
          tools: [{ id: "1", name: "shell", state: "running", detail: "npm test" }],
          oldestToolSince: T0,
          now: T0 + 65_000,
          toolWait: { what: "not started yet: saving the files here for /rewind", since: T0 },
          toolNow: { since: T0, quiet: "no output for 1m 05s" },
        }),
      );
      expect(waits).toMatchObject({
        tone: "slow",
        notice: "not started yet: saving the files here for /rewind",
      });
      expect(waits.runs).toBeUndefined();
      expect(at(67)).toMatchObject({ tone: "slow", notice: "still running after 1m 02s" });
    });
  });

  it("a quiet tool is not a stall", () => {
    const view = describeLiveActivity(
      input({
        tools: [{ id: "1", name: "shell", state: "running", detail: "sleep 40" }],
        oldestToolSince: T0,
        now: T0 + 45_000,
      }),
    );
    expect(view.tone).toBe("working");
    expect(view.notice).toBeUndefined();
  });

  it("counts a retry wait down from when its label appeared", () => {
    const label = formatTurnRetryStatus({
      retry: 1,
      maxRetries: 2,
      delayMs: 4000,
      reason: "rate limited",
      error: new Error("429"),
    });
    expect(
      describeLiveActivity(input({ statusLabel: label, labelSince: T0, now: T0 + 100 })),
    ).toMatchObject({
      tone: "retry",
      phase: "retrying in 4s",
      summary: "rate limited · attempt 1 of 2",
      hint: "esc to cancel",
    });
    expect(
      describeLiveActivity(input({ statusLabel: label, labelSince: T0, now: T0 + 2_500 })).phase,
    ).toBe("retrying in 2s");
    expect(
      describeLiveActivity(input({ statusLabel: label, labelSince: T0, now: T0 + 4_100 })).phase,
    ).toBe("retrying now");
    const reconnect = formatTransportRetryStatus({
      retry: 1,
      maxRetries: 3,
      delayMs: 500,
      reason: "network error",
      error: new Error("x"),
    });
    expect(describeLiveActivity(input({ statusLabel: reconnect })).phase).toBe(
      "reconnecting in 1s",
    );
  });

  it("counts a wait for the provider's own limit down, in plain words", () => {
    const label = (error: unknown): string =>
      formatTransportRetryStatus({ retry: 7, maxRetries: 3, delayMs: 11_400, reason: "", error });
    const at = (ms: number, error: unknown) =>
      describeLiveActivity(input({ statusLabel: label(error), labelSince: T0, now: T0 + ms }));
    const limit = Object.assign(new Error("429 Too Many Requests"), { status: 429 });
    expect(at(0, limit)).toMatchObject({
      tone: "retry",
      phase: "trying again in 12 s",
      summary: "the provider asks for a pause",
      hint: "esc to stop",
    });
    expect(at(9_000, limit).phase).toBe("trying again in 3 s");
    expect(at(12_000, limit).phase).toBe("trying again now");
    expect(at(0, Object.assign(new Error("Overloaded"), { status: 529 })).summary).toBe(
      "the provider is overloaded",
    );
    const narrow = fitLiveActivity(at(0, limit), 40).map(({ text }) => text).join("");
    expect(narrow.startsWith("trying again in 12 s")).toBe(true);
  });

  it("names core's stalled-stream resend and a provider recovery", () => {
    expect(
      describeLiveActivity(input({ statusLabel: "Model stream stalled; retrying (1/1)…" })),
    ).toMatchObject({ tone: "retry", phase: "stream stalled · sending again" });
    expect(
      describeLiveActivity(input({ statusLabel: "recovering after provider error" })).tone,
    ).toBe("retry");
  });

  it("never shows a silent spinner over a quiet stream: a calm note, then a warning with the way out", () => {
    const calm = describeLiveActivity(input({ now: T0 + 5_000 }));
    expect(calm.notice).toBeUndefined();
    const quiet = describeLiveActivity(input({ now: T0 + QUIET_NOTICE_MS + 3_000 }));
    expect(quiet).toMatchObject({
      tone: "quiet",
      phase: "waiting for provider",
      notice: "no data for 18s",
      hint: INTERRUPT_HINT,
    });
    const stalled = describeLiveActivity(
      input({ now: T0 + 64_000, lastDataAt: T0 + 30_000, answerStreaming: true }),
    );
    expect(stalled).toMatchObject({
      tone: "stalled",
      phase: "writing",
      notice: "no data for 34s",
      elapsed: "1m 04s",
      hint: STALLED_HINT,
    });
  });

  it("shows a one-off status notice beside the phase for a few seconds", () => {
    const statusNotice = {
      text: "sleep-inhibitor: `systemd-inhibit` unavailable — this machine may sleep during long turns.",
      at: T0,
    };
    expect(describeLiveActivity(input({ statusNotice, now: T0 + 1_000 }))).toMatchObject({
      phase: "thinking",
      summary: "this machine may go to sleep",
    });
    // Whole at 80 columns, with the way out beside it.
    expect(
      fitLiveActivity(describeLiveActivity(input({ statusNotice, now: T0 + 1_000 })), 80)
        .map((segment) => segment.text)
        .join(""),
    ).toMatch(/^thinking · this machine may go to sleep .*esc to interrupt$/u);
    expect(
      describeLiveActivity(input({ statusNotice, now: T0 + 9_000, lastDataAt: T0 + 8_500 }))
        .summary,
    ).toBeUndefined();
  });

  it("honours injected thresholds", () => {
    expect(
      describeLiveActivity(input({ now: T0 + 600, quietAfterMs: 200, stallAfterMs: 500 })).tone,
    ).toBe("stalled");
  });

  it("keeps a specific pass label as the phase; it waits on a model, so its silence is named too", () => {
    expect(
      describeLiveActivity(input({ statusLabel: "verifying answer grounding", now: T0 + 2_000 })),
    ).toMatchObject({ tone: "working", phase: "verifying answer grounding" });
    expect(
      describeLiveActivity(input({ statusLabel: "verifying answer grounding", now: T0 + 40_000 })),
    ).toMatchObject({
      tone: "stalled",
      phase: "verifying answer grounding",
      notice: "no data for 40s",
    });
  });

  it("a command, a shell, start-up or compaction is not a model call: its silence is not a stall", () => {
    for (const statusLabel of [
      "running /plan",
      "running /plan · step 2 of 5",
      "shell: npm",
      "starting",
      "compacting context",
    ]) {
      const view = describeLiveActivity(input({ statusLabel, now: T0 + 60_000 }));
      expect(view, statusLabel).toMatchObject({
        tone: "working",
        phase: statusLabel.replace("shell: ", "running "),
      });
      expect(view.notice).toBeUndefined();
    }
  });

  it("a quiet model call with no reasoning to show is a wait on the provider, not thinking", () => {
    // Before the quiet note it is thinking; after it, the line says what it waits on.
    expect(describeLiveActivity(input({ now: T0 + 14_000 })).phase).toBe("thinking");
    for (const statusLabel of ["thinking", "working", "running tools", ""]) {
      expect(
        describeLiveActivity(input({ statusLabel, now: T0 + 16_000 })).phase,
        statusLabel,
      ).toBe(WAITING_PHASE);
    }
    // Reasoning on screen, an answer that stopped, or a specific pass keep their own words.
    expect(
      describeLiveActivity(
        input({
          now: T0 + 16_000,
          thinkingText: "**Weighing the options**",
          thinkingStreaming: true,
        }),
      ),
    ).toMatchObject({
      phase: "thinking",
      summary: "Weighing the options",
      notice: "no data for 16s",
    });
    expect(describeLiveActivity(input({ now: T0 + 16_000, answerStreaming: true })).phase).toBe(
      "writing",
    );
    expect(
      describeLiveActivity(input({ statusLabel: "verifying answer grounding", now: T0 + 16_000 }))
        .phase,
    ).toBe("verifying answer grounding");
  });

  it("a mirrored reasoning summary that went stale (the reasoning was cleared at a tool call) is not shown, and still stalls", () => {
    const stale = input({
      statusLabel: "Planning the migration",
      reasoningLabel: "Planning the migration",
      now: T0 + 40_000,
      lastDataAt: T0 + 5_000,
    });
    expect(describeLiveActivity(stale)).toMatchObject({
      tone: "stalled",
      phase: WAITING_PHASE,
      notice: "no data for 35s",
    });
    expect(describeLiveActivity(stale).summary).toBeUndefined();
    expect(
      describeLiveActivity(
        input({
          statusLabel: "Planning the migration",
          reasoningLabel: "Planning the migration",
          answerStreaming: true,
        }),
      ).phase,
    ).toBe("writing");
  });

  it("names a recent failover, then lets it go", () => {
    const failover = { from: "gpt-5", reason: "rate limited", to: "claude-opus-4-8", at: T0 };
    expect(describeLiveActivity(input({ failover, now: T0 + 1_000 }))).toMatchObject({
      tone: "retry",
      summary: "switched to claude-opus-4-8 (gpt-5 rate limited)",
    });
    expect(
      describeLiveActivity(input({ failover, now: T0 + 20_000, lastDataAt: T0 + 19_000 })).summary,
    ).toBeUndefined();
  });
});

describe("plain text only", () => {
  it("nothing a model or a tool sends can drive the terminal through the line", () => {
    const text = lineText({
      thinkingText: "**Plan \u001b[2J\u001b]0;pwned\u0007 now**",
      thinkingStreaming: true,
    });
    expect(text).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/u);
    expect(text).toContain("thinking · Plan [2J ]0;pwned now");
  });
});

describe("fitLiveActivity", () => {
  const busy = {
    now: T0 + 12_000,
    lastDataAt: T0 + 11_000,
    thinkingText: "**Planning the database migration for the orders table**",
    thinkingStreaming: true,
    outputChars: 4_800,
  };

  it("shows everything at 120 columns", () => {
    expect(lineText(busy)).toBe(
      "thinking · Planning the database migration for the orders table  12s · ~1.2k tokens · esc to interrupt",
    );
  });

  it("at 80 columns drops the counter and clips the summary, keeping phase, time and hint", () => {
    const text = lineText(busy, 80);
    expect(text.startsWith("thinking · Planning the database migration")).toBe(true);
    expect(text).toContain("…");
    expect(text.endsWith("  12s · esc to interrupt")).toBe(true);
    expect(text).not.toContain("tokens");
    expect([...text].length).toBe(77);
  });

  it("at 30 columns keeps the short way out, at 20 the phase and the elapsed time", () => {
    expect(lineText(busy, 30)).toBe("thinking  12s · esc to stop");
    expect(lineText(busy, 20)).toBe("thinking  12s");
  });

  it("drops a summary that cannot keep 12 readable cells", () => {
    expect(lineText(busy, 40)).toBe("thinking  12s · esc to interrupt");
  });

  it("a stall keeps its notice and its way out at 80 columns", () => {
    const text = lineText(
      { now: T0 + 64_000, lastDataAt: T0 + 30_000, answerStreaming: true, outputChars: 9_000 },
      80,
    );
    expect(text).toContain("no data for 34s");
    expect(text).toContain(STALLED_HINT);
    // ↑ alone leaves the turn running, and the message is then answered twice.
    expect(STALLED_HINT).toMatch(/^esc to stop, then ↑/);
    expect([...text].length).toBeLessThanOrEqual(77);
  });

  it("never exceeds the budget from 24 to 120 columns, whatever the state", () => {
    const states: Partial<LiveActivityInput>[] = [
      busy,
      { now: T0 + 64_000, lastDataAt: T0 + 30_000, answerStreaming: true, outputChars: 9_000 },
      {
        now: T0 + 64_000,
        lastDataAt: T0 + 30_000,
        statusLabel: "Model stream stalled; retrying (1/1)…",
      },
      {
        statusLabel: formatTurnRetryStatus({
          retry: 1,
          maxRetries: 2,
          delayMs: 4000,
          reason: "rate limited",
          error: new Error("429"),
        }),
      },
      {
        tools: [{ id: "1", name: "shell", state: "running", detail: "npm test" }],
        oldestToolSince: T0,
        now: T0 + 70_000,
      },
    ];
    for (const state of states) {
      for (let columns = 24; columns <= 120; columns += 8) {
        const text = lineText(state, columns);
        expect([...text].length, `${columns}: ${text}`).toBeLessThanOrEqual(columns - 3);
      }
    }
  });

  it("a stall at 40 columns still says there is no data and how to stop", () => {
    const text = lineText({ now: T0 + 64_000, lastDataAt: T0 + 30_000, answerStreaming: true }, 40);
    expect(text).toContain("no data");
    expect(text).toContain("esc");
  });
});

describe("formatTurnSettle", () => {
  it("says how a busy period ended, without the words the busy line uses", () => {
    expect(
      formatTurnSettle({ outcome: "done", elapsedMs: 12_000, tools: 3, outputChars: 4_800 }),
    ).toBe("✓ done in 12s · 3 tools · ~1.2k tokens");
    expect(formatTurnSettle({ outcome: "done", elapsedMs: 2_000, tools: 0, outputChars: 0 })).toBe(
      "✓ done in 2s",
    );
    expect(
      formatTurnSettle({
        outcome: "failed",
        elapsedMs: 4_000,
        tools: 0,
        outputChars: 0,
        reason: "rate limited",
      }),
    ).toBe("✗ failed after 4s — rate limited");
    expect(
      formatTurnSettle({ outcome: "interrupted", elapsedMs: 9_000, tools: 1, outputChars: 10 }),
    ).toBe("■ interrupted after 9s");
    for (const text of [
      formatTurnSettle({ outcome: "done", elapsedMs: 1, tools: 1, outputChars: 1 }),
      formatTurnSettle({ outcome: "failed", elapsedMs: 1, tools: 0, outputChars: 0 }),
    ]) {
      expect(text).not.toMatch(/working|thinking/i);
    }
  });
});

describe("the first word of an answer is late", () => {
  const at = 1_000_000;
  const line = (seconds: number, more: Partial<Parameters<typeof describeLiveActivity>[0]>) =>
    describeLiveActivity({
      now: at + seconds * 1_000,
      busySince: at,
      lastDataAt: at,
      statusLabel: "thinking",
      labelSince: at,
      tools: [],
      answerStreaming: false,
      outputChars: 0,
      ...more,
    });
  const silent = { text: "OpenAI has not answered yet", since: at, kind: "silent" } as const;
  const server = { text: "starting the MCP server github", since: at, kind: "own" } as const;

  it("after five seconds it says who has not answered, and later that nothing comes and what helps", () => {
    expect(line(4, { answerWait: silent })).toMatchObject({ phase: "thinking", tone: "working" });
    const said = line(5, { answerWait: silent });
    expect(said).toMatchObject({ phase: silent.text, tone: "working", answerWait: silent });
    expect(said.notice).toBeUndefined();
    expect(line(18, { answerWait: silent })).toMatchObject({ phase: silent.text, notice: "no data for 18s" });
    expect(line(45, { answerWait: silent })).toMatchObject({ phase: silent.text, tone: "stalled" });
  });

  it("a request counts from when it went out, Omega's own work from the message on", () => {
    const sent = { ...silent, since: at + 6_000 };
    expect(line(9, { answerWait: sent }).phase).toBe("thinking");
    expect(line(11, { answerWait: sent }).phase).toBe(silent.text);
    expect(line(6, { answerWait: { ...server, since: at + 5_500 } }).phase).toBe(server.text);
  });

  it("Omega's own work and a request that is held are no stall, and the start says what takes so long", () => {
    for (const answerWait of [server, { ...silent, kind: "held" } as const]) {
      const said = line(60, { answerWait });
      expect(said).toMatchObject({ phase: answerWait.text, tone: "quiet" });
      expect(said.notice).toBeUndefined();
    }
    expect(line(6, { answerWait: server, statusLabel: "starting" }).phase).toBe(server.text);
    expect(line(6, { answerWait: silent, statusLabel: "running /plan" }).phase).toBe("running /plan");
  });

  it("a service that cannot be reached is named at once", () => {
    const failed = { ...silent, text: "OpenAI cannot be reached, trying again", kind: "failed" } as const;
    for (const statusLabel of ["thinking", "\u21bb reconnecting 1/4 \u2014 network error, waiting 1.2s"])
      expect(line(1, { answerWait: failed, statusLabel })).toMatchObject({
        phase: failed.text,
        tone: "retry",
        answerWait: failed,
      });
  });

  it("a pass that has a name keeps it in the line, and the rows above the box still say who is silent", () => {
    const said = line(9, { answerWait: silent, statusLabel: "verifying answer grounding" });
    expect(said).toMatchObject({ phase: "verifying answer grounding", answerWait: silent });
  });

  it("a running step, a second try and a server that loads the model come first", () => {
    const tools = [{ id: "t", name: "shell", state: "running", detail: "npm test" }] as const;
    expect(line(9, { answerWait: silent, tools }).phase).toBe("running tests");
    expect(line(9, { answerWait: silent, waitingFor: "the server is loading the model" }).answerWait).toBeUndefined();
    const again = line(9, { answerWait: silent, statusLabel: "\u21bb retrying 1/2 \u2014 rate limited, waiting 12s" });
    expect(again.phase).toMatch(/^retrying/u);
  });
});

describe("the words about the model in the detailed line", () => {
  const dead = { aboutModel: "No answer from Opus 5.6 for 40s, still waiting", now: T0 + 40_000 };
  const again = { aboutModel: "No answer from Opus 5.6 for 12s, try 2", now: T0 + 75_000 };

  it("has no turning sign over a service that sends nothing, as before", () => {
    expect(describeLiveActivity(input(dead))).toMatchObject({ tone: "stalled", hint: "esc to stop, then ↑ to resend" });
    expect(describeLiveActivity(input({ ...dead, now: T0 + 20_000 })).tone).toBe("quiet");
    expect(describeLiveActivity(input(again))).toMatchObject({ tone: "stalled", hint: "esc to stop, then ↑ to resend" });
  });

  it("goes on turning while the service shows that it is there", () => {
    const answerWait = { text: "Anthropic has not answered yet", since: T0, kind: "held" as const };
    const view = describeLiveActivity(input({ ...dead, aboutModel: "Opus 5.6 works on your message", answerWait }));
    expect(view.tone).not.toBe("stalled");
  });

  it("lets the sign rest in a long think, in the first try and in the second", () => {
    for (const aboutModel of ["Opus 5.6 is thinking, no sign for 1m 05s", "Opus 5.6 is thinking, try 2, no sign for 1m 05s"]) {
      const view = describeLiveActivity(input({ aboutModel, awaitsFirstWord: true, now: T0 + 65_000 }));
      expect(view).toMatchObject({ rests: true, phase: aboutModel });
      expect(view.tone).not.toBe("stalled");
    }
  });

  it("shows a readable thought also in the second try, and one time where the words have their own", () => {
    const thinkingText = "**Planning the migration**\nfirst I will";
    const thinks = { aboutModel: "Opus 5.6 is thinking, try 2", awaitsFirstWord: true, thinkingText, thinkingStreaming: true };
    expect(lineText({ ...thinks, now: T0 + 65_000, lastDataAt: T0 + 64_000 })).toBe(
      "Opus 5.6 is thinking, try 2 · Planning the migration  1m 05s · esc to interrupt",
    );
    const aboutModel = "Opus 5.6 is thinking, no sign for 1m 05s";
    expect(lineText({ aboutModel, awaitsFirstWord: true, now: T0 + 66_000 })).toBe(`${aboutModel} · esc to interrupt`);
  });

  it("gives no advice to stop a healthy think in the second try, whatever the label of the first one says", () => {
    const aboutModel = "Opus 5.6 is thinking, try 2, no sign for 1m 05s";
    for (const statusLabel of ["Model stream stalled; retrying", "recovering after provider error", "thinking"]) {
      const about = { statusLabel, now: T0 + 130_000 };
      const view = describeLiveActivity(input({ ...about, aboutModel, awaitsFirstWord: true }));
      expect(view, statusLabel).toMatchObject({ rests: true, phase: aboutModel, hint: "esc to interrupt" });
      expect(view.tone, statusLabel).not.toBe("stalled");
      // Nobody answers the second one either: that is still said.
      const dead = describeLiveActivity(input({ ...about, aboutModel: "No answer from Opus 5.6 for 1m 05s, try 2" }));
      expect(dead, statusLabel).toMatchObject({ tone: "stalled", hint: "esc to stop, then ↑ to resend" });
    }
  });

  it("does not hide other work of Omega behind a second try", () => {
    const statusLabel = "compacting the chat";
    expect(describeLiveActivity(input({ ...again, statusLabel })).phase).toBe(statusLabel);
    expect(describeLiveActivity(input({ ...again, statusLabel: "Model stream stalled; retrying" })).phase).toBe(again.aboutModel);
  });

  it("keeps a way out in a narrow window", () => {
    const aboutModel = "The model works on your message";
    const line = lineText({ aboutModel, lastDataAt: T0 + 61_000, now: T0 + 62_000, outputChars: 90 }, 58);
    expect(line).toContain("esc to stop");
    expect(line).toContain("1m 02s");
  });
});
