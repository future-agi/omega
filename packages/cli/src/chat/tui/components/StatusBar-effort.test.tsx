import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { StatusBar } from "./StatusBar.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiStatus } from "../types.js";

// The model-aware effort and fast-tier tags on the one-line HUD: beside the model, in words, and inside
// 80 columns with the context figure still on the row.

function plain(frame: string): string {
  // eslint-disable-next-line no-control-regex
  return frame.replace(/\[[0-9;]*m/g, "");
}

function status(overrides: Partial<TuiStatus> = {}): TuiStatus {
  return {
    model: "claude-opus-5-5",
    sandbox: false,
    turn: 1,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    costPriced: true,
    bgTasks: 0,
    busy: false,
    statusLabel: "ready",
    contextUsed: 12000,
    contextMax: 1_000_000,
    effort: "max",
    effortLevels: ["low", "medium", "high", "xhigh", "max"],
    fast: {
      label: "fast mode",
      on: true,
      tradeoff: "up to 2.5x faster output at 2x the token price, on its own rate limit",
    },
    ...overrides,
  };
}

describe("StatusBar effort and fast tags", () => {
  it("at 80 columns: model · effort · » fast on the second row", () => {
    const frame = plain(
      render(<StatusBar theme={defaultTuiTheme} status={status()} columns={80} details />).lastFrame() ??
        "",
    );
    expect(frame.split("\n")).toHaveLength(2);
    expect(frame).toContain("Opus 5.5 · max effort · » fast");
    expect(frame).toContain("99% context left");
    for (const row of frame.split("\n")) expect(row.length).toBeLessThanOrEqual(80);
  });

  it("stays quiet at the ordinary effort and with the fast tier off", () => {
    const frame = plain(
      render(
        <StatusBar
          theme={defaultTuiTheme}
          status={status({
            effort: "medium",
            fast: { label: "fast mode", on: false, tradeoff: "" },
          })}
          columns={80}
          details
        />,
      ).lastFrame() ?? "",
    );
    expect(frame).toContain("Opus 5.5");
    expect(frame).not.toContain("medium");
    expect(frame).not.toContain("fast");
  });

  it("in a narrow terminal: two rows, and the level stands first", () => {
    for (const columns of [40, 32]) {
      const frame = plain(
        render(
          <StatusBar
            theme={defaultTuiTheme}
            status={status({ mode: "full-access" })}
            columns={columns}
          />,
        ).lastFrame() ?? "",
      );
      const [first, second] = frame.split("\n");
      expect(first).toMatch(/^ {2}rarely asks · 99% (?:context )?left$/u);
      expect(second).toContain("Opus 5.5");
      expect(second!.length).toBeLessThanOrEqual(columns);
    }
  });

  it("never tags the keyless fallback", () => {
    const frame = plain(
      render(
        <StatusBar
          theme={defaultTuiTheme}
          status={status({ keylessFallback: true })}
          columns={80}
        />,
      ).lastFrame() ?? "",
    );
    expect(frame).not.toContain("» fast");
    expect(frame).not.toContain("max");
  });
});
