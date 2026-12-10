import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { StatusBar, fmtTokens, fmtCost, permissionModeChipLabel } from "./StatusBar.js";
import { defaultTuiTheme } from "../theme.js";
import { TUI_SPINNER_FRAMES } from "../theme.js";
import type { TuiStatus } from "../types.js";

/** Strip ANSI escapes so assertions on pressure-colored composites work on the plain text. */
function plain(frame: string): string {
  // eslint-disable-next-line no-control-regex
  return frame.replace(/\[[0-9;]*m/g, "");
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

describe("StatusBar (Ink HUD) — CALM DEFAULT essential-only line", () => {
  it("idle renders `<model> · <pct>%` and NOTHING of the retired segments", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ contextUsed: 42000, contextMax: 100000 })}
        columns={120}
      />
    );
    const frame = plain(lastFrame() ?? "");
    // Essential-only: model (claude- stripped) and the context percentage.
    expect(frame).toContain("opus-4-8");
    expect(frame).not.toContain("claude-opus-4-8");
    expect(frame).toContain("42%");
    // Retired: no bar chars, no token total, no sandbox/asks-first chips, no idle "ready".
    expect(frame).not.toContain("█");
    expect(frame).not.toContain("░");
    expect(frame).not.toContain("tok");
    expect(frame).not.toContain("sandboxed");
    expect(frame).not.toContain("asks first");
    expect(frame).not.toContain("ready");
  });

  it("the context % is a BARE pressure-colored number — no bar glyphs", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ contextUsed: 42000, contextMax: 100000 })}
        columns={120}
      />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("42%");
    expect(frame).not.toContain("█");
    expect(frame).not.toContain("░");
  });

  it("busy shows NO spinner/label in the status line (the WorkingIndicator owns the animated 'thinking') — just model + %", () => {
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
    expect(frame).toContain("opus-4-8");
    expect(frame).toContain("42%");
    // Exercises clear-on-unmount and stops the live interval from holding the test open.
    unmount();
  });

  it("a non-'ready' idle status label (e.g. interrupted) still shows", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ busy: false, statusLabel: "interrupted" })}
        columns={120}
      />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("interrupted");
    expect(frame).toContain("opus-4-8");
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
    expect(frame).toContain("opus-4-8");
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
    expect(frame).toContain("no model — /login");
    expect(frame).not.toContain("echo");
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

  it("never shows cost or token totals in the always-on line — both live behind /overview", () => {
    const priced = baseStatus({ costPriced: true, costUsd: 0.0123, inputTokens: 12500, outputTokens: 840 });
    const frame = plain(render(<StatusBar theme={defaultTuiTheme} status={priced} columns={120} />).lastFrame() ?? "");
    expect(frame).not.toContain("$");
    expect(frame).not.toContain("tok");
    // Model is never gated — present on a narrow terminal too.
    const narrow = plain(render(<StatusBar theme={defaultTuiTheme} status={priced} columns={40} />).lastFrame() ?? "");
    expect(narrow).toContain("opus-4-8");
  });

  it("stays silent about the sandbox — 'sandboxed' moved to /status (the danger state screams via full-access)", () => {
    const on = plain(render(
      <StatusBar theme={defaultTuiTheme} status={baseStatus({ sandbox: true })} columns={120} />
    ).lastFrame() ?? "");
    expect(on).not.toContain("sandbox");
  });

  it("keeps the FULL-ACCESS danger tag always-on — it screams with ⚠ + plain words", () => {
    const { lastFrame } = render(
      <StatusBar theme={defaultTuiTheme} status={baseStatus({ mode: "full-access" })} columns={120} />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("full access"); // plain words, not the full-access machine id
    expect(frame).not.toContain("full-access");
    expect(frame).toContain("⚠");
  });

  it("shows NO chip for the calm permission modes — 'asks first'/'auto-edit' left the always-on line", () => {
    for (const mode of ["default", "on-request", "auto-edit", "read-only"]) {
      const frame = plain(render(
        <StatusBar theme={defaultTuiTheme} status={baseStatus({ mode })} columns={120} />
      ).lastFrame() ?? "");
      expect(frame).not.toContain("asks first");
      expect(frame).not.toContain("auto-edit");
      // The model is still there — only the mode chip is gone.
      expect(frame).toContain("opus-4-8");
    }
  });

  it("does not render a persistent society/agents tag on the calm line", () => {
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
    expect(permissionModeChipLabel("full-access")).toBe("⚠ full access");
    expect(permissionModeChipLabel("default")).toBe("asks first");
    expect(permissionModeChipLabel("read-only")).toBe("read-only");
  });
});

describe("StatusBar — single clipped line (never wraps mid-word)", () => {
  const full = baseStatus({ providerId: "anthropic", branch: "main", mode: "on-request", inputTokens: 12500, outputTokens: 840, costUsd: 0.21, costPriced: true, contextUsed: 18000, contextMax: 200000, bgTasks: 1 });
  for (const columns of [100, 96, 80, 60]) {
    it(`renders exactly one line at columns=${columns}`, () => {
      const frame = render(<StatusBar theme={defaultTuiTheme} status={full} columns={columns} />).lastFrame() ?? "";
      const lines = frame.split("\n").filter((l) => l.trim().length > 0);
      expect(lines).toHaveLength(1);
      expect(plain(frame)).toContain("opus-4-8");
      expect(plain(lines[0] ?? "").length).toBeLessThanOrEqual(columns);
    });
  }
});

describe("context figure labelling (WOW-4)", () => {
  it("labels the percentage `ctx N%` so a first-time reader knows what it measures", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        columns={80}
        status={baseStatus({ contextUsed: 42000, contextMax: 100000 })}
      />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("ctx 42%");
  });

  it("BUG-014: hides ctx% when running in keylessFallback ('no model — /login') mode", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        columns={100}
        status={baseStatus({ model: "echo", keylessFallback: true, contextUsed: 2048, contextMax: 12800 })}
      />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("no model — /login");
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

  it("renders NOTHING when the flag is off — the receipt and the footer agree", () => {
    const { lastFrame } = render(<StatusBar theme={defaultTuiTheme} status={{ ...base, statusline: false }} columns={80} />);
    expect((lastFrame() ?? "").trim()).toBe("");
  });

  it("keeps the full-access danger tag visible when the flag is off — and nothing else", () => {
    const { lastFrame } = render(
      <StatusBar theme={defaultTuiTheme} status={{ ...base, statusline: false, mode: "full-access" }} columns={80} />
    );
    const frame = plain(lastFrame() ?? "");
    expect(frame).toContain("⚠ full access");
    expect(frame).not.toContain("echo");
    expect(frame).not.toContain("ctx");
  });

  it("hides every other permission mode with the rest of the HUD", () => {
    for (const mode of ["default", "auto-edit", "plan"] as const) {
      const { lastFrame } = render(
        <StatusBar theme={defaultTuiTheme} status={{ ...base, statusline: false, mode }} columns={80} />
      );
      expect((lastFrame() ?? "").trim()).toBe("");
    }
  });
});


describe("StatusBar names the resolved model with the name typed beside it", () => {
  it("--model fable: the HUD reads `fable-5-1 (from fable)`, the compact id then the name typed", () => {
    const { lastFrame } = render(
      <StatusBar
        theme={defaultTuiTheme}
        status={baseStatus({ model: "claude-fable-5-1", requestedModel: { name: "fable", model: "claude-fable-5-1" } })}
        columns={120}
      />
    );
    expect(plain(lastFrame() ?? "")).toContain("fable-5-1 (from fable)");
  });

  it("control: a full id typed as itself, and a typed name another switch has replaced, show the compact id alone", () => {
    for (const status of [
      baseStatus({ model: "claude-fable-5-1" }),
      // The name typed named claude-fable-5-1; the session now runs claude-opus-4-8, so the suffix no longer applies.
      baseStatus({ model: "claude-opus-4-8", requestedModel: { name: "fable", model: "claude-fable-5-1" } })
    ]) {
      const { lastFrame } = render(<StatusBar theme={defaultTuiTheme} status={status} columns={120} />);
      const frame = plain(lastFrame() ?? "");
      expect(frame).toContain(status.model.replace(/^claude-/u, ""));
      expect(frame).not.toContain("(from ");
    }
  });
});
