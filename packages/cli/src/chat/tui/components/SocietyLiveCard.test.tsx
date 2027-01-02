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
  buildSwarmTreeNodes,
  flattenSwarmTreeNodes,
  partitionSwarmTreeRoots,
  PREVIOUS_AGENTS_GROUP_ID,
  SocietyLiveCard,
  SwarmTreeSidebar,
  type SwarmTreeNode,
} from "./SocietyLiveCard.js";
import { TEAM_PREVIOUS_AGENTS_KEY } from "../team-list.js";
import { cellWidth } from "../../cell-width.js";
import { drawTeam, FIRST_VIEW } from "../team-draw.js";
import { pressTeam } from "../team-keys.js";
import { SWARM_BOARD_RING_CAPACITY, type BoardHandoffEntry } from "../team-feed.js";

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

describe("SwarmTreeSidebar — T3-Code recursive dropdown tree + bottom Message Board", () => {
  const sampleNodes: readonly SwarmTreeNode[] = [
    {
      id: "coord-1",
      name: "coordinator",
      role: "coordinator",
      depth: 0,
      status: "working",
      model: "anthropic/claude-opus-4-6",
      effort: "high",
      currentAction: "Coordinating 3 parallel release lanes",
      elapsedMs: 134_000,
      children: [
        {
          id: "sub-backend",
          name: "backend",
          role: "implementer",
          parentId: "coord-1",
          depth: 1,
          status: "working",
          model: "claude-sonnet-4-6",
          effort: "medium",
          currentAction: "Wiring OAuth refresh endpoint",
          elapsedMs: 102_000,
          children: [
            {
              id: "subsub-jwt",
              name: "jwt-fix",
              role: "worker",
              parentId: "sub-backend",
              depth: 2,
              status: "done",
              model: "claude-haiku-4-5",
              effort: "low",
              currentAction: "18/18 auth tests green",
              elapsedMs: 38_000,
              children: [],
            },
            {
              id: "subsub-db",
              name: "db-mig",
              role: "worker",
              parentId: "sub-backend",
              depth: 2,
              status: "working",
              model: "claude-sonnet-4-6",
              effort: "medium",
              currentAction: "Running migration 042",
              elapsedMs: 54_000,
              children: [],
            },
          ],
        },
        {
          id: "sub-frontend",
          name: "frontend",
          role: "implementer",
          parentId: "coord-1",
          depth: 1,
          status: "working",
          model: "claude-sonnet-4-6",
          effort: "medium",
          currentAction: "Polishing T3 dropdown tree",
          elapsedMs: 70_000,
          children: [
            {
              id: "subsub-theme",
              name: "theme-pass",
              role: "worker",
              parentId: "sub-frontend",
              depth: 2,
              status: "waiting",
              model: "claude-haiku-4-5",
              effort: "low",
              currentAction: "Queued for contrast audit",
              elapsedMs: 12_000,
              children: [],
            },
            {
              id: "subsub-nav",
              name: "nav-tests",
              role: "worker",
              parentId: "sub-frontend",
              depth: 2,
              status: "done",
              model: "claude-haiku-4-5",
              effort: "low",
              currentAction: "Keyboard tab-focus tests green",
              elapsedMs: 28_000,
              children: [],
            },
          ],
        },
        {
          id: "sub-ci",
          name: "ci-check",
          role: "verifier",
          parentId: "coord-1",
          depth: 1,
          status: "failed",
          model: "claude-opus-4-6",
          effort: "high",
          currentAction: "Bundle cap 14.62 MB > 14.60 MB",
          elapsedMs: 22_000,
          children: [],
        },
      ],
    },
  ];

  const sampleMessages: readonly BoardHandoffEntry[] = [
    {
      no: 11,
      at: 1_735_600_010_000,
      kind: "handoff",
      from: "jwt-fix",
      to: "backend",
      content:
        "[done] Token TTL fixed and 18/18 auth tests pass across refresh and revocation paths",
      tag: "done",
    },
    {
      no: 12,
      at: 1_735_600_020_000,
      kind: "finding",
      from: "db-mig",
      to: "all",
      content:
        "Migration 042 adds composite index on (session_id, expires_at); p99 lookup dropped from 41ms to 1.4ms across 500k rows",
      tag: "finding",
    },
    {
      no: 13,
      at: 1_735_600_030_000,
      kind: "handoff",
      from: "ci-check",
      to: "coordinator",
      content:
        "[stall] Bundle size hit 14.62 MB on first pass because of static helper import; waiting on lazy load patch from @frontend before re-running full CI gate",
      tag: "stall",
    },
  ];

  const delay = () => new Promise((r) => setTimeout(r, 25));

  it("renders 3-level nested dropdown tree, model·effort pills, collapsed +N badges, and bottom Message Board", async () => {
    const flatAll = flattenSwarmTreeNodes(sampleNodes);
    expect(flatAll).toHaveLength(8);
    expect(flatAll.map((r) => r.node.depth)).toEqual([0, 1, 2, 2, 1, 2, 2, 1]);

    const { lastFrame, stdin, unmount } = render(
      <SwarmTreeSidebar
        theme={defaultTuiTheme}
        columns={76}
        rows={30}
        title="Release v1.18 Swarm"
        nodes={sampleNodes}
        messages={sampleMessages}
        now={1_735_600_134_000}
        initialCollapsed={new Set(["sub-frontend"])}
      />,
    );

    const frame1 = lastFrame() ?? "";
    expect(frame1).toContain("Release v1.18 Swarm");
    expect(frame1).toContain("▾ ● @coordinator");
    expect(frame1).toContain("[opus-4.6 · high]");
    expect(frame1).toContain("├ ▾ ● @backend");
    expect(frame1).toContain("[sonnet-4.6 · med]");
    expect(frame1).toContain("│ ├ ✓ @jwt-fix");
    expect(frame1).toContain("[haiku-4.5 · low]");
    expect(frame1).toContain("│ └ ● @db-mig");
    expect(frame1).toContain("├ ▸ ● @frontend +2");
    expect(frame1).not.toContain("@theme-pass");
    expect(frame1).toContain("└ ✗ @ci-check");
    expect(frame1).toContain("─── Message Board · 3 ");
    expect(frame1).toContain("[All]");
    expect(frame1).toContain("#11 @jwt-fix → @backend");
    expect(frame1).toContain("[done]");
    expect(frame1).toContain("#12 @db-mig → @all");
    expect(frame1).toContain("[finding]");
    expect(frame1).toContain("#13 @ci-check → @coordinator");
    expect(frame1).toContain("[stall]");

    // Down to @backend, Space collapses @backend (+2), f filters Message Board to @backend subtree!
    stdin.write("\u001b[B");
    await delay();
    stdin.write(" ");
    await delay();
    const frameCollapsed = lastFrame() ?? "";
    expect(frameCollapsed).toContain("▸ ● @backend +2");
    expect(frameCollapsed.split("Message Board")[0] ?? "").not.toContain("@db-mig");

    stdin.write("f");
    await delay();
    const frameFiltered = lastFrame() ?? "";
    expect(frameFiltered).toContain("[@backend]");
    expect(frameFiltered).toContain("Message Board · 2");
    expect(frameFiltered).not.toContain("#13 @ci-check");

    // Toggle back to All, Tab focuses bottom Message Board, Enter expands long post #13!
    stdin.write("f");
    await delay();
    stdin.write("\t");
    await delay();
    stdin.write("\r");
    await delay();
    const frameExpandedPost = lastFrame() ?? "";
    expect(frameExpandedPost).toContain("before re-running full CI gate");

    // SGR mouse click on row 4 (1-indexed: header=1,2; coord=3; backend=4) re-expands @backend!
    stdin.write("\u001b[<0;6;4M");
    await delay();
    const frameClicked = lastFrame() ?? "";
    expect(frameClicked).toContain("▾ ● @backend");
    expect(frameClicked).toContain("@jwt-fix");

    unmount();
  });

  it("bounds Message Board ring buffer strictly to 200 messages when 450 posts arrive", () => {
    const flood: BoardHandoffEntry[] = Array.from({ length: 450 }, (_, idx) => ({
      no: idx + 1,
      at: 1_735_600_000_000 + idx * 100,
      kind: idx % 2 === 0 ? "finding" : "handoff",
      from: `worker-${(idx % 4) + 1}`,
      to: "board",
      content: `Flood entry number ${idx + 1}`,
    }));
    const { lastFrame, unmount } = render(
      <SwarmTreeSidebar
        theme={defaultTuiTheme}
        columns={76}
        rows={24}
        title="Stress Swarm"
        nodes={sampleNodes}
        messages={flood}
        interactive={false}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain(`Message Board · ${SWARM_BOARD_RING_CAPACITY}`);
    expect(frame).toContain("#450 ");
    expect(frame).not.toContain("#1 ");
    unmount();
  });

  it.each([
    [80, 24],
    [140, 42],
    [240, 55],
  ])(
    "fits cleanly inside %ix%i viewport with Menlo-safe glyphs only and zero overflow",
    (cols, rows) => {
      const { lastFrame, unmount } = render(
        <SwarmTreeSidebar
          theme={defaultTuiTheme}
          columns={cols}
          rows={rows}
          title="Release v1.18 Swarm"
          nodes={sampleNodes}
          messages={sampleMessages}
          initialCollapsed={new Set(["sub-frontend"])}
          interactive={false}
        />,
      );
      const frame = lastFrame() ?? "";
      const lines = frame.split("\n");
      expect(lines.length).toBeLessThanOrEqual(rows);
      for (const line of lines) {
        expect(cellWidth(line)).toBeLessThanOrEqual(cols);
      }
      expect(frame).toContain("@coordinator");
      expect(frame).toContain("@backend");
      expect(frame).toContain("Message Board · 3");
      // Menlo-safe glyph audit (all non-ASCII code points must be Menlo BMP symbols)
      const allowedMenlo = new Set("◆◇◈●○✓✗▾▸├└│─▎•…·↑↓→›–");
      const bad = [...frame].filter(
        (ch) => (ch.codePointAt(0) ?? 0) > 0x7f && !allowedMenlo.has(ch),
      );
      expect(bad).toEqual([]);
      unmount();
    },
  );

  it("wires 3-level nested TeamBoardModel dropdown collapse/expand (Space) and board filter (F) in TeamBoard", () => {
    const start = 1_735_600_000_000;
    const board = new TeamBoardModel("Ship v1.18", start);
    let seq = 0;
    const ev = (kind: string, metadata: Record<string, unknown>) => {
      seq += 1;
      board.apply({
        protocol: "omega-society-tree-event/v0",
        runId: "r1",
        nodeId: "root",
        sequence: seq,
        timestamp: new Date(start + seq * 1_000).toISOString(),
        kind,
        metadata,
      } as Parameters<TeamBoardModel["apply"]>[0]);
    };
    ev("agent.society.expanded", { goal: "Ship v1.18" });
    ev("agent.task.delegated", {
      memberId: "coord",
      subtaskId: "s0",
      objective: "Coordinate",
      model: "claude-opus-4-6",
      effort: "high",
    });
    ev("agent.task.delegated", {
      memberId: "sub-a",
      subtaskId: "s1",
      parentId: "coord",
      objective: "Backend work",
      model: "claude-sonnet-4-6",
      effort: "medium",
    });
    ev("agent.task.delegated", {
      memberId: "subsub-a1",
      subtaskId: "s2",
      parentId: "sub-a",
      objective: "Fix JWT",
      model: "claude-haiku-4-5",
      effort: "low",
    });
    board.onMessage({
      from: "subsub-a1",
      to: "sub-a",
      text: "[done] JWT verified",
      at: start + 9_000,
    });

    const treeNodes = buildSwarmTreeNodes({ board, now: start + 15_000 });
    expect(treeNodes).toHaveLength(1);
    expect(treeNodes[0]!.children).toHaveLength(1);
    expect(treeNodes[0]!.children[0]!.children).toHaveLength(1);

    const coordId = [...board.current()].find((h) => h.memberId === "coord")!.id;
    const screen = {
      board,
      now: start + 15_000,
      columns: 140,
      rows: 42,
      controls: true,
      others: 0,
      view: { ...FIRST_VIEW, shows: "both" as const, half: "team" as const, chosen: coordId },
    };
    const expandedText = drawTeam(screen)
      .rows.map((r) => r.map((p) => p.text).join(""))
      .join("\n");
    expect(expandedText).toContain("▾ ");
    expect(expandedText).toContain("opus-4.6 · high");

    // Space collapses coord (+2 descendants!)
    const afterSpace = pressTeam(screen, " ", {});
    expect(afterSpace.view.collapsed?.has(coordId)).toBe(true);
    const collapsedText = drawTeam({ ...screen, view: afterSpace.view })
      .rows.map((r) => r.map((p) => p.text).join(""))
      .join("\n");
    expect(collapsedText).toContain("▸ ");
    expect(collapsedText).toContain("+2");

    // F toggles selected-agent Message Board filter
    const afterFilter = pressTeam({ ...screen, view: afterSpace.view }, "F", {});
    expect(afterFilter.view.boardFilter).toBe("selected");
  });

  it("groups terminal top-level subtrees into collapsible Previous agents · N sorted most-recently-finished first, while keeping active subtrees intact", async () => {
    const mixedRoots: readonly SwarmTreeNode[] = [
      ...sampleNodes,
      {
        id: "prev-older-done",
        name: "legacy-scan",
        role: "explorer",
        depth: 0,
        status: "killed",
        model: "claude-haiku-4-5",
        effort: "low",
        currentAction: "Killed by coordinator after timeout",
        startedAt: 1_735_600_000_000,
        endedAt: 1_735_600_020_000,
        elapsedMs: 20_000,
        children: [],
      },
      {
        id: "prev-mid-failed",
        name: "ci-smoke",
        role: "verifier",
        depth: 0,
        status: "failed",
        model: "claude-opus-4-6",
        effort: "high",
        currentAction: "Smoke check exited 1",
        startedAt: 1_735_600_005_000,
        endedAt: 1_735_600_050_000,
        elapsedMs: 45_000,
        children: [],
      },
      {
        id: "prev-newest-tree",
        name: "auth-audit",
        role: "reviewer",
        depth: 0,
        status: "done",
        model: "claude-sonnet-4-6",
        effort: "medium",
        currentAction: "All OAuth flows verified",
        startedAt: 1_735_600_010_000,
        endedAt: 1_735_600_090_000,
        elapsedMs: 80_000,
        children: [
          {
            id: "prev-sub-oauth",
            name: "oauth-spec",
            role: "worker",
            parentId: "prev-newest-tree",
            depth: 1,
            status: "done",
            model: "claude-haiku-4-5",
            effort: "low",
            currentAction: "Spec RFC 7636 verified",
            startedAt: 1_735_600_015_000,
            endedAt: 1_735_600_085_000,
            elapsedMs: 70_000,
            children: [
              {
                id: "prev-subsub-pkce",
                name: "pkce-test",
                role: "worker",
                parentId: "prev-sub-oauth",
                depth: 2,
                status: "done",
                model: "claude-haiku-4-5",
                effort: "low",
                currentAction: "PKCE challenge tests green",
                startedAt: 1_735_600_020_000,
                endedAt: 1_735_600_080_000,
                elapsedMs: 60_000,
                children: [],
              },
            ],
          },
        ],
      },
      {
        id: "prev-cancelled",
        name: "docs-lint",
        role: "docs",
        depth: 0,
        status: "cancelled",
        model: "claude-haiku-4-5",
        effort: "low",
        currentAction: "Opted out by user",
        startedAt: 1_735_600_008_000,
        endedAt: 1_735_600_035_000,
        elapsedMs: 27_000,
        children: [],
      },
    ];

    const part = partitionSwarmTreeRoots(mixedRoots);
    expect(part.active.map((n) => n.name)).toEqual(["coordinator"]);
    // Sorted most-recently-finished first: auth-audit (90s), ci-smoke (50s), docs-lint (35s), legacy-scan (20s)
    expect(part.previous.map((n) => n.name)).toEqual([
      "auth-audit",
      "ci-smoke",
      "docs-lint",
      "legacy-scan",
    ]);
    expect(part.previousFailedCount).toBe(1);

    const prevMessages: readonly BoardHandoffEntry[] = [
      ...sampleMessages,
      {
        no: 15,
        at: 1_735_600_051_000,
        kind: "handoff",
        from: "ci-smoke",
        to: "coordinator",
        content: "[error] Smoke test failed on missing env var",
        tag: "error",
      },
      {
        no: 16,
        at: 1_735_600_088_000,
        kind: "handoff",
        from: "pkce-test",
        to: "auth-audit",
        content: "[done] PKCE S256 verifier checks passed across 12 fixtures",
        tag: "done",
      },
    ];

    const { lastFrame, stdin, unmount } = render(
      <SwarmTreeSidebar
        theme={defaultTuiTheme}
        columns={84}
        rows={38}
        title="Release v1.18 Swarm"
        nodes={mixedRoots}
        messages={prevMessages}
        now={1_735_600_134_000}
        initialCollapsed={new Set(["sub-frontend"])}
      />,
    );

    // Collapsed by default: active @coordinator subtree stays inline (including done @jwt-fix + failed @ci-check!),
    // while terminal top-level roots sit folded inside `▸ Previous agents · 4 · 1 failed`.
    const collapsedFrame = lastFrame() ?? "";
    const collapsedTree = collapsedFrame.split("Message Board")[0] ?? "";
    expect(collapsedTree).toContain("▾ ● @coordinator");
    expect(collapsedTree).toContain("@jwt-fix");
    expect(collapsedTree).toContain("▸ Previous agents · 4 · 1 failed");
    expect(collapsedTree).not.toContain("@auth-audit");
    expect(collapsedTree).not.toContain("@legacy-scan");

    // Navigate down to `Previous agents` row (6 active rows -> 6 Down presses) and press Enter to expand in place!
    for (let i = 0; i < 6; i += 1) {
      stdin.write("\u001b[B");
      await delay();
    }
    stdin.write("\r");
    await delay();
    const expandedFrame = lastFrame() ?? "";
    const expandedTree = expandedFrame.split("Message Board")[0] ?? "";
    expect(expandedTree).toContain("▾ Previous agents · 4 · 1 failed");
    expect(expandedTree).toContain("@auth-audit");
    expect(expandedTree).toContain("@oauth-spec");
    expect(expandedTree).toContain("@pkce-test");
    expect(expandedTree).toContain("@ci-smoke");
    expect(expandedTree).toContain("@docs-lint");
    expect(expandedTree).toContain("@legacy-scan");
    // Most-recently-finished first ordering preserved in rendered output
    expect(expandedTree.indexOf("@auth-audit")).toBeLessThan(expandedTree.indexOf("@ci-smoke"));
    expect(expandedTree.indexOf("@ci-smoke")).toBeLessThan(expandedTree.indexOf("@docs-lint"));
    expect(expandedTree.indexOf("@docs-lint")).toBeLessThan(expandedTree.indexOf("@legacy-scan"));

    // Down into @auth-audit and press `f` -> filters Message Board cleanly to @auth-audit + its subtree (@pkce-test)!
    stdin.write("\u001b[B");
    await delay();
    stdin.write("f");
    await delay();
    const filteredPrev = lastFrame() ?? "";
    expect(filteredPrev).toContain("[@auth-audit]");
    expect(filteredPrev).toContain("Message Board · 1");
    expect(filteredPrev).toContain("#16 @pkce-test → @auth-audit");

    // Move back up to `Previous agents` and press Space to collapse again
    stdin.write("\u001b[A");
    await delay();
    stdin.write(" ");
    await delay();
    const reCollapsedTree = (lastFrame() ?? "").split("Message Board")[0] ?? "";
    expect(reCollapsedTree).toContain("▸ Previous agents · 4 · 1 failed");
    expect(reCollapsedTree).not.toContain("@auth-audit");
    expect(PREVIOUS_AGENTS_GROUP_ID).toBe("__previous_agents__");
    unmount();
  });

  it("supports collapsible Previous agents · N in TeamBoard (Space / Enter toggle)", () => {
    const start = 1_735_600_000_000;
    const board = new TeamBoardModel("Ship v1.18", start);
    let seq = 0;
    const ev = (kind: string, metadata: Record<string, unknown>, offsetMs = 0) => {
      seq += 1;
      board.apply({
        protocol: "omega-society-tree-event/v0",
        runId: "r-prev",
        nodeId: "root",
        sequence: seq,
        timestamp: new Date(start + offsetMs + seq * 100).toISOString(),
        kind,
        metadata,
      } as Parameters<TeamBoardModel["apply"]>[0]);
    };
    ev("agent.society.expanded", { goal: "Ship v1.18" });
    ev(
      "agent.task.delegated",
      {
        memberId: "coord",
        subtaskId: "s0",
        objective: "Active lane",
        model: "claude-opus-4-6",
        effort: "high",
      },
      1_000,
    );
    ev(
      "agent.task.delegated",
      {
        memberId: "worker-live",
        subtaskId: "s1",
        parentId: "coord",
        objective: "Active child",
        model: "claude-sonnet-4-6",
        effort: "medium",
      },
      2_000,
    );
    ev(
      "agent.task.delegated",
      {
        memberId: "done-lead",
        subtaskId: "s2",
        objective: "Finished audit",
        model: "claude-haiku-4-5",
        effort: "low",
      },
      3_000,
    );
    ev(
      "agent.task.completed",
      { memberId: "done-lead", subtaskId: "s2", ok: true, summary: "Audit done" },
      20_000,
    );
    ev(
      "agent.task.delegated",
      {
        memberId: "failed-lead",
        subtaskId: "s3",
        objective: "Failed smoke",
        model: "claude-opus-4-6",
        effort: "high",
      },
      4_000,
    );
    ev(
      "agent.task.completed",
      {
        memberId: "failed-lead",
        subtaskId: "s3",
        ok: false,
        summary: "executor-error:smoke failed",
      },
      25_000,
    );

    const screen = {
      board,
      now: start + 40_000,
      columns: 140,
      rows: 42,
      controls: true,
      others: 0,
      view: {
        ...FIRST_VIEW,
        shows: "both" as const,
        half: "team" as const,
        chosen: TEAM_PREVIOUS_AGENTS_KEY,
      },
    };
    const collapsed = drawTeam(screen)
      .rows.map((r) => r.map((p) => p.text).join(""))
      .join("\n");
    expect(collapsed).toContain("▸ Previous agents · 2 · 1 failed");
    expect(collapsed.split("MESSAGES")[0] ?? "").not.toContain("Finished audit");

    const opened = pressTeam(screen, " ", {});
    expect(opened.view.open.has(TEAM_PREVIOUS_AGENTS_KEY)).toBe(true);
    const expanded = drawTeam({ ...screen, view: opened.view })
      .rows.map((r) => r.map((p) => p.text).join(""))
      .join("\n");
    expect(expanded).toContain("▾ Previous agents · 2 · 1 failed");
    expect(expanded).toContain("Failed smoke");
    expect(expanded).toContain("Finished audit");
  });
});
