import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import type { SocietyBoardEvent } from "@omega/studio-protocol";
import type { SocietyTree } from "../../../society/contract.js";
import { splitDockBudget } from "../background-tray.js";
import { formatBoardHandoffLine } from "../society-narration.js";
import { defaultTuiTheme } from "../theme.js";
import { teamBlock } from "../team-draw.js";
import { TeamBoardModel } from "../team-rows.js";
import {
  buildSwarmCardViewModel,
  collectSwarmHandoffs,
  SocietyLiveCard,
} from "./SocietyLiveCard.js";

describe("SocietyLiveCard & Interface Contract #8", () => {
  it("consumes live inter-agent handoffs from BOTH TeamBoardModel.event(board.finding|board.message) and SocietyTree.messages without duplicates", () => {
    const start = 1_735_600_000_000;
    const now = start + 72_000; // 1m 12s
    const board = new TeamBoardModel(
      "Audit Series A fundraise pipeline & verify Q4 ARR metrics",
      start,
    );

    const makeEv = (
      seq: number,
      kind: string,
      metadata: NonNullable<SocietyBoardEvent["metadata"]>,
    ): SocietyBoardEvent => ({
      protocol: "omega-society-tree-event/v0",
      runId: "run-swv2",
      sequence: seq,
      timestamp: new Date(start + seq * 1000).toISOString(),
      kind,
      nodeId: "root",
      metadata,
    });

    board.event(makeEv(1, "agent.society.expanded", { goal: "Audit Series A fundraise pipeline" }));
    for (let i = 1; i <= 12; i += 1) {
      board.event(
        makeEv(1 + i, "agent.task.delegated", {
          memberId: i <= 6 ? `researcher-${i}` : `analyst-${i - 6}`,
          role: i <= 6 ? "researcher" : "analyst",
          objective: `Workstream ${i}`,
        }),
      );
    }
    // 4 done, 8 working, 0 failed -> total 12
    for (let i = 1; i <= 4; i += 1) {
      board.event(
        makeEv(20 + i, "agent.task.completed", {
          memberId: `analyst-${i}`,
          ok: true,
          summary: `Verified cohort ${i}`,
        }),
      );
    }

    // TeamWatchEvent active step + model
    board.watch({
      kind: "step",
      id: "st-1",
      at: start + 30_000,
      of: { runId: "run-swv2", teamId: "root", memberId: "researcher-2", task: "Workstream 2" },
      words: { doing: "searching", did: "searched", subject: 'mcp:superhuman "Hermes"' },
    });

    // Interface Contract #8: board.finding & board.message via TeamBoardModel.event()
    board.event(
      makeEv(30, "board.finding", {
        author: "researcher-2",
        finding: "found 7 warm investors",
        topic: "investors",
      }),
    );
    board.event(
      makeEv(31, "board.message", {
        from: "analyst-1",
        to: "researcher-3",
        message: "verify ARR",
      }),
    );
    // Direct SocietyBoard.onMessage hook
    board.onMessage({
      from: "researcher-3",
      to: "board",
      text: "Q4 ARR reconciled to $4.82M against Stripe ledger",
      at: start + 45_000,
    });

    // SocietyTree.messages (including one duplicate of board.finding and one new message)
    const tree: SocietyTree = {
      rootId: "root",
      nodes: new Map(),
      totalAgents: 12,
      totalTools: 28,
      startedAt: start,
      messages: [
        {
          from: "researcher-2",
          to: "board",
          content: "found 7 warm investors",
          at: start + 30_000,
        },
        {
          from: "analyst-2",
          to: "writer-1",
          content: "attach retention table to appendix",
          at: start + 50_000,
        },
      ],
    };

    const handoffs = collectSwarmHandoffs(board, tree, 6);
    // Deduplicated: 4 unique handoffs total
    expect(handoffs).toHaveLength(4);
    expect(handoffs.map((h) => `${h.from} → ${h.to}: ${h.content}`)).toEqual([
      "researcher-2 → board: found 7 warm investors",
      "analyst-1 → researcher-3: verify ARR",
      "researcher-3 → board: Q4 ARR reconciled to $4.82M against Stripe ledger",
      "analyst-2 → writer-1: attach retention table to appendix",
    ]);
    expect(formatBoardHandoffLine(handoffs[0]!)).toBe(
      "researcher-2 → board: found 7 warm investors",
    );

    // applyTree also ingests tree.messages cleanly without duplicating across repeated snapshots
    board.applyTree(tree, now);
    board.applyTree(tree, now + 1000);
    expect(
      board.boardFeed.filter((e) => e.content === "attach retention table to appendix"),
    ).toHaveLength(1);

    // teamBlock surfaces live board handoff lines
    const blockText = teamBlock(board, now, { columns: 130, rows: 36 }, "Ctrl+O")
      .map((l) => l.row.map((p) => p.text).join(""))
      .join("\n");
    expect(blockText).toContain("researcher-3 → board:");

    const { lastFrame, unmount } = render(
      <SocietyLiveCard
        theme={defaultTuiTheme}
        board={board}
        tree={tree}
        now={now}
        columns={120}
        maxDockRows={5}
        processes={[
          {
            id: "p1",
            label: "pnpm test",
            detail: "@omega/cli",
            status: "running",
            elapsedMs: 18_000,
          },
        ]}
        motion="off"
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Audit Series A fundraise pipeline");
    expect(frame).toContain("8 working · 4 done · 0 failed / 12 agents · 1m 12s");
    expect(frame).toContain("├─");
    expect(frame).toContain("└─");
    expect(frame).toContain("researcher-2 → board: found 7 warm investors");
    expect(frame).toContain("analyst-1 → researcher-3: verify ARR");
    expect(frame).toContain("Processes");
    expect(frame).toContain("pnpm test");
    unmount();
  });

  it("bounds scrollback strictly for a 100-agent swarm and splits dock budget fairly", () => {
    expect(splitDockBudget(6, 100, 3)).toEqual({ agents: 4, processes: 2 });
    expect(splitDockBudget(6, 100, 0)).toEqual({ agents: 6, processes: 0 });
    expect(splitDockBudget(6, 2, 10)).toEqual({ agents: 2, processes: 4 });

    const start = 1_735_600_000_000;
    const agents = Array.from({ length: 100 }, (_, i) => ({
      id: `worker-${i + 1}`,
      label: `worker-${i + 1}`,
      status: (i < 60 ? "running" : i < 98 ? "ok" : "failed") as "running" | "ok" | "failed",
      lastTool: i % 2 === 0 ? "mcp__superhuman__search" : "terminal_exec",
      activity: `task ${i + 1}`,
      toolCount: 3,
      startedAt: start,
    }));
    const tree: SocietyTree = {
      rootId: "root",
      nodes: new Map([
        [
          "root",
          {
            id: "root",
            title: "100-agent security sweep",
            status: "running",
            agents,
            childIds: [],
          },
        ],
      ]),
      totalAgents: 100,
      totalTools: 300,
      startedAt: start,
      messages: [
        { from: "worker-1", to: "board", content: "audited 24 endpoints", at: start + 10_000 },
      ],
    };

    const vm = buildSwarmCardViewModel({ tree, now: start + 45_000, maxDockRows: 6 });
    expect(vm.total).toBe(100);
    expect(vm.working).toBe(60);
    expect(vm.done).toBe(38);
    expect(vm.failed).toBe(2);
    expect(vm.visibleWorkers).toHaveLength(6);
    expect(vm.hiddenWorkers).toBe(94);
    // Failed workers surface first so errors are never hidden among 100 agents
    expect(vm.visibleWorkers[0]!.state).toBe("failed");
    expect(vm.visibleWorkers[1]!.state).toBe("failed");

    const { lastFrame, unmount } = render(
      <SocietyLiveCard
        theme={defaultTuiTheme}
        tree={tree}
        now={start + 45_000}
        columns={110}
        maxDockRows={6}
        motion="off"
      />,
    );
    const lines = (lastFrame() ?? "").split("\n").filter((l) => l.trim().length > 0);
    // Bounded compact card height (header + pills + 6 workers + +94 more + board feed <= 14 lines!)
    expect(lines.length).toBeLessThanOrEqual(14);
    expect(lastFrame() ?? "").toContain("+94 more agents");
    unmount();
  });
});
