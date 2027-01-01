import { Box } from "ink";
import { afterEach, describe, expect, it } from "vitest";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import type { StepRow } from "../step-source.js";
import { TeamBoards } from "../team-boards.js";
import { recordedTeam } from "../team-recorded.test-helper.js";
import { defaultTuiTheme, plainTuiTheme } from "../theme.js";
import type { TuiMessage } from "../types.js";
import { teamBetween, type WorkFacts } from "../work-flow.js";
import { workAddress, WorkFlow, WorkFlowState, type WorkFlowSource } from "../work-flow-state.js";
import { MessageLine } from "./MessageLine.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

// eslint-disable-next-line no-control-regex
const plain = (frame: string | undefined): string =>
  (frame ?? "").replace(/\u001b\[[0-9;:]*m/gu, "").replace(/ +$/gmu, "");
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 40));

const step = (
  seq: number,
  tool: string,
  word: string,
  what: string,
  more: Partial<StepRow> = {},
): StepRow => ({
  seq,
  n: seq,
  run: 7,
  at: 1_000 + seq,
  word,
  what,
  state: "ok",
  right: [],
  tail: [],
  tool,
  ...more,
});
const DIFF =
  "--- a/src/cart.ts\n+++ b/src/cart.ts\n@@ -1,2 +1,2 @@\n-  let sum = 0;\n+  const items = await all(ids);\n   return sum;\n";
const STEPS: readonly StepRow[] = [
  step(1, "file_read", "read", "src/cart.ts", { output: "first line of the cart\nsecond line" }),
  step(2, "file_read", "read", "src/tax.ts", { output: "export const rate = 0.19;" }),
  step(3, "", "said", "The prices come one after the other.", { state: "text" }),
  step(4, "shell", "ran", "npm test -- checkout", {
    output: Array.from({ length: 30 }, (_, at) => `✓ case ${at + 1}`).join("\n"),
    right: ["30 lines · 6.1s"],
    elapsedMs: 6_100,
  }),
  step(5, "edit_file", "changed", "src/cart.ts", { output: DIFF, right: ["+1 −1"] }),
  step(6, "shell", "ran", "npm run lint", {
    state: "failed",
    right: ["failed · 2 lines"],
    output: "src/cart.ts\n✗ no-await-in-loop",
  }),
];
const FACTS: WorkFacts = {
  run: 7,
  since: 1_000,
  until: 146_000,
  ms: 145_000,
  reads: 2,
  commands: 2,
  failed: 1,
  unsolved: 1,
};
const closed = (work: WorkFacts = FACTS): TuiMessage => ({
  id: "run-closed-7",
  role: "system",
  text: "✓ Read 2 files and ran 2 commands in 2m 25s",
  work,
});

function open(
  message: TuiMessage,
  more: Partial<WorkFlowSource> = {},
  columns = 140,
  theme = defaultTuiTheme,
) {
  const state = new WorkFlowState();
  const source: WorkFlowSource = {
    state,
    everyMs: 500,
    factsNow: () => ({ run: 7, since: 1_000, ms: 18_000, reads: 2 }),
    isResting: () => false,
    steps: () => STEPS,
    output: (row) => row.output,
    printed: () => ["still running"],
    team: () => undefined,
    ...more,
  };
  const view = render(
    <WorkFlow.Provider value={source}>
      <Box width={columns} flexDirection="column">
        <MessageLine theme={theme} message={message} columns={columns} fullscreen />
      </Box>
    </WorkFlow.Provider>,
  );
  return { state, raw: () => view.lastFrame() ?? "", screen: () => plain(view.lastFrame()) };
}

describe("the work above an answer", () => {
  it("is one row at first, and says nothing of its steps", () => {
    const { screen } = open(closed());
    expect(screen().trim()).toBe("▸ Worked for 2m 25s · 2 reads · 2 commands · 1 failed");
  });

  it("opens to the steps in the order in which they happened, and closes again to the same row", async () => {
    const { state, screen } = open(closed());
    const before = screen();
    state.turn(workAddress(7));
    await settle();
    const rows = screen()
      .split("\n")
      .map((row) => row.trim())
      .filter((row) => row !== "");
    expect(rows[0]).toMatch(/^▾ Worked for 2m 25s/u);
    expect(rows.slice(1).map((row) => row.replace(/ {2,}.*$/u, ""))).toEqual([
      "▸ Read 2 files",
      "The prices come one after the other.",
      "▸ Ran npm test -- checkout",
      "▸ Changed src/cart.ts",
      "▸ ✗ Ran npm run lint",
    ]);
    expect(screen()).toMatch(/npm test -- checkout +30 lines · 6\.1s/u);
    expect(screen()).toMatch(/npm run lint +failed · 2 lines/u);
    // Nothing of what a step printed is there before it is asked for.
    expect(screen()).not.toContain("case 30");
    state.turn(workAddress(7));
    await settle();
    expect(screen()).toBe(before);
  });

  it("opens one step to its command and the end of what it printed, and closes it again", async () => {
    const { state, screen } = open(closed());
    state.turn(workAddress(7));
    await settle();
    const timeline = screen();
    state.turn(workAddress(7, "s4"));
    await settle();
    expect(screen()).toContain("$ npm test -- checkout");
    expect(screen()).toContain("… 22 earlier lines · Ctrl+O shows all");
    expect(screen()).toContain("✓ case 30");
    expect(screen()).not.toContain("✓ case 22\n");
    state.turn(workAddress(7, "s4"));
    await settle();
    expect(screen()).toBe(timeline);
  });

  it("opens a group to its steps, and one of those to the beginning of the file", async () => {
    const { state, screen } = open(closed());
    for (const address of [workAddress(7), workAddress(7, "g1"), workAddress(7, "s1")])
      state.turn(address);
    await settle();
    expect(screen()).toMatch(
      /▾ Read 2 files\n +▾ src\/cart\.ts\n[^]*first line of the cart\n[^]*▸ src\/tax\.ts/u,
    );
  });

  it("shows a change as its lines, and a failure with what it said", async () => {
    const { state, screen } = open(closed());
    for (const address of [workAddress(7), workAddress(7, "s5"), workAddress(7, "s6")])
      state.turn(address);
    await settle();
    expect(screen()).toContain("const items = await all(ids);");
    expect(screen()).not.toContain("--- a/src/cart.ts");
    expect(screen()).toContain("✗ no-await-in-loop");
  });

  it("lights up under the pointer without moving anything", async () => {
    const { state, raw, screen } = open(closed());
    const [quiet, words] = [raw(), screen()];
    state.light(workAddress(7));
    await settle();
    expect(raw()).not.toBe(quiet);
    expect(screen().split("\n")).toHaveLength(words.split("\n").length);
    expect(screen()).toContain("click to open");
    state.light(undefined);
    await settle();
    expect(raw()).toBe(quiet);
  });

  it("says the same without colours, and marks the row there, too", async () => {
    const { state, raw, screen } = open(closed(), {}, 100, plainTuiTheme);
    expect(screen()).toContain("▸ Worked for 2m 25s");
    const quiet = raw();
    state.mark(workAddress(7));
    await settle();
    expect(raw() !== quiet || screen().includes("Enter · Esc back")).toBe(true);
  });

  it.each([140, 80, 60, 40, 24])(
    "has no row that is wider than a window of %i columns",
    async (columns) => {
      const { state, screen } = open(closed(), {}, columns);
      for (const address of [
        workAddress(7),
        workAddress(7, "g1"),
        workAddress(7, "s4"),
        workAddress(7, "s5"),
      ])
        state.turn(address);
      await settle();
      for (const row of screen().split("\n"))
        expect([...row].length, row).toBeLessThanOrEqual(columns);
      expect(screen()).toContain("Worked for 2m 25s");
    },
  );

  it("keeps what the person has to know in sight while it is closed", () => {
    const { screen } = open(closed({ ...FACTS, notes: ["Not run: git push (you said no)"] }));
    expect(screen()).toMatch(/▸ Worked for 2m 25s[^\n]*\n +Not run: git push \(you said no\)/u);
  });

  it("opens the steps of a chat that has no numbers in it yet, below its own sentence", async () => {
    const { work: _, ...old } = closed();
    const { state, screen } = open(old);
    expect(screen().trim()).toBe("▸ Read 2 files and ran 2 commands in 2m 25s");
    state.turn(workAddress(7));
    await settle();
    expect(screen()).toContain("▸ Ran npm test -- checkout");
  });

  it("is a plain sentence where nothing opens", () => {
    const view = render(<MessageLine theme={defaultTuiTheme} message={closed()} columns={100} />);
    expect(plain(view.lastFrame()).trim()).toBe("Read 2 files and ran 2 commands in 2m 25s");
  });
});

describe("the agents in it", () => {
  const { start, steps } = recordedTeam("team5");
  function teamAt(ms: number) {
    const boards = new TeamBoards(() => ({ text: "check the shop", at: start - 1_000 }));
    boards.messageBegan();
    for (const one of steps)
      if (one.ms <= ms)
        one.play({
          onSocietyBoardEvent: (event) => boards.event(event),
          onTeamWatch: (event) => boards.watch(event),
        });
    return teamBetween(boards.boards, start - 1_000, Infinity)!;
  }

  it("says who runs while the work goes on, and lists them one below the other", async () => {
    const team = teamAt(30_000);
    const { state, screen } = open(
      { id: "run-closed-7", role: "system", text: "", isAtWork: true },
      { team: () => team },
    );
    expect(screen()).toMatch(/▸ Working · 18s · 2 reads · \d agents running/u);
    state.turn(workAddress(7));
    await settle();
    expect(screen()).toMatch(/▾ Agents · \d working/u);
    const rows = screen()
      .split("▾ Agents")[1]!
      .split("\n")
      .filter((row) => /^ {5,}▸ [●✓✗○!■] /u.test(row));
    expect(rows).toHaveLength(5);
  });

  it("opens one agent to its task, its steps and the way to its page, and folds all of them", async () => {
    const team = teamAt(Infinity);
    const [one] = team.helpers;
    const { state, screen } = open(closed(), { team: () => team });
    state.turn(workAddress(7));
    state.turn(workAddress(7, "agent", one!.id));
    await settle();
    expect(screen()).toMatch(/Task +\S/u);
    expect(screen()).toContain("→ Open the whole thread");
    state.turn(workAddress(7, "agents"));
    await settle();
    expect(screen()).toMatch(/▸ Agents · /u);
    expect(screen()).not.toMatch(/Task +\S/u);
  });
});
