/** Background tasks on the board while they wait for their turn, from the real runtime that starts them one after the other: only the model is made up. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createOmega,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type ModelProvider,
} from "@omega/core";
import { describe, expect, it, vi } from "vitest";
import { createChatBackgroundRuntime } from "../background-runtime.js";
import { browserOriginPolicyFromConfig } from "../browser-origin-policy.js";
import { TeamBoards } from "./team-boards.js";
import { drawTeam, FIRST_VIEW, teamChatRow, type TeamView } from "./team-draw.js";
import { pressTeam } from "./team-keys.js";
import { LaneReports } from "./team-lanes.js";
import type { TeamLogPlace } from "./team-log.js";
import { cleaned } from "./team-recorded.test-helper.js";
import { stateOf, type TeamBoardModel } from "./team-rows.js";

/** Both halves beside each other: the numbers and words of the list and of the messages in one picture. */
const BOTH: TeamView = { ...FIRST_VIEW, shows: "both" };
const WISH = "please use five agents to compare these five laptops for me";
const LAPTOPS = ["MacBook Air M4", "Dell XPS 13", "Lenovo Yoga", "HP Spectre", "ASUS Zenbook"];
const MINUTE = 60_000;

const text = (row: readonly { readonly text: string }[]): string =>
  row.map((piece) => piece.text).join("");
function drawn(board: TeamBoardModel, view: Partial<TeamView> = {}, now = Date.now()): string {
  const shown = { ...BOTH, chosen: "omega", ...view };
  return drawTeam({ board, view: shown, columns: 110, rows: 34, now, controls: false })
    .rows.map(text)
    .join("\n");
}
const rowOf = (board: TeamBoardModel): string =>
  text(teamChatRow(board, {}, Date.now(), 200, "/team"));
const states = (board: TeamBoardModel): string[] => [...board.helpers.values()].map(stateOf);

/** Five background tasks of one message; each answer waits until `answer` is called. */
async function five(place?: TeamLogPlace) {
  const asked: (() => void)[] = [];
  const provider: ModelProvider = {
    id: "made-up",
    supports: ["text"],
    generate: async ({ signal }) => {
      await new Promise<void>((resolve, reject) => {
        asked.push(resolve);
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      return { content: "It is light and quiet.", usage: { inputTokens: 900, outputTokens: 20 } };
    },
  };
  const boards = new TeamBoards(() => ({ text: WISH, at: Date.now() }), place);
  const { onTeamWatch } = cleaned({
    onSocietyBoardEvent: (event) => boards.event(event),
    onTeamWatch: (event) => boards.watch(event),
  });
  const memory = new InMemoryMemoryStore();
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = {
    id: "chat",
    name: "Chat",
    instructions: "fixture",
    model: provider.id,
    tools: [],
  };
  const reports: LaneReports = new LaneReports(onTeamWatch, () => runtime?.tasks ?? []);
  let runtime: Awaited<ReturnType<typeof createChatBackgroundRuntime>> | undefined;
  runtime = await createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    app: createOmega({ providers: [provider], memory }),
    provider,
    memory,
    tools: [],
    io: { stdout: { write: () => true } },
    isTty: false,
    json: false,
    sessionStore,
    sessionRecord: await sessionStore.create({
      agent,
      input: { input: "", sessionId: "s", workspaceId: "p" },
      metadata: { chatSessionId: "s", projectId: "p" },
    }),
    sessionId: "s",
    projectId: "p",
    workspaceRoot: process.cwd(),
    getAgentSpec: () => agent,
    getHistory: () => [],
    approvedCommandPrefixes: () => [],
    sleep: () => new Promise<void>(() => {}),
    subagents: [
      { id: "researcher", name: "Researcher", scope: "read-only", instructions: "Look only." },
    ],
    worktreeSweepFs: {
      listCandidates: () => [],
      directorySizeBytes: () => 0,
      removeDirectory: () => {},
    },
    onTeamWatch,
    onTaskStarted: (task) => reports.began(task, "omega"),
    onTaskSettled: () => reports.settled(),
  });
  boards.messageBegan();
  // One request of Omega itself, so the numbers of tokens are drawn.
  onTeamWatch({
    kind: "usage",
    at: Date.now(),
    model: "m",
    inputTokens: 7_000,
    outputTokens: 100,
    cachedTokens: 0,
  });
  for (const name of LAPTOPS)
    await runtime.startBackgroundTaskFromTool({ agentId: "researcher", task: `Look at ${name}` });
  boards.messageEnded("ended", "Five of them look at the laptops now.");
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  return { boards, board: boards.running!, runtime, asked };
}

describe("a background task that has not had its turn", () => {
  it("waits for its turn, has no time and no tokens, and works from the moment its turn comes", async () => {
    const { board, runtime, asked } = await five();
    try {
      expect(states(board)).toEqual(["working", "waiting", "waiting", "waiting", "waiting"]);
      const later = drawn(board, {}, Date.now() + 65_000);
      expect(later).toMatch(/In the background · 0 done so far · 1 works · 4 wait/u);
      expect(later).toMatch(/MacBook Air M4 +● working +1m 05s +–/u);
      expect(later).toMatch(/nothing new for 1m 05s/u);
      expect(later.match(/○ waiting +– +–/gu)).toHaveLength(4);
      expect(later.match(/for its turn, one begins after another/gu)).toHaveLength(4);
      expect(later.match(/nothing new/gu)).toHaveLength(1);
      expect(rowOf(board)).toMatch(/team +1 works, 4 wait in the background/u);
      // The first answer: the next one has its turn, and only from now on its clock runs.
      const [, second] = [...board.helpers.values()];
      Object.assign(second!, { handedAt: Date.now() - MINUTE, heardAt: Date.now() - MINUTE });
      asked[0]!();
      await vi.waitFor(() => expect(asked).toHaveLength(2));
      expect(states(board).slice(0, 3)).toEqual(["done", "working", "waiting"]);
      expect(drawn(board)).toMatch(/Dell XPS 13 +● working +\ds +–/u);
      expect(drawn(board)).not.toMatch(/nothing new/u);
    } finally {
      await runtime.shutdown();
    }
  });

  it("has not begun when the team is stopped: it did not stop, it is no failure, and all numbers say so", async () => {
    const { board, runtime, asked } = await five();
    asked[0]!();
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    for (const helper of board.helpers.values())
      if (helper.end === undefined) {
        board.stopping(helper);
        void runtime.cancelBackgroundTask(helper.memberId, true);
      }
    await vi.waitFor(() => expect(board.endedAt).toBeDefined());
    expect(states(board)).toEqual(["done", "stopped", "not begun", "not begun", "not begun"]);
    expect(asked).toHaveLength(2);
    const end = drawn(board);
    expect(end).toMatch(/You stopped it after \d+s · 1 of 5 done · 1 stopped · 3 not begun/u);
    expect(end.match(/– not begun +– +–/gu)).toHaveLength(3);
    expect(end).toMatch(/Failed +Dell XPS 13, you stopped it *│/u);
    expect(end).toMatch(/Rest +3 tasks were never begun/u);
    expect(rowOf(board)).toMatch(
      /you stopped it · 5 helpers: 1 done, 1 gave no result, 3 not begun +\/team shows it/u,
    );
    // Nothing was said by them or about them.
    const silent = [...board.helpers.values()].slice(2).map(({ id }) => id);
    expect(board.feed.kept.filter(({ from }) => silent.includes(from))).toEqual([]);
    expect(drawn(board, { filter: "failed" })).toMatch(/HP Spectre +– not begun/u);
    const [, , third] = [...board.helpers.values()];
    const view = { ...BOTH, chosen: third!.id };
    const screen = { board, view, columns: 110, rows: 34, now: Date.now(), controls: false };
    expect(pressTeam(screen, "x", {}).view.notice).toBe("This team has ended.");
  });

  it("one of them stopped before its turn has not begun, and the others still get theirs", async () => {
    const { board, runtime, asked } = await five();
    try {
      const [, second] = [...board.helpers.values()];
      board.stopping(second!);
      await runtime.cancelBackgroundTask(second!.memberId, true);
      expect(stateOf(second!)).toBe("not begun");
      expect(board.endedAt).toBeUndefined();
      expect(rowOf(board)).toMatch(/team +0 of 5 done, 1 works, 3 wait, 1 not begun in the/u);
      asked[0]!();
      await vi.waitFor(() => expect(asked).toHaveLength(2));
      expect(states(board).slice(0, 3)).toEqual(["done", "not begun", "working"]);
    } finally {
      await runtime.shutdown();
    }
  });

  it("has not begun when Omega was closed or killed while it waited", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-team-turns-"));
    try {
      const place = { directory: () => path.join(root, "a", "b"), mask: (line: string) => line };
      const { board, runtime } = await five(place);
      await new Promise((resolve) => setTimeout(resolve, 350));
      // Killed here: this is all that was written.
      const later = new TeamBoards(() => ({ text: "", at: 0 }), place);
      later.restore();
      await runtime.shutdown();
      board.close(Date.now());
      for (const one of [later.newest!, board]) {
        expect(states(one)).toEqual(["stopped", ...Array<string>(4).fill("not begun")]);
        expect(drawn(one)).toMatch(
          /Omega was closed after \d+s · 0 of 5 done · 1 stopped · 4 not begun/u,
        );
        expect(drawn(one)).toMatch(/Rest +4 tasks were never begun: Omega/u);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
