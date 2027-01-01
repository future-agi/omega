import { readFileSync } from "node:fs";
import { createActiveGoalSnapshot, type ActiveGoalSnapshot } from "@omega/core/goal-loop-policy";
import { render } from "ink-testing-library";
import { describe, expect, it } from "vitest";
import { cellWidth } from "../../cell-width.js";
import { insideMargins } from "../page.js";
import { defaultTuiTheme } from "../theme.js";
import { ActiveGoalBanner, buildActiveGoalBannerLayout } from "./ActiveGoalBanner.tsx";

const ESC = String.fromCharCode(27);
const ANSI_SGR_RE = new RegExp(`${ESC}\\[[0-9;]*m`, "g");
const plain = (frame: string): string => frame.replace(ANSI_SGR_RE, "");

const IN_MENLO = new Set("±·–—“”‘’•…›↑→↓←↩⇒⇧⌃⌥⏎─│┌└◇●○▸⚠⚡✓✗✕✶×");

function sampleGoal(overrides: Partial<ActiveGoalSnapshot> = {}): ActiveGoalSnapshot {
  const base = createActiveGoalSnapshot({
    objective:
      "Migrate all 40 checkout routes to the v2 cart API and keep all integration tests green",
    title: "Migrate checkout routes to v2 cart API",
    status: "active",
    iteration: 4,
    maxIterations: 12,
    startedAt: "2027-01-01T10:00:00.000Z",
    lastProgressAt: "2027-01-01T10:14:20.000Z",
    elapsedMs: 860_000,
    milestones: [
      { id: "m1", label: "Routes 1-10", status: "completed" },
      { id: "m2", label: "Routes 11-20", status: "completed" },
      { id: "m3", label: "Routes 21-30", status: "completed" },
      { id: "m4", label: "Routes 31-40", status: "in_progress" },
      { id: "m5", label: "Integration tests", status: "pending" },
    ],
    mode: "autonomous",
  });
  return { ...base, ...overrides };
}

describe("ActiveGoalBanner", () => {
  it("renders nothing when no goal is active or when goal is completed/stopped/failed", () => {
    for (const status of [undefined, "completed", "stopped", "failed"] as const) {
      const goal = status === undefined ? undefined : sampleGoal({ status });
      const { lastFrame } = render(
        <ActiveGoalBanner
          theme={defaultTuiTheme}
          goal={goal}
          columns={140}
          nowMs={Date.parse("2027-01-01T10:14:20.000Z")}
        />,
      );
      expect(plain(lastFrame() ?? "")).toBe("");
    }
  });

  it("renders distinct pills, elapsed timer, iteration, milestone ratio, and action cues at 140x42", () => {
    const nowMs = Date.parse("2027-01-01T10:14:20.000Z");

    const active = render(
      <ActiveGoalBanner
        theme={defaultTuiTheme}
        goal={sampleGoal({ status: "active" })}
        columns={140}
        nowMs={nowMs}
      />,
    );
    const activeFrame = plain(active.lastFrame() ?? "");
    expect(activeFrame).toContain("● GOAL ACTIVE");
    expect(activeFrame).toContain("Migrate checkout routes to v2 cart API");
    expect(activeFrame).toContain("iter 4/12 · 14m 20s · 3/5");
    expect(activeFrame).toContain("/goal status · /goal stop");
    expect(activeFrame.split("\n")).toHaveLength(1);

    const verifying = render(
      <ActiveGoalBanner
        theme={defaultTuiTheme}
        goal={sampleGoal({ status: "verifying" })}
        columns={140}
        nowMs={nowMs}
      />,
    );
    expect(plain(verifying.lastFrame() ?? "")).toContain("◇ GOAL VERIFYING");

    const paused = render(
      <ActiveGoalBanner
        theme={defaultTuiTheme}
        goal={sampleGoal({ status: "paused" })}
        columns={140}
        nowMs={nowMs}
      />,
    );
    const pausedFrame = plain(paused.lastFrame() ?? "");
    expect(pausedFrame).toContain("○ GOAL PAUSED");
    expect(pausedFrame).toContain("/goal resume · /goal stop");

    const recovering = render(
      <ActiveGoalBanner
        theme={defaultTuiTheme}
        goal={sampleGoal({ status: "recovering" })}
        columns={140}
        nowMs={nowMs}
      />,
    );
    expect(plain(recovering.lastFrame() ?? "")).toContain("⚠ GOAL RECOVERING");
  });

  it("fits strictly within 80x24, 140x42, and 240x55 columns with zero wrapping or overflow", () => {
    const nowMs = Date.parse("2027-01-01T10:14:20.000Z");
    const goal = sampleGoal({
      title:
        "Migrate every single checkout, billing, subscription, invoice, and receipt route to v2",
    });

    for (const cols of [80, 128, 140, 240]) {
      const layout = buildActiveGoalBannerLayout(goal, cols, nowMs);
      expect(layout).toBeDefined();
      expect(cellWidth(layout!.plainText)).toBeLessThanOrEqual(insideMargins(cols));

      const { lastFrame } = render(
        <ActiveGoalBanner theme={defaultTuiTheme} goal={goal} columns={cols} nowMs={nowMs} />,
      );
      const lines = plain(lastFrame() ?? "").split("\n");
      expect(lines).toHaveLength(1);
      expect(cellWidth(lines[0]!)).toBeLessThanOrEqual(cols);
    }
  });

  it("uses only Menlo-safe Unicode glyphs across ActiveGoalBanner.tsx", () => {
    const source = readFileSync(new URL("./ActiveGoalBanner.tsx", import.meta.url), "utf8");
    const nonAscii = [...source]
      .filter((ch) => ch.codePointAt(0)! > 0x7f)
      .filter((ch) => !IN_MENLO.has(ch));
    expect(nonAscii).toEqual([]);
  });
});
