import { modelLabel, modelOnScreen } from "./StatusBar.js";
import { afterAll, describe, expect, it, vi } from "vitest";

// Ink emits colour only when chalk detects a colour terminal, and chalk reads FORCE_COLOR once at
// module load. Pin TrueColor before importing ink so ANSI background assertions run deterministically.
const savedForceColor = vi.hoisted(() => {
  const saved = process.env.FORCE_COLOR;
  process.env.FORCE_COLOR = "3";
  return saved;
});

import { render } from "ink-testing-library";
import { NOTHING_RUNS, ONE_ROW_FROM_COLUMNS } from "../bottom-rows.js";
import { createActiveGoalSnapshot } from "@omega/core/goal-loop-policy";
import { activeGoalStatusBadge, StatusBar, cacheExpiryWarning, fmtTokens, fmtCost, permissionModeChipLabel, shortWorkspacePath, workspaceStatusLabel } from "./StatusBar.js";
import { defaultTuiTheme } from "../theme.js";
import { TUI_SPINNER_FRAMES } from "../theme.js";
import type { TuiStatus } from "../types.js";

afterAll(() => {
  if (savedForceColor === undefined) delete process.env.FORCE_COLOR;
  else process.env.FORCE_COLOR = savedForceColor;
});

const ESC = String.fromCharCode(27);
const ANSI_SGR_RE = new RegExp(`${ESC}\\[[0-9;]*m`, "g");

/** Strip ANSI escapes so assertions on pressure-colored composites work on the plain text. */
function plain(frame: string): string {
  return frame.replace(ANSI_SGR_RE, "");
}

function baseStatus(overrides: Partial<TuiStatus> = {}): TuiStatus {
  return {
    model: "claude-opus-4-8",
    sandbox: false,
    turn: 1,
    inputTokens: 1200,
    outputTokens: 340,
    costUsd: 0.0123,
    costPriced: true,
    bgTasks: 0,
    busy: false,
    statusLabel: "ready",
    ...overrides
  };
}

describe("prompt-cache expiry warning", () => {
  const requestAt = 1_000;

  it("warns after the route TTL with an estimate and compact-first action", () => {
    expect(cacheExpiryWarning({
      busy: false,
      cacheWriteTtl: "5m",
      cacheWriteTracking: true,
      lastRequestAtMs: requestAt,
      contextUsed: 42_000,
    }, requestAt + 5 * 60_000 - 1)).toBeUndefined();
    expect(cacheExpiryWarning({
      busy: false,
      cacheWriteTtl: "5m",
      cacheWriteTracking: true,
      lastRequestAtMs: requestAt,
      contextUsed: 42_000,
    }, requestAt + 5 * 60_000)).toBe("⚠ next turn will re-send ~42k uncached tokens; /compact first?");
  });

  it("does not warn while a request is running or when the route has no cache TTL", () => {
    const expired = { cacheWriteTtl: "1h" as const, cacheWriteTracking: true, lastRequestAtMs: requestAt, contextUsed: 8_000 };
    expect(cacheExpiryWarning({ ...expired, busy: true }, requestAt + 60 * 60_000)).toBeUndefined();
    expect(cacheExpiryWarning({ ...expired, busy: false, cacheWriteTracking: false }, requestAt + 60 * 60_000)).toBeUndefined();
  });
});

describe("StatusBar — two rows, always there", () => {
  it("idle: the level, the model and how full the chat is, and nothing of the machine", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ mode: "default", contextUsed: 42000, contextMax: 100000 })}
        columns={120}
      />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("Opus 4.8");
    expect(frame).not.toContain("claude-opus-4-8");
    expect(frame.split("\n")).toEqual([expect.stringMatching(/^ *asks first \(shift\+tab\) +Opus 4\.8 {2}58% left ━{6}─{4}$/u)]);
    // No bar chars, no sandbox chip, no idle "ready".
    expect(frame).not.toContain("█");
    expect(frame).not.toContain("░");
    expect(frame).not.toContain("tok");
    expect(frame).not.toContain("sandboxed");
    expect(frame).not.toContain("ready");
  });

  it("the context % is a BARE pressure-colored number — no bar glyphs", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        details
        status={baseStatus({ contextUsed: 42000, contextMax: 100000 })}
        columns={120}
      />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("58% of context left");
    expect(frame).not.toContain("█");
    expect(frame).not.toContain("░");
  });

  it("busy shows NO spinner/label in the status line (the WorkingIndicator owns the animated 'thinking') — just the model", () => {
    const { lastFrame, unmount } = render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ busy: true, statusLabel: "thinking", contextUsed: 42000, contextMax: 100000 })}
        columns={120}
      />
    );
    const frame = plain(lastFrame() ?? "");
    // No second spinner and no duplicated "thinking" — that only appeared once "thinking" showed twice.
    expect(frame).not.toContain(TUI_SPINNER_FRAMES[0]);
    expect(frame).not.toContain("thinking");
    expect(frame).toContain("Opus 4.8");
    // Exercises clear-on-unmount and stops the live interval from holding the test open.
    unmount();
  });

  it("says what stands in the way of the next message, and not how the last one ended", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ busy: false, statusLabel: "interrupted" })}
        columns={120}
      />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).not.toContain("interrupted");
    expect(frame).toContain("Opus 4.8");
    const signedOut = plain(render(<StatusBar theme={defaultTuiTheme} status={baseStatus({ statusLabel: "signed out — /login to reconnect" })} columns={120} />).lastFrame() ?? "");
    expect(signedOut).toMatch(/signed out — \/login to reconnect {2,}Opus 4\.8/u);
  });

  it("never appends @providerId to the model — provider plumbing lives in /overview", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ providerId: "vertex" })}
        columns={120}
      />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("Opus 4.8");
    expect(frame).not.toContain("@vertex");
  });

  it("names the IMPLICIT keyless fallback plainly instead of the echo@echo machine token", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ model: "echo", providerId: "echo", keylessFallback: true })}
        columns={120}
      />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("no model yet");
    expect(frame).not.toMatch(/offline|\/login/u); // no command in these rows: the empty message box names it
  });

  it("an EXPLICIT --backend echo run shows 'echo' honestly — never 'no model'", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ model: "echo", providerId: "echo" })}
        columns={120}
      />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("echo");
    expect(frame).not.toContain("no model");
  });

  it("shows the money of the chat with its helpers, or what it used where no price is known", () => {
    const priced = baseStatus({ costPriced: true, costUsd: 0.0123, inputTokens: 12500, outputTokens: 840 });
    const frame = plain(render(<StatusBar theme={defaultTuiTheme} status={priced} columns={120} />).lastFrame() ?? "");
    expect(frame).not.toContain("$");
    expect(frame).not.toContain("tok");
    const used = (more: Partial<TuiStatus>): string => plain(render(<StatusBar theme={defaultTuiTheme} status={{ ...priced, ...more }} columns={120} />).lastFrame() ?? "");
    expect(used({ usedTokens: 90_000, usedUsd: 0.42 })).toContain("Opus 4.8  $0.42");
    expect(used({ usedTokens: 90_000, usedUsd: undefined, contextUsed: 9_000, contextMax: 200_000 })).not.toContain("tokens in all");
    expect(used({ usedTokens: 90_000, usedUsd: undefined })).not.toContain("90k tokens");
    expect(used({ usedTokens: 90_000, usedUsd: 0.42, voiceNotCounted: true })).toContain("$0.42, voice not counted");
    // One model had no price: what is known stays there.
    expect(used({ usedTokens: 90_000, usedUsd: 0.17, usedUsdIsPart: true })).toContain("Opus 4.8  at least $0.17");
    // Model is never gated — present on a narrow terminal too.
    const narrow = plain(render(<StatusBar theme={defaultTuiTheme} status={priced} columns={40} />).lastFrame() ?? "");
    expect(narrow).toContain("Opus 4.8");
  });

  it("stays silent about the sandbox — 'sandboxed' moved to /status (the danger state screams via full-access)", () => {
    const on = plain(render(
      <StatusBar theme={defaultTuiTheme} status={baseStatus({ sandbox: true })} columns={120} />
    ).lastFrame() ?? "");
    expect(on).not.toContain("sandbox");
  });

  it("shows the temporary task posture and its restore target", () => {
    const { lastFrame } = render(
      <StatusBar theme={defaultTuiTheme} status={baseStatus({
        mode: "full-access",
        temporaryPermissionMode: { mode: "full-access", restoreTo: "plan" }
      })} columns={120} />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("rarely asks for this task, then only plans");
  });

  it("says so in plain words, bold and in a colour, when nearly everything is allowed", () => {
    const { lastFrame } = render(
      <StatusBar theme={defaultTuiTheme} status={baseStatus({ mode: "full-access" })} columns={120} />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("rarely asks"); // plain words, not the full-access machine id
    expect(frame).not.toContain("full-access");
    const raw = lastFrame() ?? "";
    expect(raw).toMatch(new RegExp(`${ESC}\\[1m[^m]*m?rarely asks|rarely asks`, "u"));
    expect(raw.indexOf(`${ESC}[1m`)).toBeGreaterThanOrEqual(0);
  });

  it("names every permission level in plain words, first in the row", () => {
    for (const [mode, words] of [["default", "asks first"], ["on-request", "asks first"], ["auto-edit", "⏵⏵ accept edits"], ["plan", "plan mode"], ["read-only", "read only"]] as const) {
      const frame = plain(render(
        <StatusBar theme={defaultTuiTheme} status={baseStatus({ mode })} columns={120} />
      ).lastFrame() ?? "");
      expect(frame.split("\n")[0]).toMatch(new RegExp(`^ *${words} \\(shift\\+tab\\) {3,}Opus 4\\.8$`, "u"));
      expect(frame).not.toContain("auto-edit");
      expect(frame).toContain("Opus 4.8");
    }
  });

  it("does not name the society", () => {
    const idle = plain(render(
      <StatusBar theme={defaultTuiTheme} status={baseStatus()} columns={120} frames={TUI_SPINNER_FRAMES} society />
    ).lastFrame() ?? "");
    expect(idle).not.toContain("society");
    expect(idle).not.toContain("agent");

    const withCounts = plain(render(
      <StatusBar theme={defaultTuiTheme} status={baseStatus()} columns={120} frames={TUI_SPINNER_FRAMES} society societyCounts={{ agents: 3, tools: 7 }} />
    ).lastFrame() ?? "");
    expect(withCounts).not.toContain("agents working");
    expect(withCounts).not.toContain("society");
  });
});

describe("StatusBar — the numbers", () => {
  const row = (overrides: Partial<TuiStatus>, details = false): string =>
    plain(render(
      <StatusBar theme={defaultTuiTheme} status={baseStatus(overrides)} columns={160} {...(details ? { details: true } : {})} />
    ).lastFrame() ?? "");

  it("says how much context is left, always in these words, and in more of them with the figures of /verbose", () => {
    expect(row({ contextUsed: 0, contextMax: 100_000 })).toContain("100% left");
    expect(row({ contextUsed: 69_000, contextMax: 100_000 })).toContain("31% left");
    expect(row({ contextUsed: 82_000, contextMax: 100_000 }, true)).toContain("18% of context left (18k of 100k)");
    expect(row({ contextUsed: 130_000, contextMax: 100_000 })).toContain("0% left");
  });

  it("makes up no number: nothing is used before the first message, and an unknown window is unknown", () => {
    const parts = { system: 9_000, pins: 0, history: 0, toolSchemas: 9_000, estimated: true };
    expect(row({ contextUsed: 18_000, contextMax: 200_000, contextSegments: parts })).toContain("100% left");
    expect(row({ contextUsed: 28_000, contextMax: 200_000, contextSegments: { ...parts, history: 10_000 } })).toContain("~95% left");
    expect(row({ contextUsed: 18_000, contextMax: 16_000, contextSegments: parts })).toContain("context not counted yet");
    expect(row({ contextUsed: 18_000, contextMax: 128_000, contextSegments: { ...parts, windowKnown: false } })).not.toMatch(/context|used/u);
    expect(row({ contextUsed: 28_000, contextMax: 128_000, contextSegments: { ...parts, history: 4, request: { tokens: 8_100, isCounted: false }, windowKnown: false } })).toContain("~8k of context used");
    expect(row({ contextUsed: 28_000, contextMax: 128_000, contextSegments: { ...parts, history: 4, request: { tokens: 8_300, isCounted: true }, windowKnown: false } })).toMatch(/(?<!~)8k of context used/u);
    expect(row({ contextUsed: 18_000, contextMax: 128_000, contextSegments: { ...parts, request: { tokens: 8_000, isCounted: false }, windowKnown: false } })).not.toMatch(/context|used/u);
    expect(row({ contextUsed: 28_000, contextMax: 128_000, contextSegments: { ...parts, estimated: false, history: 12_000, windowKnown: false } })).toContain("28k of context used");
    // The first half second, before anything is read.
    expect(row({})).not.toContain("context");
  });

  it("names the credit always, and first in the row when little is left", () => {
    const gateway = (balanceUsd: number) => ({ gateway: { authenticated: true, userName: "Ada", balanceUsd, sessionSpendUsd: 0.25 } });
    expect(row(gateway(12.5))).toContain("· gateway credit $12.50");
    expect(row(gateway(12.5), true)).toContain("· gateway credit $12.50");
    expect(row(gateway(0.4))).toMatch(/· gateway credit \$0\.40 {3,}Opus/u); // at the left, and it gives way late
    expect(row(gateway(0))).toContain("gateway credit $0.00");
  });

  it("says that there is no model once, and never the name of the stand-in", () => {
    const signedOut = row({ keylessFallback: true, statusLabel: "signed out — /login to reconnect" });
    expect(signedOut).toContain("no model yet");
    expect(signedOut).not.toContain("signed out");
    expect(modelOnScreen({ model: "echo" })).toBe("none yet");
    expect(modelOnScreen({ model: "openai/gpt-6.2-sol" })).toBe("GPT 6.2 Sol");
  });

  it("leaves the cache and what the next message re-sends to /verbose", () => {
    const status = {
      cacheReadInputTokens: 236_000, cacheHitRate: 0.73, cacheMissNotice: "x", contextUsed: 12_000, contextMax: 922_000,
      cacheWriteTtl: "5m", cacheWriteTracking: true, lastRequestAtMs: 1,
    } as Partial<TuiStatus>;
    expect(row(status)).not.toMatch(/cache|hit|drop|re-send|ctx|12k/u);
    expect(row(status, true)).toMatch(/next turn (?:re-sends|will re-send) ~12k .*cache 236kr\/0w · 73% hit · ⚠ drop/u);
  });

  it("keeps what the person switched on", () => {
    const frame = row({ mode: "full-access", effort: "high", effortLevels: ["low", "medium", "high"], fast: { label: "fast mode", on: true, tradeoff: "" } });
    expect(frame).toContain("rarely asks");
    expect(frame).toContain("high");
    expect(frame).toContain("fast");
  });
});

describe("StatusBar — workspace identity", () => {
  it("keeps folder and branch visible, with /verbose the whole way to it", () => {
    const home = process.env.HOME ?? "/Users/alice";
    const frame = plain(render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ workspacePath: `${home}/projects/omega`, branch: "feature/login" })}
        columns={120}
      />
    ).lastFrame() ?? "");
    expect(shortWorkspacePath(`${home}/projects/omega`, home)).toBe("~/projects/omega");
    expect(frame).toMatch(/ · omega · feature\/login {3,}Opus 4\.8/u);
    const whole = plain(render(<StatusBar theme={defaultTuiTheme} details status={baseStatus({ workspacePath: `${home}/projects/omega`, branch: "feature/login" })} columns={120} />).lastFrame() ?? "");
    expect(whole).toMatch(/ {2}~\/projects\/omega · feature\/login +Opus 4\.8/u);
    expect(frame).toContain("Opus 4.8");
  });

  it("does not speak of lanes", () => {
    expect(workspaceStatusLabel({ workspacePath: "/work/omega", branch: "main" })).toEqual({ folder: "omega", branch: "main" });
    expect(workspaceStatusLabel({ workspacePath: process.env.HOME ?? "/Users/alice" })).toEqual({});
    const homeFrame = plain(render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ workspacePath: process.env.HOME ?? "/Users/alice", effort: "max", effortLevels: ["low", "medium", "max"], usedUsd: 0.12 })}
        columns={221}
      />
    ).lastFrame() ?? "");
    expect(homeFrame.split("\n")).toHaveLength(1);
    expect(homeFrame.indexOf("Opus 4.8 · max")).toBeGreaterThan(100);
    expect(homeFrame.indexOf("$0.12")).toBeGreaterThan(100);
    const frame = plain(render(
      <StatusBar theme={defaultTuiTheme} status={baseStatus({ workspacePath: "/work/omega", branch: "main", backgroundWorktrees: 1 })} columns={120} />
    ).lastFrame() ?? "");
    expect(frame).not.toContain("lane");
  });

  it("drops the end, the branch and the folder, so the model stays", () => {
    const status = baseStatus({ workspacePath: "/tmp/omega-run/machine-0b1sb7/work", branch: "main" });
    const settle = { text: "✓ done in 2s", outcome: "done" } as const;
    const name = plain(render(<StatusBar theme={defaultTuiTheme} status={status} columns={48} settle={settle} />).lastFrame() ?? "");
    expect(name).toMatch(/ {2}work · main +Opus 4\.8/u);
    const narrow = plain(render(<StatusBar theme={defaultTuiTheme} status={status} columns={13} settle={settle} />).lastFrame() ?? "");
    expect(narrow).not.toContain("work");
    expect(narrow).toContain("Opus 4.8");
    const wide = plain(render(<StatusBar theme={defaultTuiTheme} status={status} columns={120} settle={settle} />).lastFrame() ?? "");
    expect(wide).toMatch(/ · work · main {3,}Opus/u);
    // The chat says above it how the answer ended.
    expect(wide).not.toContain("done in");
  });

  it("names a managed worktree without leaking the absolute home directory", () => {
    const home = process.env.HOME ?? "/Users/alice";
    expect(workspaceStatusLabel({ workspacePath: `${home}/.omega/worktrees/fix-auth`, branch: "omega/worktree/fix-auth" }))
      .toEqual({ folder: "fix-auth", branch: "omega/worktree/fix-auth" });
    expect(shortWorkspacePath("/Users/alice/a-very-long-project-name-that-needs-clipping", "/Users/alice")).toBe("…ct-name-that-needs-clipping");
    expect(shortWorkspacePath("/home/alice/projects/app", "/home/alice/")).toBe("~/projects/app");
    expect(shortWorkspacePath("/home/user/projects/app", "/home/u/")).toBe("/home/user/projects/app");
  });
});

describe("StatusBar — pure helpers still exported for /overview", () => {
  it("fmtTokens/fmtCost humanize the HUD metrics (premium, not debug-style)", () => {
    expect(fmtTokens(840)).toBe("840");
    expect(fmtTokens(1540)).toBe("1.5k");
    expect(fmtTokens(21360)).toBe("21k");
    expect(fmtTokens(1_250_000)).toBe("1.3M");
    expect(fmtCost(0)).toBe("$0.00");
    expect(fmtCost(0.0034)).toBe("<$0.01"); // sub-cent doesn't read as $0.0000
    expect(fmtCost(0.0934)).toBe("$0.09");
    expect(fmtCost(0.21)).toBe("$0.21");
  });

  it("permissionModeChipLabel still translates the machine ids for /status", () => {
    expect(permissionModeChipLabel("full-access")).toBe("rarely asks");
    expect(permissionModeChipLabel("default")).toBe("asks first");
    expect(permissionModeChipLabel("read-only")).toBe("read only");
    expect(permissionModeChipLabel("auto-edit")).toBe("edits without asking");
  });
});

describe("StatusBar — one row, and two where the window is too narrow for it", () => {
  const full = baseStatus({ providerId: "anthropic", branch: "main", mode: "on-request", inputTokens: 12500, outputTokens: 840, costUsd: 0.21, costPriced: true, contextUsed: 18000, contextMax: 200000, bgTasks: 1 });
  for (const columns of [160, 100, 96, 80, 60, 40, 30]) {
    const rows = columns < ONE_ROW_FROM_COLUMNS ? 2 : 1;
    it(`renders exactly ${rows} at columns=${columns}`, () => {
      const frame = render(<StatusBar theme={defaultTuiTheme} status={full} columns={columns} />).lastFrame() ?? "";
      const lines = frame.split("\n").filter((l) => l.trim().length > 0);
      expect(lines).toHaveLength(rows);
      expect(plain(frame)).toContain("Opus 4.8");
      expect(plain(frame)).toMatch(/asks first.*91% (?:of context )?left/su);
      for (const line of lines) expect(plain(line).length).toBeLessThanOrEqual(columns);
      const low = plain(render(<StatusBar theme={defaultTuiTheme} status={full} columns={columns} rows={12} />).lastFrame() ?? "");
      expect(low.split("\n")).toHaveLength(1);
      expect(low).toContain("asks first");
    });
  }
});

describe("context figure labelling with /verbose (WOW-4)", () => {
  it("marks the HUD percentage as estimated until provider usage confirms it", () => {
    const estimated = render(
      <StatusBar
        theme={defaultTuiTheme}
        details
        columns={80}
        status={baseStatus({
          contextUsed: 42000,
          contextMax: 100000,
          contextSegments: { system: 1000, pins: 0, history: 40000, toolSchemas: 1000, estimated: true },
        })}
      />
    );
    expect(plain(estimated.lastFrame() ?? "")).toContain("~60% of context left");

    const confirmed = render(
      <StatusBar
        theme={defaultTuiTheme}
        details
        columns={80}
        status={baseStatus({
          contextUsed: 42000,
          contextMax: 100000,
          contextSegments: { system: 1000, pins: 0, history: 40000, toolSchemas: 1000, estimated: false },
        })}
      />
    );
    expect(plain(confirmed.lastFrame() ?? "")).toContain("58% of context left");
    expect(plain(confirmed.lastFrame() ?? "")).not.toContain("~58%");
  });

  it("labels the percentage so a first-time reader knows what it measures", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        details
        columns={80}
        status={baseStatus({ contextUsed: 42000, contextMax: 100000 })}
      />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("58% of context left");
  });

  it("BUG-014: hides ctx% when running in keylessFallback ('no model yet') mode", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        details
        columns={100}
        status={baseStatus({ model: "echo", keylessFallback: true, contextUsed: 2048, contextMax: 12800 })}
      />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("no model yet");
    expect(frame).not.toContain("ctx");
  });
});

describe("StatusBar — /statusline off (OMEGA-QA-020)", () => {
  const base = {
    model: "echo", sandbox: false, turn: 1, inputTokens: 0, outputTokens: 0,
    costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready",
    contextUsed: 1000, contextMax: 10_000
  } as const;

  it("paints the HUD when the flag is absent (every surface that never sets it)", () => {
    const { lastFrame } = render(<StatusBar theme={defaultTuiTheme} status={{ ...base }} columns={80} />);
    expect(lastFrame()).toContain("echo");
  });

  it("paints the HUD when the flag is on", () => {
    const { lastFrame } = render(<StatusBar theme={defaultTuiTheme} status={{ ...base, statusline: true }} columns={80} />);
    expect(lastFrame()).toContain("echo");
  });

  /** The words of a row, whatever stands between them. */
  const told = (row: string): string => row.trim().replace(/^● /u, "").replace(/ [━─]+/u, "").replace(/ {2,}/gu, " · ").trim();

  it("keeps the first row whole when the flag is off: the level, what runs and the context have no switch", () => {
    for (const [mode, words] of [["default", "asks first"], ["auto-edit", "⏵⏵ accept edits"], ["plan", "plan mode"], ["full-access", "⏵⏵ rarely asks"]] as const) {
      const running = { ...NOTHING_RUNS, works: [{ label: "npm run dev", since: Date.now() - 65_000 }] };
      const { lastFrame } = render(<StatusBar theme={defaultTuiTheme} status={{ ...base, statusline: false, mode }} columns={80} running={running} />);
      expect(told(plain(lastFrame() ?? ""))).toBe(`${words} · npm run dev, 1m · echo · 90% left`);
    }
  });

  it("says less when the flag is off: the folder, the branch and the model stay, and a warning", () => {
    const status = { ...base, mode: "default", workspacePath: "/work/shop", branch: "main", usedUsd: 1.84, effort: "high", effortLevels: ["low", "high"] };
    const row = (more: object): string => told(plain(render(<StatusBar theme={defaultTuiTheme} status={{ ...status, ...more }} columns={100} />).lastFrame() ?? ""));
    expect(row({})).toBe("asks first (shift+tab) · shop · main · echo · high · 90% left · $1.84");
    expect(row({ statusline: false })).toBe("asks first (shift+tab) · shop · main · echo · 90% left");
    expect(row({ statusline: false, gateway: { authenticated: true, balanceUsd: 0.4 } })).toBe("asks first (shift+tab) · gateway credit $0.40 · shop · main · echo · 90% left");
  });
});


describe("StatusBar names the resolved model with the name typed beside it", () => {
  it("--model fable: the row reads `Fable 5.1`, and a typed name that says something else stands beside it", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ model: "claude-fable-5-1", requestedModel: { name: "fable", model: "claude-fable-5-1" } })}
        columns={120}
      />
    );
    expect(plain(lastFrame() ?? "")).toContain("Fable 5.1");
    expect(plain(lastFrame() ?? "")).not.toContain("(from ");
    const best = render(<StatusBar theme={defaultTuiTheme} status={baseStatus({ model: "claude-fable-5-1", requestedModel: { name: "best", model: "claude-fable-5-1" } })} columns={120} />);
    expect(plain(best.lastFrame() ?? "")).toContain("Fable 5.1 (from best)");
  });

  it("control: a full id typed as itself, and a typed name another switch has replaced, show the name alone", () => {
    for (const status of [
      baseStatus({ model: "claude-fable-5-1" }),
      // The name typed named claude-fable-5-1; the session now runs claude-opus-4-8, so the suffix no longer applies.
      baseStatus({ model: "claude-opus-4-8", requestedModel: { name: "fable", model: "claude-fable-5-1" } })
    ]) {
      const { lastFrame } = render(<StatusBar theme={defaultTuiTheme} status={status} columns={120} />);
      const frame = plain(lastFrame() ?? "");
      expect(frame).toContain(status.model === "claude-fable-5-1" ? "Fable 5.1" : "Opus 4.8");
      expect(frame).not.toContain("(from ");
    }
  });
});

describe("StatusBar — how the last busy period ended", () => {
  it("shows the settled summary at the left of the idle line, in place of a plain closing label", () => {
    for (const statusLabel of ["ready", "interrupted", "failed"]) {
      const { lastFrame } = render(
        <StatusBar details theme={defaultTuiTheme} status={baseStatus({ statusLabel })} columns={120} settle={{ text: "✓ done in 12s · 3 tools", details: "✓ done in 12s · 3 tools · ~1.2k tokens", outcome: "done" }} />
      );
      const frame = plain(lastFrame() ?? "");
      expect(frame).toContain("✓ done in 12s · 3 tools");
      expect(frame).toContain("~1.2k tokens");
      expect(frame).not.toContain(statusLabel === "ready" ? "ready" : `${statusLabel} ·`);
    }
  });

  it("comes last, and gives way before the model, the level and how full the chat is", () => {
    const status = baseStatus({
      mode: "full-access",
      contextUsed: 72_000,
      contextMax: 100_000,
      gateway: { authenticated: true, userName: "Ada", orgName: "Acme", balanceUsd: 12.5, sessionSpendUsd: 0.25 },
    });
    for (const columns of [40, 80]) {
      const { lastFrame } = render(
        <StatusBar details theme={defaultTuiTheme} status={status} columns={columns} settle={{ text: "✗ failed after 4s — the provider is overloaded", outcome: "failed" }} />
      );
      const frame = plain(lastFrame() ?? "");
      expect(frame.split("\n")).toHaveLength(2);
      if (columns === 80) {
        expect(frame).toContain("rarely asks");
        expect(frame).toContain("28% of context left");
        expect(frame.indexOf("28% of context left")).toBeLessThan(frame.indexOf("✗ failed") === -1 ? Number.POSITIVE_INFINITY : frame.indexOf("✗ failed"));
      }
      expect(frame).toContain("Opus 4.8");
    }
    const wide = plain(render(
      <StatusBar details theme={defaultTuiTheme} status={status} columns={200} settle={{ text: "✗ failed after 4s — the provider is overloaded", outcome: "failed" }} />
    ).lastFrame() ?? "");
    expect(wide.split("\n")[1]).toContain("✗ failed after 4s — the provider is overloaded");
  });

  it("never covers a more useful idle label, and never shows while busy", () => {
    const hint = render(
      <StatusBar details theme={defaultTuiTheme} status={baseStatus({ statusLabel: "no backend" })} columns={120} settle={{ text: "✗ failed after 1s", outcome: "failed" }} />
    );
    expect(plain(hint.lastFrame() ?? "")).toContain("no backend");
    expect(plain(hint.lastFrame() ?? "")).not.toContain("failed after");
    const busy = render(
      <StatusBar details theme={defaultTuiTheme} status={baseStatus({ busy: true, statusLabel: "thinking" })} columns={120} settle={{ text: "■ interrupted after 9s", outcome: "interrupted" }} />
    );
    expect(plain(busy.lastFrame() ?? "")).not.toContain("interrupted after");
  });
});

describe("the name of a model in the bottom line", () => {
  it("says whose free model it is", () => {
    expect(modelOnScreen({ model: "openrouter/free" })).toBe("OpenRouter free");
    expect(modelOnScreen({ model: "openai/gpt-6-luna" })).toBe("GPT 6 Luna");
  });

  it("keeps claude- prefix on custom proxy model ids while shortening known Claude families", () => {
    expect(modelLabel("claude-proxy-opus")).toBe("claude-proxy-opus");
    expect(modelOnScreen({ model: "claude-proxy-opus" })).toBe("claude-proxy-opus");
    expect(modelLabel("claude-custom-1")).toBe("claude-custom-1");
    expect(modelLabel("claude-opus-5-6")).toBe("opus-5-6");
    expect(modelOnScreen({ model: "claude-opus-5-6" })).toBe("Opus 5.6");
    expect(modelLabel("claude-3-5-sonnet-20241022")).toBe("3-5-sonnet-20241022");
  });
});

describe("StatusBar persistent GOAL badge", () => {
  it("shows compact GOAL badge ONLY when active/verifying/paused/recovering and fits 80x24, 140x42, and 240x55", () => {
    expect(activeGoalStatusBadge(undefined)).toBeUndefined();
    expect(activeGoalStatusBadge(createActiveGoalSnapshot({ objective: "done", status: "completed" }))).toBeUndefined();
    expect(activeGoalStatusBadge(createActiveGoalSnapshot({ objective: "stopped", status: "stopped" }))).toBeUndefined();

    const activeGoal = createActiveGoalSnapshot({
      objective: "Migrate checkout routes",
      status: "active",
      iteration: 4,
      maxIterations: 12,
      milestones: [
        { id: "m1", label: "a", status: "completed" },
        { id: "m2", label: "b", status: "pending" },
      ],
    });
    for (const cols of [80, 140, 240]) {
      const { lastFrame } = render(
        <StatusBar
          theme={defaultTuiTheme}
          status={baseStatus({ mode: "default", contextUsed: 42000, contextMax: 100000, activeGoal })}
          columns={cols}
        />,
      );
      const frame = plain(lastFrame() ?? "");
      expect(frame).toContain("● GOAL");
      for (const line of frame.split("\n")) {
        expect(line.length).toBeLessThanOrEqual(cols);
      }
    }

    const pausedGoal = createActiveGoalSnapshot({ objective: "Migrate checkout routes", status: "paused", iteration: 4 });
    const paused = render(
      <StatusBar theme={defaultTuiTheme} status={baseStatus({ mode: "default", activeGoal: pausedGoal })} columns={80} />,
    );
    expect(plain(paused.lastFrame() ?? "")).toMatch(/○ (?:GOAL )?PAUSED/);

    const verifyingGoal = createActiveGoalSnapshot({ objective: "Migrate checkout routes", status: "verifying", iteration: 4 });
    const verifying = render(
      <StatusBar theme={defaultTuiTheme} status={baseStatus({ mode: "default", activeGoal: verifyingGoal })} columns={80} />,
    );
    expect(plain(verifying.lastFrame() ?? "")).toMatch(/◇ (?:GOAL )?VERIFY/);
  });
});
