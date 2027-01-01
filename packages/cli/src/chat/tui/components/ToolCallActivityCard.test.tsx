import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { defaultTuiTheme } from "../theme.js";
import { LIVE_DIAMOND_SPINNER, summarizeToolActivityRun } from "../tool-progress.js";
import { formatTurnActivityBreakdown } from "../turn-summary.js";
import { ActivityLane } from "./ActivityLane.js";
import { ToolCallActivityCard } from "./ToolCallActivityCard.js";
import type { TuiTool, TuiToolCard } from "../types.js";

describe("ToolCallActivityCard (live & settled)", () => {
  it("renders live diamond spinner, active target, elapsed timer, and 2-row faded live trail", () => {
    const tools: TuiTool[] = [
      { id: "t1", name: "read_file", state: "ok", detail: "src/config.ts", elapsedMs: 120 },
      {
        id: "t2",
        name: "read_file",
        state: "ok",
        detail: "fundraise-forensic-analysis.md",
        elapsedMs: 180,
      },
      {
        id: "t3",
        name: "mcp__superhuman__search",
        state: "ok",
        detail: '"Hermes investor outreach"',
        elapsedMs: 1240,
      },
      {
        id: "t4",
        name: "terminal_exec",
        state: "running",
        detail: "pnpm --filter @omega/cli test",
        elapsedMs: 74_000,
      },
    ];
    const { lastFrame, unmount } = render(
      <ToolCallActivityCard theme={defaultTuiTheme} tools={tools} columns={110} />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain(LIVE_DIAMOND_SPINNER[0]);
    expect(frame).toContain("shell pnpm --filter @omega/cli test");
    expect(frame).toContain("1m 14s");
    // 2-row live trail shows only the 2 most recent settled steps (t2 and t3, not t1)
    expect(frame).toContain("read fundraise-forensic-analysis.md");
    expect(frame).toContain("mcp:superhuman search");
    expect(frame).not.toContain("src/config.ts");
    unmount();
  });

  it("replaces opaque command counts with structured settled breakdown + key actions + expand hint", () => {
    const tools: TuiToolCard[] = [
      ...Array.from({ length: 19 }, (_, i) => ({
        name: "terminal_exec",
        state: "ok" as const,
        detail: i === 18 ? "pnpm test --filter @omega/cli" : `rg investor part-${i}.md`,
        summary: "exit 0",
        elapsedMs: 40_000,
      })),
      {
        name: "read_file",
        state: "ok",
        detail: "fundraise-forensic-analysis.md",
        summary: "207 lines",
        elapsedMs: 120,
      },
      {
        name: "mcp__superhuman__search",
        state: "ok",
        detail: '"Hermes fundraise"',
        summary: "14 results",
        elapsedMs: 1100,
      },
      {
        name: "mcp__superhuman__get_thread",
        state: "ok",
        detail: "thread-91a",
        summary: "8 messages",
        elapsedMs: 900,
      },
      {
        name: "mcp__linear__list_issues",
        state: "ok",
        detail: "SWV2",
        summary: "5 issues",
        elapsedMs: 800,
      },
      {
        name: "mcp__granola__search",
        state: "ok",
        detail: '"Sequoia partner"',
        summary: "3 transcripts",
        elapsedMs: 1400,
      },
    ];

    const summary = summarizeToolActivityRun(tools, { elapsedMs: 829_000 });
    expect(summary.breakdownText).toBe("19 commands · 1 file read · 4 MCP calls · 13m 49s");
    expect(formatTurnActivityBreakdown({ commands: 19, reads: 1, mcpCalls: 4 }, 829_000)).toBe(
      "19 commands · 1 file read · 4 MCP calls · 13m 49s",
    );

    const { lastFrame, unmount } = render(
      <ToolCallActivityCard
        theme={defaultTuiTheme}
        tools={tools}
        elapsedMs={829_000}
        columns={110}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("✓ 19 commands · 1 file read · 4 MCP calls · 13m 49s");
    expect(frame).toContain("mcp:superhuman search");
    expect(frame).toContain("more actions");
    expect(frame).toContain("Ctrl+O details");
    unmount();
  });

  it("supports collapsed-by-default accordion while keeping failures auto-expanded", () => {
    const okTools: TuiToolCard[] = [
      { name: "read_file", state: "ok", detail: "a.ts", elapsedMs: 100 },
      { name: "terminal_exec", state: "ok", detail: "pnpm lint", elapsedMs: 2200 },
    ];
    const okRender = render(
      <ToolCallActivityCard theme={defaultTuiTheme} tools={okTools} collapsed columns={100} />,
    );
    const okFrame = okRender.lastFrame() ?? "";
    expect(okFrame).toContain("▸");
    expect(okFrame).toContain("1 command · 1 file read");
    expect(okFrame).not.toContain("├─");
    okRender.unmount();

    const failTools: TuiToolCard[] = [
      { name: "read_file", state: "ok", detail: "a.ts", elapsedMs: 100 },
      {
        name: "terminal_exec",
        state: "failed",
        detail: "pnpm test",
        summary: "exit 1 · 2 tests failed",
        elapsedMs: 3200,
      },
    ];
    const failRender = render(
      <ToolCallActivityCard theme={defaultTuiTheme} tools={failTools} collapsed columns={100} />,
    );
    const failFrame = failRender.lastFrame() ?? "";
    // Auto-expanded on failure despite collapsed={true}!
    expect(failFrame).toContain("▾");
    expect(failFrame).toContain("✗");
    expect(failFrame).toContain("exit 1 · 2 tests failed");
    failRender.unmount();
  });

  it("formats MCP tools and 2-row faded trail in ActivityLane", () => {
    const { lastFrame, unmount } = render(
      <ActivityLane
        theme={defaultTuiTheme}
        trail={[
          { id: "s1", name: "read_file", state: "ok", detail: "old.ts", elapsedMs: 100 },
          { id: "s2", name: "read_file", state: "ok", detail: "mid.ts", elapsedMs: 150 },
          {
            id: "s3",
            name: "mcp__superhuman__search",
            state: "ok",
            detail: "Hermes",
            elapsedMs: 1100,
          },
        ]}
        tools={[
          {
            id: "r1",
            name: "mcp__linear__list_issues",
            state: "running",
            detail: "SWV2",
            elapsedMs: 74_000,
          },
        ]}
        motion="off"
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("mcp:linear list issues");
    expect(frame).toContain("(1m 14s)");
    expect(frame).toContain("read mid.ts");
    expect(frame).toContain("mcp:superhuman search");
    expect(frame).not.toContain("old.ts");
    unmount();
  });
});
