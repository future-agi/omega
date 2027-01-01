import { describe, expect, it } from "vitest";
import type { StepRow } from "./step-source.js";
import { TeamBoards } from "./team-boards.js";
import { recordedTeam } from "./team-recorded.test-helper.js";
import { type JobNumbers, jobsNow, sumWords } from "./agent-groups.js";
import {
  agentsInPicture,
  agentsNow,
  agentsWords,
  flowItems,
  groupWords,
  headWords,
  isTalk,
  isWorkFacts,
  namesIn,
  pageOfAgent,
  stepWords,
  teamBetween,
  toldBy,
  type WorkFacts,
} from "./work-flow.js";

const plain = (words: readonly { readonly text: string }[]): string =>
  words.map(({ text }) => text).join("");
const facts = (more: Partial<WorkFacts> = {}): WorkFacts => ({
  run: 1,
  since: 0,
  ms: 145_000,
  ...more,
});

const headLine = (of: WorkFacts): string => plain(headWords({ facts: of, room: Infinity }));

let seq = 0;
const step = (tool: string, word: string, what: string, more: Partial<StepRow> = {}): StepRow => ({
  seq: (seq += 1),
  n: seq,
  run: 1,
  at: seq * 100,
  word,
  what,
  state: "ok",
  right: [],
  tail: [],
  tool,
  ...more,
});
const read = (file: string): StepRow => step("file_read", "read", file);
const ran = (command: string, more: Partial<StepRow> = {}): StepRow =>
  step("shell", "ran", command, more);
const said = (text: string): StepRow => step("", "said", text, { state: "text" });

describe("the one row of the work", () => {
  it("says how long it took and what was done, in the same order each time", () => {
    expect(headLine(facts({ reads: 5, commands: 4, agents: 3 }))).toBe(
      "Worked for 2m 25s · 5 reads · 4 commands · 3 agents",
    );
    expect(headLine(facts({ ms: 900, reads: 1, only: "read cart.ts" }))).toBe(
      "Worked · read cart.ts",
    );
    expect(headLine(facts({ tools: 1, searches: 2, pages: 1 }))).toBe(
      "Worked for 2m 25s · 2 searches · 1 page · 1 tool call",
    );
  });

  it("shows a failure that is still open in red, and one that was made good quietly", () => {
    const toneOf = (more: Partial<WorkFacts>, text: string) =>
      headWords({ facts: facts(more), room: 200 }).find((word) => word.text === text)?.tone;
    expect(toneOf({ commands: 2, failed: 1, unsolved: 1 }, "1 failed")).toBe("bad");
    expect(toneOf({ commands: 2, failed: 1 }, "1 failed")).toBe("muted");
    expect(
      toneOf({ commands: 1, failed: 1, unsolved: 1, open: "npm test failed" }, "npm test failed"),
    ).toBe("bad");
    expect(headLine(facts({ commands: 1, failed: 1, open: "npm test failed" }))).not.toContain(
      "1 failed",
    );
  });

  it("gives up counts before it gives up what came out of the work", () => {
    const all = facts({
      reads: 5,
      commands: 4,
      agents: 3,
      files: "changed cart.ts",
      added: 12,
      removed: 3,
      proof: "14 tests pass",
    });
    const at = (room: number): string => plain(headWords({ facts: all, room }));
    expect(at(200)).toBe(
      "Worked for 2m 25s · 5 reads · 4 commands · 3 agents · changed cart.ts, +12 −3 · 14 tests pass",
    );
    expect(at(80)).toBe("Worked for 2m 25s · 5 reads · changed cart.ts, +12 −3 · 14 tests pass");
    expect(at(20)).toBe("Worked for 2m 25s · changed cart.ts, +12 −3 · 14 tests pass");
  });

  it("speaks of now while the work goes on, and of agents that go on after the answer", () => {
    const running = { all: 3, working: 2, needsYou: 0 };
    expect(
      plain(
        headWords({
          facts: facts({ ms: 18_000 }),
          room: 200,
          live: { isResting: false },
          agents: running,
        }),
      ),
    ).toBe("Working · 18s · 2 agents running");
    expect(
      plain(headWords({ facts: facts({ ms: 18_000 }), room: 200, live: { isResting: true } })),
    ).toBe("Paused · 18s");
    expect(
      plain(headWords({ facts: facts({ reads: 1, agents: 3 }), room: 200, agents: running })),
    ).toBe("Worked for 2m 25s · 1 read · 2 agents running");
    expect(
      plain(
        headWords({
          facts: facts({ agents: 3 }),
          room: 200,
          agents: { all: 3, working: 0, needsYou: 0 },
        }),
      ),
    ).toBe("Worked for 2m 25s · 3 agents");
  });

  it("counts the agents as the bottom row does, out of the same picture, at every moment of a recorded team", () => {
    const { start, steps } = recordedTeam("tree30b");
    const boards = new TeamBoards(() => ({ text: "check the shop", at: start - 1_000 }));
    boards.messageBegan();
    const seen = new Set<string>();
    for (const one of steps) {
      one.play({
        onSocietyBoardEvent: (event) => boards.event(event),
        onTeamWatch: (event) => boards.watch(event),
      });
      const { jobs, sum } = jobsNow(boards, [], start + one.ms);
      const team = teamBetween(boards.boards, start - 1_000, Infinity);
      if (team === undefined || jobs.length === 0) continue;
      const now = agentsInPicture(jobs, team.board)!;
      const head = plain(
        headWords({ facts: facts(), room: 400, live: { isResting: false }, agents: now }),
      );
      const [above, below] = [
        /(\d+) agents? running/u.exec(head)?.[1],
        /^(\d+) agents? working$/u.exec(sumWords(sum).agents)?.[1],
      ];
      expect(above, `${head} beside ${sumWords(sum).agents}`).toBe(below);
      if (above !== undefined) seen.add(above);
    }
    expect(seen.size).toBeGreaterThan(3); // the number did change
  });

  it("says who works, never who only waits for a turn", () => {
    const numbers: JobNumbers = {
      all: 6,
      needsYou: 0,
      failed: 0,
      working: 2,
      stopping: 0,
      waiting: 4,
      done: 0,
      stopped: 0,
    };
    const words = (agents: Partial<JobNumbers>): string =>
      plain(
        headWords({
          facts: facts({ ms: 9_000 }),
          room: 200,
          live: { isResting: false },
          agents: { ...numbers, ...agents },
        }),
      );
    expect(words({})).toBe("Working · 9s · 2 agents running");
    expect(words({ working: 0 })).toBe("Working · 9s · 4 agents waiting");
    expect(words({ working: 0, waiting: 0, stopping: 1 })).toBe("Working · 9s · 1 agent stopping");
    expect(plain(agentsWords(numbers))).toBe("2 working · 4 waiting");
  });

  it("begins with the better sentence where the work did not simply end", () => {
    expect(
      headLine(facts({ commands: 3, lead: "Stopped by you after 9s · 3 steps, nothing changed" })),
    ).toBe("Stopped by you after 9s · 3 steps, nothing changed");
  });

  it("takes no numbers from the disk that are none", () => {
    expect(isWorkFacts(facts({ reads: 2, notes: ["Not run: git push (you said no)"] }))).toBe(true);
    for (const wrong of [
      null,
      3,
      {},
      facts({ reads: -1 }),
      { ...facts(), ms: "2" },
      { ...facts(), open: 4 },
      { ...facts(), notes: [1] },
    ])
      expect(isWorkFacts(wrong)).toBe(false);
  });
});

describe("what was done, in order", () => {
  it("keeps the order in which it happened and folds what is alike and came together", () => {
    const rows = [
      read("src/cart.ts"),
      read("src/tax.ts"),
      said("The prices come one after the other."),
      ran("npm test"),
      read("src/a.ts"),
    ];
    const items = flowItems([rows[3]!, rows[0]!, rows[4]!, rows[1]!, rows[2]!]);
    expect(items.map(({ kind }) => kind)).toEqual(["steps", "said", "step", "step"]);
    const [group] = items;
    if (group?.kind !== "steps") throw new Error("no group");
    const { label, names } = groupWords(group);
    expect(plain(label)).toBe("Read 2 files");
    expect(names).toEqual(["cart.ts", "tax.ts"]);
  });

  it("never hides a failure in a group", () => {
    const items = flowItems([
      ran("a"),
      ran("b"),
      ran("npm test", { state: "failed", right: ["failed · 3 lines"] }),
      ran("c"),
      ran("d"),
    ]);
    expect(items.map((item) => (item.kind === "steps" ? item.rows.length : item.kind))).toEqual([
      2,
      "step",
      2,
    ]);
  });

  it("leaves out what Omega looks up about itself, and keeps calls of different tools apart", () => {
    const items = flowItems([
      step("tool_search", "used", "tools"),
      step("mcp__superhuman__search", "used", "x"),
      step("mcp__notion__fetch", "used", "y"),
    ]);
    expect(items.map(({ kind }) => kind)).toEqual(["step", "step"]);
  });

  it("says what a step did, how it ended and how long it took", () => {
    const now = 60_000;
    const of = (row: StepRow): string => {
      const { label, result } = stepWords(row, now);
      return `${plain(label)} | ${result}`;
    };
    expect(of(ran("npm test", { right: ["14 tests pass"], elapsedMs: 6_100 }))).toMatch(
      /^Ran npm test \| 14 tests pass · 6/u,
    );
    expect(
      of(
        ran("npm test", { state: "failed", right: ["failed · 3 lines · 6.1s"], elapsedMs: 6_100 }),
      ),
    ).toBe("Ran npm test | 3 lines · 6.1s");
    expect(of(ran("npm test", { right: ["2 lines · 0.0s"], elapsedMs: 8 }))).toBe(
      "Ran npm test | 2 lines",
    );
    expect(
      of(ran("npm test", { verdict: "3 tests pass", right: ["2 lines · 6.1s"], elapsedMs: 6_100 })),
    ).toBe("Ran npm test | 3 tests pass · 6.1s");
    expect(of(ran("sleep 9", { word: "running", state: "running", at: now - 9_000 }))).toBe(
      "Running sleep 9 | 9s",
    );
  });

  it("names as many as have room", () => {
    const names = ["cart.ts", "tax.ts", "pricing.ts"];
    expect(namesIn(names, 60)).toBe("cart.ts, tax.ts, pricing.ts");
    expect(namesIn(names, 25)).toBe("cart.ts and 2 more");
    expect(namesIn(names, 4)).toBe("");
  });
});

describe("the agents of a run", () => {
  const { start, steps } = recordedTeam("team5");
  const boards = new TeamBoards(() => ({ text: "check the shop", at: start }));
  boards.messageBegan();
  for (const one of steps)
    one.play({
      onSocietyBoardEvent: (event) => boards.event(event),
      onTeamWatch: (event) => boards.watch(event),
    });

  it("finds those that began while it worked, and no others", () => {
    const team = teamBetween(boards.boards, start, start + 60_000);
    // All five were tried again after that time, and they are still the agents of this run.
    expect(team?.helpers).toHaveLength(5);
    expect(team?.begunAt).toBe(start);
    expect(teamBetween(boards.boards, start + 10_000_000, Infinity)).toBeUndefined();
    expect(agentsNow(team!.helpers).all).toBe(5);
    expect(plain(agentsWords(agentsNow(team!.helpers)))).toMatch(/\d (?:done|working|failed)/u);
  });

  it("puts them where they began, in place of their own steps", () => {
    const team = teamBetween(boards.boards, start, start + 60_000);
    const at = (ms: number, row: StepRow): StepRow => ({ ...row, at: start + ms });
    const items = flowItems(
      [
        at(-500, read("a.ts")),
        at(0, step("delegate_to_society", "used", "Run agents")),
        at(900, step("society:file_read", "read", "b.ts")),
        at(90_000, ran("npm test")),
      ],
      team,
    );
    expect(items.map(({ kind }) => kind)).toEqual(["step", "agents", "step"]);
  });

  it("tells what they said to each other from what they did", () => {
    expect(isTalk({ did: "used send message", subject: "orders is a full scan" })).toBe(true);
    expect(isTalk({ did: "used", subject: "read messages" })).toBe(true);
    expect(isTalk({ did: "read", subject: "src/messages.ts" })).toBe(false);
  });

  it("knows the page of each of them", () => {
    const { board, helpers } = teamBetween(boards.boards, start, start + 60_000)!;
    const [one] = helpers;
    expect(pageOfAgent(boards.boards, one!.id, false)).toMatchObject({
      board: board.startedAt,
      agent: one!.id,
    });
    expect(pageOfAgent(boards.boards, one!.id, true)).not.toHaveProperty("agent");
    expect(pageOfAgent(boards.boards, "nobody", false)).toBeUndefined();
  });

  it("hears what they told each other from the tree, each message once", () => {
    const { board, helpers } = teamBetween(boards.boards, start, start + 60_000)!;
    const [from, to] = helpers;
    const tree = {
      rootId: "root",
      nodes: new Map(),
      messages: [
        {
          from: from!.memberId,
          to: to!.memberId,
          content: "The price rules are in src/price.ts.",
          at: start + 5_000,
        },
        { from: from!.memberId, to: "all", content: "Rates change once a day.", at: start + 6_000 },
      ],
    } as unknown as Parameters<TeamBoards["tree"]>[0];
    boards.tree(tree);
    boards.tree(tree);
    const heard = board.boardFeed.map(({ content }) => content);
    expect(heard).toEqual(["The price rules are in src/price.ts.", "Rates change once a day."]);
    // Two agents with one member name are the same one here: the line is own for whoever has it.
    expect(
      toldBy(
        board,
        board.helpers.get(board.feed.kept.find(({ kind }) => kind === "handoff")!.from)!,
        5,
      ).map(({ text }) => text),
    ).toContain("The price rules are in src/price.ts.");
  });
});
