import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import stringWidth from "string-width";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { whereRowGoes, type RowPlace } from "./run-rows.js";
import { createRunTally, type RunTally, type RunTallyOptions } from "./run-status.js";
import type { TuiMessage, TuiTool } from "./types.js";

const NOON = new Date(2026, 11, 25, 12, 0, 0).getTime();
const open: RunTally[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOON);
});
afterEach(() => {
  for (const tally of open.splice(0)) tally.dispose();
  vi.useRealTimers();
});

function chat(options: RunTallyOptions = {}, columns = 100): RunTally {
  const tally = createRunTally(options);
  open.push(tally);
  tally.fitTo({ columns, rows: 40, calm: false, key: true });
  return tally;
}

function start(tally: RunTally, text = "the login test fails since yesterday"): void {
  tally.asked(text);
  tally.status({ busy: true, statusLabel: "thinking" });
}

let ids = 0;
function run(tally: RunTally, tool: Partial<TuiTool> & { name: string }, ms = 100): void {
  const id = tool.id ?? `call-${(ids += 1)}`;
  tally.step({ id, name: tool.name, state: "queued", detail: tool.detail ?? "" });
  tally.step({ id, name: tool.name, state: "running", detail: tool.detail ?? "" });
  vi.advanceTimersByTime(ms);
  tally.step({ state: "ok", elapsedMs: ms, ...tool, id });
}
const shell = (
  command: string,
  output = "ok",
  extra: Partial<TuiTool> = {},
): Partial<TuiTool> & { name: string } => ({
  name: "shell",
  detail: command,
  output,
  raw: JSON.stringify({ exitCode: 0, evidence: { commandLine: ["bash", "-lc", command] } }),
  summary: `exit 0 · ${output.split("\n")[0]}`,
  ...extra,
});
const fails = (command: string, output: string): Partial<TuiTool> & { name: string } =>
  shell(command, output, { state: "failed", summary: `exit 1 · ${output.split("\n")[0]}` });
const read = (file: string): Partial<TuiTool> & { name: string } => ({
  name: "file_read",
  detail: file,
  output: "a\nb",
  summary: "2 lines",
});
const edit = (file: string): Partial<TuiTool> & { name: string } => ({
  name: "edit_file",
  detail: file,
  output: `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,1 +1,2 @@\n-a\n+b\n+c`,
  summary: "done",
});

const says = (id: string, text: string): TuiMessage => ({ id, role: "assistant", text });
const row = (id: string, text = id): TuiMessage => ({ id, role: "system", text });
function screen(tally: RunTally): string[] {
  vi.advanceTimersByTime(400);
  return tally.getSnapshot().rows.map((it) => `${it.first ? "▌ " : "  "}${it.label}${it.text}`);
}
const texts = (rows: readonly TuiMessage[]): string => rows.map((it) => it.text).join("\n");

describe("the running rows", () => {
  it("one row before the first step, four rows after it, whatever the number of steps", () => {
    const tally = chat();
    start(tally);
    expect(screen(tally)).toEqual([expect.stringMatching(/^▌ Thinking · Esc stops {2,}0s$/u)]);
    tally.message(
      says(
        "a-seg-1",
        "The test only fails when the clock is behind. I look at how the age is counted.\n",
      ),
    );
    run(tally, shell("npm test -- login"), 6_000);
    const four = screen(tally);
    expect(four).toHaveLength(4);
    expect(four[0]).toMatch(
      /^▌ The test only fails when the clock is behind\. I look at how the age is counted\. {2,}6s$/u,
    );
    expect(four[1]).toMatch(/^ {2}ran {7}npm test -- login · 1 line · 6s {2,}thinking \d+s$/u);
    expect(four[2]).toBe("  so far    1 step · ran 1 command");
    expect(four[3]).toBe("  Nothing needs you · Esc stops · Ctrl+O all steps");
    for (let i = 0; i < 4_999; i += 1) run(tally, read(`src/mod${i % 300}.ts`), 1);
    expect(screen(tally)).toHaveLength(4);
    expect(screen(tally)[2]).toBe("  so far    5,000 steps · ran 1 command");
  });

  it("names the command from the moment it starts, and how the last one ended", () => {
    const tally = chat();
    start(tally);
    tally.step({ id: "a", name: "shell", state: "running", detail: "npm run build" });
    vi.advanceTimersByTime(14_000);
    expect(screen(tally)[1]).toMatch(/^ {2}running {3}npm run build {2,}14s$/u);
    tally.step({
      ...fails("npm run build", "building\nerror TS2322: no\n"),
      id: "a",
      elapsedMs: 14_000,
    } as TuiTool);
    vi.advanceTimersByTime(1_000);
    expect(screen(tally)[1]).toContain("ran       npm run build · failed: error TS2322: no · 14s");
  });

  it("says that it may be stuck after the third failure of the same command in a row", () => {
    const tally = chat();
    start(tally);
    for (let i = 0; i < 4; i += 1) {
      run(tally, fails("npm test -- login", "expected 200, got 401"), 1_500);
      run(tally, edit("src/token.ts"), 1_500);
      run(tally, fails("npm test -- login", "expected 200, got 401"), 1_500);
    }
    const rows = screen(tally);
    expect(rows[1]).toContain("npm test -- login · failed 8 times in a row: expected 200, got 401");
    expect(rows[3]).toMatch(
      /^ {2}It may be stuck · Esc stops it, or write what it should do instead/u,
    );
    run(tally, shell("npm test -- login"), 1_500);
    expect(screen(tally)[3]).toMatch(/^ {2}Nothing needs you/u);
  });

  it("names up to three changed files and counts more", () => {
    const tally = chat();
    start(tally);
    for (const file of ["src/token.ts", "src/clock.ts", "test/login.test.ts"])
      run(tally, edit(file));
    expect(screen(tally)[2]).toBe(
      "  so far    3 steps · changed token.ts, clock.ts, login.test.ts",
    );
    run(tally, edit("src/other.ts"));
    expect(screen(tally)[2]).toBe("  so far    4 steps · 4 files changed");
  });

  it("a team of any size is the same four rows", () => {
    const tally = chat();
    start(tally, "move every page to the new form");
    tally.facts({ team: { working: 43, done: 1_949, failed: 2 } });
    const rows = screen(tally);
    expect(rows).toHaveLength(4);
    expect(rows[1]).toBe("  agents    43 working · 1,949 done · 2 failed");
    expect(rows[3]).toBe("  Nothing needs you · Esc stops all · Ctrl+O all agents");
    tally.facts({
      team: { working: 43, done: 1_949, failed: 0, again: { calls: 12, at: NOON + 5_000 } },
    });
    expect(screen(tally)[1]).toMatch(
      /43 working · 1,949 done +12 calls refused, next try in \ds$/u,
    );
    // The same number as at the top of the board that the key opens.
    tally.facts({ team: { working: 43, done: 1_949, failed: 2, needYou: 2 } });
    expect(screen(tally)[3]).toBe("  2 agents need you · Esc stops all · Ctrl+O all agents");
    tally.facts({ team: { working: 43, done: 1_949, failed: 1, needYou: 1 } });
    expect(screen(tally)[3]).toMatch(/^ {2}1 agent needs you · /u);
  });

  it("shows the plan, helpers and the money, and warns when the money is nearly gone", () => {
    const tally = chat();
    start(tally);
    run(tally, read("a.ts"));
    expect(screen(tally)[2]).toBe("  so far    1 step · nothing changed yet");
    tally.facts({ plan: { done: 3, total: 9 }, helpers: 5, money: { spent: 12.5, limit: 80 } });
    // What the helpers change is not seen here.
    expect(screen(tally)[2]).toBe(
      "  so far    1 step · part 4 of 9 · $12.50 of $80.00 · 5 helpers working",
    );
    tally.facts({ money: { spent: 73.1, limit: 80 } });
    expect(screen(tally)[3]).toMatch(/^ {2}\$73\.10 of \$80\.00 used, it stops at \$80\.00/u);
  });

  it("the first row says what the agent said last, or what it thinks when that is newer", () => {
    let summary: string | undefined;
    const tally = chat({
      model: () =>
        ({
          tone: "working",
          phase: "thinking",
          elapsed: "1s",
          hint: "",
          ...(summary === undefined ? {} : { summary }),
        }) as ReturnType<NonNullable<RunTallyOptions["model"]>>,
    });
    start(tally);
    summary = "Reading the config loader";
    run(tally, read("a.ts"), 1_000);
    expect(screen(tally)[0]).toMatch(/^▌ Reading the config loader {2,}/u);
    tally.message(says("a-seg-1", "The loader reads three files."));
    run(tally, read("b.ts"), 6_000);
    expect(screen(tally)[0]).toMatch(/^▌ The loader reads three files\. {2,}/u);
    summary = "Fixing the order of the files";
    run(tally, edit("b.ts"), 31_000);
    expect(screen(tally)[0]).toMatch(/^▌ Fixing the order of the files {2,}/u);
    summary = undefined; // a long command runs: nothing newer to say
    run(tally, shell("npm test"), 60_000);
    expect(screen(tally)[0]).toMatch(/^▌ Fixing the order of the files {2,}/u);
    vi.advanceTimersByTime(11 * 60_000);
    expect(screen(tally)[0]).toMatch(/^▌ Fixing the order of the files \(12m ago\) {2,}/u);
  });

  it("after a silent minute and many steps the first row says what the message was about", () => {
    const tally = chat();
    start(tally, "move every page to the new form");
    tally.message(says("a-seg-1", "I run the whole test suite."));
    run(tally, shell("npm test"), 25 * 60_000);
    expect(screen(tally)[0]).toMatch(/^▌ I run the whole test suite\. \(said 25m ago\) {2,}/u);
    for (let i = 0; i < 30; i += 1) run(tally, read(`${i}.ts`), 1_000);
    expect(screen(tally)[0]).toMatch(/^▌ Working on "move every page to the new form" {2,}/u);
    tally.message(says("a-seg-2", "I start the agents."));
    for (let i = 0; i < 30; i += 1) run(tally, read(`${i}.ts`), 1_000);
    expect(screen(tally)[0]).toMatch(/^▌ I start the agents\. {2,}/u);
    for (let i = 0; i < 30; i += 1) run(tally, read(`${i}.ts`), 1_000);
    expect(screen(tally)[0]).toMatch(/^▌ Working on "move every page to the new form" {2,}/u);
  });

  it("says that nothing changed only while every step just looked", () => {
    const so = (...steps: (Partial<TuiTool> & { name: string })[]): string => {
      const tally = chat();
      start(tally);
      run(tally, read("a.ts"));
      for (const it of steps) run(tally, it);
      return `${screen(tally)[2]?.replace(/^ {2}so far +\d+ steps?(?: · )?/u, "")} | ${texts(
        tally.leave(),
      ).replace(/^■ Stopped at 12:00 after \d+s · \d+ steps?(?:, )?/u, "")}`;
    };
    const no = { state: "failed", output: "Tool x was declined — you chose deny" } as const;
    const end = " · Ctrl+O all steps";
    expect(so({ name: "grep", detail: "x" })).toBe(`nothing changed yet | nothing changed${end}`);
    expect(so(shell("sed -i s/a/b/ *.ts"))).toBe(`ran 1 command | ran 1 command${end}`);
    expect(so(fails("make all", "no"))).toBe(`ran 1 command | ran 1 command${end}`);
    expect(so(shell("rm x", "", no))).toBe(`nothing changed yet | nothing changed${end}`);
    expect(so({ name: "shop_update_price" })).toBe(` | ${end}`);
    expect(so({ name: "run_task_tree_society" })).toBe(` | ${end}`);
    expect(so({ name: "society:shell", detail: "make" })).toBe(
      `ran 1 command | ran 1 command${end}`,
    );
    expect(so(edit("a.ts"), shell("make"))).toBe(
      `changed a.ts | changed a.ts, ran 1 command${end}`,
    );
  });

  it("a command that runs or waits for a yes may be changing something already", () => {
    const tally = chat();
    start(tally);
    run(tally, read("a.ts"));
    tally.step({ id: "w", name: "shell", state: "running", detail: "echo one > note.txt" });
    expect(screen(tally)[2]).toBe("  so far    2 steps");
    tally.step({
      id: "w",
      name: "shell",
      state: "failed",
      detail: "echo one > note.txt",
      output: "Tool shell was declined — you chose deny on its approval card.",
    });
    expect(screen(tally)[2]).toBe("  so far    2 steps · nothing changed yet");
  });

  it("a silent model and a second try have their words", () => {
    let model = { tone: "working", phase: "thinking", elapsed: "1s", hint: "" } as ReturnType<
      NonNullable<RunTallyOptions["model"]>
    >;
    const tally = chat({ model: () => model });
    start(tally);
    run(tally, read("a.ts"));
    model = {
      tone: "quiet",
      phase: "waiting for provider",
      notice: "no data for 18s",
      elapsed: "19s",
      hint: "",
    };
    vi.advanceTimersByTime(1_000);
    expect(screen(tally)[1]).toMatch(/no word from the model for 18s$/u);
    model = {
      tone: "retry",
      phase: "retrying in 4s",
      summary: "rate limited",
      elapsed: "19s",
      hint: "",
    };
    vi.advanceTimersByTime(1_000);
    expect(screen(tally)[1]).toMatch(/trying again in 4s$/u);
  });

  it("Omega's own look-ups are counted, but never named, and alone they leave no closing row", () => {
    const tally = chat();
    start(tally);
    run(tally, {
      name: "tool_search",
      detail: "agents",
      output: "5 matches",
      summary: "5 matches",
    });
    expect(screen(tally).join("\n")).not.toMatch(/search/iu);
    expect(screen(tally)[2]).toContain("1 step");
    expect(tally.message(says("a-final-1", "Yes."))).toEqual([says("a-final-1", "Yes.")]);
  });
});

describe("a question, a pause, a stop", () => {
  it("waits for the answer in the first row, and the rows come back afterwards", () => {
    const tally = chat();
    start(tally);
    tally.message(says("a-seg-1", "The build folder was never emptied."));
    run(tally, edit("build.ts"));
    expect(tally.approval("q", false)).toEqual([]);
    vi.advanceTimersByTime(181_000);
    const rows = screen(tally);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatch(/^▌ Waits for your answer since 12:00 \(3m\) {2,}3m 01s$/u);
    expect(rows[1]).toBe("  it says   The build folder was never emptied.");
    tally.approvalDone("q");
    expect(screen(tally)).toHaveLength(4);
    tally.approval("r", true);
    expect(screen(tally)[0]).toContain(
      "1 agent waits for your answer since 12:03, the others go on",
    );
  });

  it("in a low window the card gets the rows", () => {
    const tally = chat();
    start(tally);
    run(tally, edit("build.ts"));
    tally.approval("q", false);
    for (const [rows, shown] of [
      [40, 2],
      [24, 1],
      [23, 0],
    ] as const) {
      tally.fitTo({ columns: 100, rows, calm: false, key: true });
      expect(screen(tally)).toHaveLength(shown);
    }
  });

  it("the limit of steps is one block; only what the agent says at it stays, whole", () => {
    const tally = chat();
    start(tally);
    for (let round = 0; round < 15; round += 1) {
      for (let i = 0; i < 32; i += 1) run(tally, read(`f${i}.ts`));
      expect(
        tally.message(
          row(
            "tool-call-cap-1",
            "Tool-call limit reached (32 calls); the turn stopped with partial work.",
          ),
        ),
      ).toEqual([]);
      // Every second time it says the same as before: that stands right above.
      const asks = says("a-final-1", `${round >> 1} pages are moved. May I delete the old one?`);
      expect(tally.message(asks)).toEqual(round % 2 === 0 ? [asks] : []);
      expect(
        tally.message(row("verify-caveat-1", "⚠ An independent check could not confirm this")),
      ).toEqual([]);
      expect(tally.streamEnd("")).toEqual([]);
      expect(tally.status({ busy: false, statusLabel: "ready" })).toEqual([]);
      const rows = screen(tally);
      expect(rows[0]).toMatch(/^▌ Paused after 32 steps, the limit for one go {2,}/u);
      expect(rows.at(-1)).toBe(
        "  /continue goes on where it was · or write something else · Ctrl+O all steps",
      );
      expect(tally.asked("/continue")).toEqual([]);
      expect(tally.message(row("resume-1", "↺ resuming the cancelled work"))).toEqual([]);
      expect(tally.status({ busy: true, statusLabel: "thinking" })).toEqual([]);
    }
    run(tally, read("last.ts"));
    expect(screen(tally)[2]).toContain("481 steps");
    const [closing] = tally.message(says("a-final-2", "All done."));
    expect(closing?.text).toMatch(/^✓ 481 steps in /u);
  });

  it("the last words at the limit are in the chat at any length, once, also when something else is written", () => {
    const long = "This part is moved and its tests pass. ".repeat(20);
    for (const words of ["May I delete the table old_orders?", long]) {
      const tally = chat();
      start(tally);
      for (let i = 0; i < 4; i += 1) {
        tally.message(says(`a-seg-${i}`, `${i}. ${long}`)); // the places for long texts are taken
        run(tally, read(`f${i}.ts`));
      }
      const printed = [
        ...tally.message(row("tool-call-cap-1", "Tool-call limit reached (4 calls)")),
        ...tally.message(says("a-final-1", words)),
        ...tally.streamEnd(""),
        ...tally.status({ busy: false, statusLabel: "ready" }),
      ];
      expect(printed.map((it) => it.text)).toEqual([words]);
      expect(tally.asked("what is in it?").map((it) => it.text)).toEqual([
        expect.stringMatching(/^■ Stopped at /u),
      ]);
    }
  });

  it("what it said right before a stop stays in sight, and in the chat when something else is written", () => {
    const words = "I found it: the bug is in rates.ts, line 41. I run the test once more.";
    const stop = (calm = false): { tally: RunTally; printed: string[] } => {
      const tally = chat();
      tally.fitTo({ columns: 100, rows: 40, calm, key: true });
      start(tally);
      run(tally, read("rates.ts"));
      tally.message(says("a-seg-1", words));
      tally.step({ id: "t", name: "shell", state: "running", detail: "npm test" });
      tally.stopping();
      const printed = tally.status({ busy: false, statusLabel: "interrupted" });
      return { tally, printed: printed.map((it) => it.text) };
    };
    const { tally, printed } = stop();
    expect(printed).toEqual([]);
    expect(screen(tally)[1]).toBe(`  it said   ${words}`);
    expect(tally.asked("thanks").map((it) => it.text)).toEqual([
      expect.stringMatching(/^■ Stopped at /u),
      words,
    ]);
    expect(stop(true).printed.at(-1)).toBe(words); // a screen reader hears it at once
  });

  it("the time while it was paused is not counted", () => {
    const tally = chat();
    start(tally);
    run(tally, read("a.ts"), 10_000);
    tally.message(row("tool-call-cap-1", "Tool-call limit reached (1 calls)"));
    tally.status({ busy: false, statusLabel: "ready" });
    vi.advanceTimersByTime(3_600_000);
    expect(screen(tally)[0]).toMatch(/ 10s$/u);
    tally.message(row("resume-1"));
    tally.status({ busy: true, statusLabel: "thinking" });
    expect(screen(tally)[0]).toMatch(/ 1[01]s$/u);
  });

  it("Esc is answered at the key; another message closes the stopped work once", () => {
    const tally = chat();
    start(tally);
    run(tally, edit("token.ts"));
    tally.step({ id: "m", name: "shell", state: "running", detail: "npm run migrate" });
    vi.advanceTimersByTime(9_000);
    tally.stopping();
    expect(tally.getSnapshot().rows[0]?.text).toContain(
      "Stopping, waiting for npm run migrate to end",
    );
    tally.step({
      id: "m",
      name: "shell",
      state: "failed",
      detail: "npm run migrate",
      output: "Tool was interrupted before it produced a result.",
      elapsedMs: 9_000,
    });
    expect(tally.streamEnd("")).toEqual([]);
    expect(tally.status({ busy: false, statusLabel: "interrupted" })).toEqual([]);
    expect(tally.message(row("interrupt-1", "⊘ interrupted — killed 2 processes"))).toEqual([]);
    const rows = screen(tally);
    expect(rows[0]).toMatch(/^▌ Stopped by you/u);
    expect(rows[1]).toBe(
      "  cut off   npm run migrate, after 9s. It may have done a part of its work.",
    );
    expect(rows[3]).toMatch(/^ {2}\/continue goes on · or write what it should do instead/u);
    const closing = tally.asked("what did you do?");
    expect(closing).toHaveLength(1);
    expect(closing[0]?.text).toBe(
      "■ Stopped at 12:00 after 9s · 2 steps, changed token.ts, ran 1 command · Ctrl+O all steps",
    );
    expect(tally.leave()).toEqual([]);
  });

  it("leaving the program closes stopped work", () => {
    const tally = chat();
    start(tally);
    run(tally, read("a.ts"));
    tally.stopping();
    tally.status({ busy: false, statusLabel: "interrupted" });
    expect(texts(tally.leave())).toMatch(/^■ Stopped at 12:00 after 0s · 1 step, nothing changed/u);
  });

  it("a message that failed keeps its words, below the closing row", () => {
    const tally = chat();
    start(tally);
    run(tally, edit("package.json"), 5_000);
    const failure: TuiMessage = {
      ...row("sys-12", "Message failed: the sign-in has ended."),
      liveStream: "fold",
    };
    const rows = tally.message(failure, "Half an answer that was on the screen");
    expect(rows.map((it) => it.text)).toEqual([
      "■ Stopped at 12:00 after 5s · 1 step, changed package.json · Ctrl+O all steps",
      "Half an answer that was on the screen",
      "Message failed: the sign-in has ended.",
    ]);
  });
});

describe("a reply that is taken back", () => {
  it("is said, and the work goes on", () => {
    const tally = chat();
    start(tally);
    run(tally, read("a.ts"));
    const back: TuiMessage = {
      ...row("stream-withdrawn-1", "The unfinished reply was taken back (connection)."),
      liveStream: "discard",
    };
    expect(tally.message(back, "half")).toEqual([back]);
    expect(screen(tally)).toHaveLength(4);
  });

  it.each([false, true])(
    "is off the running rows at once and for good (steps before it: %s)",
    (steps) => {
      const tally = chat();
      start(tally, "explain the note");
      if (steps) run(tally, read("a.ts"));
      tally.delta("The note says that ");
      expect(screen(tally)[0]).toContain(steps ? "The note says that" : "Writing");
      const back: TuiMessage = {
        ...row("stream-withdrawn-1", "The unfinished reply was taken back (connection)."),
        liveStream: "discard",
      };
      tally.message(back, "The note says that ");
      for (let i = 0; i < 20; i += 1) {
        const rows = tally.getSnapshot().rows.map((it) => it.text);
        expect(rows.join("\n")).not.toMatch(/The note says|writing/iu);
        vi.advanceTimersByTime(400);
      }
      if (steps) expect(screen(tally)[0]).toMatch(/^▌ Working on "explain the note" {2,}/u);
      tally.delta("It is empty.");
      tally.message(says("a-final-1", "It is empty."));
      expect(tally.getSnapshot().rows).toEqual([]);
    },
  );
});

describe("what stays", () => {
  const close = (tally: RunTally, text = "Done."): string =>
    texts(tally.message(says("a-final-1", text)).slice(0, -1));

  it("names up to three steps", () => {
    const one = chat();
    start(one);
    run(
      one,
      shell("npm test", Array.from({ length: 212 }, (_, i) => `line ${i}`).join("\n")),
      9_000,
    );
    expect(close(one)).toBe("✓ Ran npm test · 212 lines · 9s · Ctrl+O opens it");
    const two = chat();
    start(two);
    run(two, edit("app/greet.js"), 7_000);
    run(two, shell("npm test"), 7_000);
    expect(close(two)).toBe("✓ Changed greet.js, ran npm test · 14s · /diff · Ctrl+O all steps");
    const wide = chat();
    start(wide);
    run(wide, shell(`npm test -- ${"part ".repeat(12)}`), 9_000);
    expect(close(wide)).toBe(`✓ Ran npm test -- ${"part ".repeat(12).trim()} · 1 line · 9s`); // the command comes first
    const long = chat();
    start(long);
    for (let i = 0; i < 3; i += 1)
      run(long, shell(`npm test -- part${i} ${"x".repeat(40)}`), 9_000);
    expect(close(long)).toBe("✓ 3 steps in 27s · ran 3 commands · Ctrl+O all steps"); // names that do not fit are counted
  });

  it("counts from the fourth step on, and names the changed files", () => {
    const tally = chat();
    start(tally);
    for (let i = 0; i < 14; i += 1) run(tally, read(`src/f${i}.ts`), 10_000);
    for (let i = 0; i < 6; i += 1) run(tally, shell(`npm test -- ${i}`), 10_000);
    for (const file of ["src/refund.ts", "src/total.ts", "test/refund.test.ts"])
      run(tally, edit(file), 14_000);
    expect(close(tally)).toBe(
      "✓ 23 steps in 4m 02s · read 14 files, ran 6 commands, changed 3 files\n  refund.ts, total.ts, refund.test.ts · /diff · Ctrl+O all steps",
    );
  });

  it("says when the last command failed, with its last three lines", () => {
    const one = chat();
    start(one);
    run(
      one,
      fails(
        "npm test",
        "first\nexpected 12.10, got 12.11\n  at src/refund.test.ts:41\n1 failed, 213 passed\n",
      ),
      9_000,
    );
    expect(close(one)).toBe(
      "✗ Ran npm test, failed · 9s · Ctrl+O opens it\n    expected 12.10, got 12.11\n      at src/refund.test.ts:41\n    1 failed, 213 passed",
    );
    const many = chat();
    start(many);
    for (let i = 0; i < 5; i += 1) run(many, shell(`echo ${i}`));
    run(many, edit("package.json"));
    run(many, fails("npm install", "npm error 404 not in this registry"), 1_000);
    expect(close(many)).toBe(
      "! 7 steps in 1s · ran 6 commands, changed 1 file, 1 failed\n  package.json · /diff · Ctrl+O all steps\n  The last command failed: npm install\n    npm error 404 not in this registry",
    );
  });

  it("a step that failed has its word, and no tick stands in front of a change that was not made", () => {
    const cause = "The old text is not in src/mod003.ts";
    const noEdit = { ...edit("src/mod003.ts"), state: "failed", output: cause } as const;
    const noRead = { ...read("src/no.ts"), state: "failed", output: "No such file" } as const;
    // The engine's card of a change that failed holds one word; the cause stands in its receipt.
    const bare = (error: unknown): Partial<TuiTool> & { name: string } => ({
      ...edit("src/mod003.ts"),
      state: "failed",
      output: "failed",
      summary: "failed",
      raw: JSON.stringify({ ok: false, path: "src/mod003.ts", error }),
    });
    const after = (...steps: (Partial<TuiTool> & { name: string })[]): string => {
      const tally = chat();
      start(tally);
      for (const it of steps) run(tally, it);
      return close(tally);
    };
    const end = " · 0s · Ctrl+O all steps";
    expect(after(noEdit)).toBe(
      `✗ Changing mod003.ts failed · 0.1s · Ctrl+O opens it\n    ${cause}`,
    );
    expect(after(noRead)).toMatch(/^✗ Reading src\/no\.ts failed · /u);
    for (const [error, words] of [
      [
        "edit 1: oldString not found. Tried exact, folded …",
        "the text to replace is not in the file",
      ],
      [
        "No such file or directory: /shop/src/mod003.ts",
        "No such file or directory: /shop/src/mod003.ts",
      ],
    ])
      expect(after(bare(error))).toBe(
        `✗ Changing mod003.ts failed · 0.1s · Ctrl+O opens it\n    ${words}`,
      );
    expect(after(bare(undefined))).toBe("✗ Changing mod003.ts failed · 0.1s · Ctrl+O opens it");
    expect(after(read("src/mod003.ts"), noEdit)).toBe(
      `✗ Read src/mod003.ts, changing mod003.ts failed${end}\n    ${cause}`,
    );
    expect(after(noRead, shell("ls"))).toBe(`! Reading src/no.ts failed, ran ls${end}`);
    expect(after(fails("npm test", "1 failed"), shell("ls"))).toBe(
      `! Ran npm test (failed), ls${end}`,
    );
    // Made good: the tick is right, and the failure is still told.
    expect(after(fails("npm test", "1 failed"), edit("src/a.ts"), shell("npm test"))).toBe(
      "✓ Ran npm test (failed), changed a.ts, ran npm test · 0s · /diff · Ctrl+O all steps",
    );
    expect(after(read("a.ts"), read("b.ts"), read("c.ts"), shell("ls"), noEdit, noEdit)).toBe(
      `! 6 steps in 0s · read 3 files, ran 1 command, 2 failed · Ctrl+O all steps\n  The last change failed: src/mod003.ts\n    ${cause}`,
    );
    expect(after(noRead, read("b.ts"), read("c.ts"), shell("ls"))).toBe(
      "✓ 4 steps in 0s · read 2 files, ran 1 command, 1 failed · Ctrl+O all steps",
    );
    // A look or a command after it does not make a change that failed good.
    expect(after(read("a.ts"), read("b.ts"), noEdit, shell("ls"))).toContain(
      "The last change failed: src/mod003.ts",
    );
  });

  it("a call the person said no to never counts as failed", () => {
    const tally = chat();
    start(tally);
    tally.step({ id: "x", name: "shell", state: "queued", detail: "rm -r build" });
    tally.step({
      id: "x",
      name: "shell",
      state: "failed",
      detail: "rm -r build",
      output:
        "Tool shell was declined — you chose deny on its approval card. [TUI-TOOL-002]\nDeclined: the operator chose deny on the approval prompt",
      summary: "failed",
    });
    expect(tally.steps.failed()).toBe(0);
    expect(close(tally)).toBe("– Not run: rm -r build (you said no)");
    const many = chat();
    start(many);
    for (let i = 0; i < 5; i += 1) run(many, shell(`echo ${i}`));
    run(many, {
      name: "shell",
      state: "failed",
      detail: "rm -r build",
      output: "Tool shell was declined — you chose deny on its approval card.",
      summary: "failed",
    });
    expect(close(many)).toBe("✓ 6 steps in 0s · ran 5 commands, 1 not run · Ctrl+O all steps");
  });

  it("a call that never began because the connection dropped is not run either", () => {
    const tally = chat();
    start(tally);
    tally.message(says("a-seg-1", "I read the note."));
    tally.step({ id: "x", name: "file_read", state: "queued", detail: "note.txt" });
    expect(screen(tally)).toEqual([expect.stringMatching(/^▌ I read the note\. +0s$/u)]);
    tally.step({
      id: "x",
      name: "file_read",
      state: "failed",
      detail: "note.txt",
      output:
        "Not run: the connection dropped before the reply finished, so the reply was sent again.",
    });
    expect(close(tally)).toBe(
      "– Not run: note.txt (the connection dropped before the reply finished)",
    );
  });

  it("a command without output has words, never a number alone", () => {
    const tally = chat();
    start(tally);
    run(tally, {
      name: "shell",
      state: "failed",
      detail: "exit 3",
      output: "exit 3",
      summary: "exit 3",
    });
    expect(close(tally)).toBe("✗ Ran exit 3, failed · 0.1s · Ctrl+O opens it\n    without output");
  });

  it("reads the end of a long output from its file", () => {
    const tally = chat({ readOutput: () => `${"x".repeat(99_000)}\nthe real end` });
    start(tally);
    run(tally, { ...fails("make", "only the beginning"), outputPath: "/saved/output.txt" });
    expect(close(tally)).toContain("    the real end");
  });

  it("counts all lines of a long change, not the ones that fit the event", () => {
    const lines = (count: number): string => Array.from({ length: count }, (_, i) => `+line ${i}`).join("\n");
    const diff = (count: number): string => `--- /dev/null\n+++ b/long.txt\n@@ -0,0 +1,${count} @@\n${lines(count)}`;
    const tally = chat({ readOutput: () => diff(3_000) });
    start(tally);
    run(tally, { name: "file_write", state: "ok", detail: "long.txt", output: `${diff(970)}\n…(truncated)`, outputPath: "/saved/output.txt" });
    expect(close(tally)).toContain("+3000 −0");
  });

  it("counts the lines that the engine left out of an output, and says so in plain words", () => {
    const tally = chat();
    start(tally);
    run(
      tally,
      shell(
        "seq 1 200",
        "[Salience compressor collapsed 0 progress frames and 196 repetitive lines.]\n1\n2\n[… 196 similar lines collapsed …]\n199\n200\n",
      ),
    );
    expect(close(tally)).toBe("✓ Ran seq 1 200 · 200 lines · 0.1s · Ctrl+O opens it");
    expect(tally.steps.output(tally.steps.page(1, 1, false)[0]!)).toBe(
      "1\n2\n… 196 lines that look alike are left out\n199\n200\n",
    );
  });

  it("a long run fits its counts into two rows", () => {
    const tally = chat();
    start(tally);
    for (let i = 0; i < 400; i += 1) {
      run(tally, read(`src/f${i}.ts`), 1);
      run(tally, edit(`src/g${i}.ts`), 1);
      run(tally, shell(`npm test ${i}`), 1);
    }
    vi.setSystemTime(NOON + 10 * 3_600_000);
    const rows = close(tally).split("\n");
    expect(rows).toEqual([
      "✓ 1,200 steps in 10h 00m, done at 22:00 · read 400 files, ran 400 commands",
      "  changed 400 files · /diff · Ctrl+O all steps",
    ]);
  });
});

describe("texts of the agent", () => {
  const long = (n: number): string => `Text ${n}. ${"This sentence says something. ".repeat(20)}`;

  it("short ones are only in the list; three long ones stay in the chat, the fourth is only in the list", () => {
    const tally = chat();
    start(tally);
    const printed: TuiMessage[] = [];
    for (let i = 0; i < 50; i += 1) {
      printed.push(
        ...tally.message(says(`a-seg-${i}`, i % 2 === 0 ? long(i) : `Short remark ${i}.`)),
      );
      run(tally, read("a.ts"));
    }
    expect(printed.map((it) => it.text)).toEqual([long(0), long(2), long(4)]);
    expect(tally.steps.page(0, 500, false).filter((it) => it.word === "said")).toHaveLength(50);
  });

  it("the last long text is printed when the run ends without another one", () => {
    const tally = chat();
    start(tally);
    for (let i = 0; i < 5; i += 1) {
      tally.message(says(`a-seg-${i}`, long(i)));
      run(tally, read("a.ts"));
    }
    const rows = tally.status({ busy: false, statusLabel: "ready" });
    // The fourth long text is not in the chat, and the closing row says that the list has more.
    expect(rows.map((it) => it.text)).toEqual([
      "✓ 5 steps in 0s · read 1 file · and 1 note · Ctrl+O all steps",
      long(4),
    ]);
  });

  it("draws an answer from its first letter before the first step, later only once it is long", () => {
    const tally = chat();
    start(tally);
    tally.delta("Hel");
    expect(tally.showsText()).toBe(true);
    tally.message(says("a-seg-1", "Hello."));
    run(tally, read("a.ts"));
    tally.delta("Now I ");
    expect(tally.showsText()).toBe(false);
    expect(screen(tally)[1]).toMatch(/writing$/u);
    tally.delta("write a long answer. ".repeat(12));
    expect(tally.showsText()).toBe(true);
  });

  it("an answer that comes only as a stream is printed below the closing row", () => {
    const tally = chat();
    start(tally);
    run(tally, shell("ls"));
    expect(tally.streamEnd("Here is the answer.").map((it) => it.text)).toEqual([
      "✓ Ran ls · 1 line · 0.1s · Ctrl+O opens it",
      "Here is the answer.",
    ]);
  });

  it("one row after 10, 20, 40, 80 … minutes", () => {
    const printed: string[] = [];
    const tally = chat({ print: (rows) => printed.push(...rows.map((it) => it.text)) });
    start(tally);
    tally.message(says("a-seg-1", "The first 6 pages are moved and their tests pass."));
    run(tally, edit("a.ts"));
    for (let minute = 1; minute <= 8 * 60; minute += 1) {
      vi.setSystemTime(NOON + minute * 60_000);
      vi.advanceTimersByTime(1_000);
    }
    expect(printed).toHaveLength(6);
    expect(printed[0]).toBe(
      '12:10  1 step, 1 file changed. "The first 6 pages are moved and their tests pass."',
    );
    expect(printed[1]).toBe("12:20  1 step, 1 file changed."); // nothing was said since
  });

  it("a remote chat does not say which text is the last: it is printed when the work is over", () => {
    const tally = chat({ remote: true });
    start(tally);
    for (let i = 0; i < 9; i += 1) {
      run(tally, shell(`ls ${i}`));
      expect(tally.streamEnd(`Part ${i} is done.`)).toEqual([]);
    }
    expect(tally.status({ busy: false, statusLabel: "ready" }).map((it) => it.text)).toEqual([
      expect.stringMatching(/^✓ 9 steps in 0s · ran 9 commands/u),
      "Part 8 is done.",
    ]);
  });

  it("the rounds of /goal are one run", () => {
    const tally = chat();
    tally.asked("/goal run make the tests pass");
    expect(texts(tally.message(row("goal-start-1", "goal started")))).toBe("goal started");
    for (let round = 1; round <= 3; round += 1) {
      tally.status({ busy: true, statusLabel: "thinking" });
      run(tally, shell(`npm test ${round}`));
      run(tally, shell(`npm run lint ${round}`));
      expect(tally.message(says(`a-final-${round}`, `Round ${round} is over.`))).toEqual([]);
      expect(tally.status({ busy: false, statusLabel: "ready" })).toEqual([]);
      if (round < 3) expect(tally.message(row(`goal-iter-${round}-x`, "iteration"))).toEqual([]);
    }
    expect(tally.message(row("goal-done-1", "goal met")).map((it) => it.text)).toEqual([
      expect.stringMatching(/^✓ 6 steps in 0s · ran 6 commands · Ctrl\+O all steps$/u),
      "Round 3 is over.",
      "goal met",
    ]);
  });
});

describe("which rows reach the chat", () => {
  const engine = readFileSync(
    fileURLToPath(new URL("./live-controller.ts", import.meta.url)),
    "utf8",
  );
  /** Every beginning of a row id that the engine writes, read out of its source. */
  const ids = [
    ...new Set(
      [...engine.matchAll(/\bid: (?:`([^`$]*)|"([^"]+)")/gu)]
        .map((it) => it[1] ?? it[2] ?? "")
        .filter((id) => id !== ""),
    ),
  ];
  const expected: Record<Exclude<RowPlace, "other">, readonly string[]> = {
    always: ["a-final-"],
    between: ["a-seg-"],
    account: [
      "access-ended-",
      "account-",
      "approval-rule-",
      "approval-rule-again-",
      "approval-rule-err-",
      "failover-",
      "failover-metered-declined-",
      "failover-metered-denied-",
      "failover-rollback-",
      "failover-signed-out-",
      "failover-skipped-",
      "full-access-",
      "omega-withheld-",
      "payer-",
      "permission-mode-",
      "sentinel-budget-",
      "sentinel-budget-society-",
      "sys-access-",
      "sys-payer",
      "task-permission-restore-",
      "task-permission-start-",
      "unsaved-sign-in-",
    ],
    note: [
      "access-details-",
      "autocompact-",
      "autocompact-hold-",
      "autocompact-plan-",
      "autocompact-receipt-",
      "autocompact-released-",
      "completion-file-check-",
      "context-recovery-",
      "evidence-",
      "goal-iter-",
      "normal-turn-goal-open-",
      "progress-label-",
      "provider-recovery-",
      "replaced-change-",
      "soc-plan-start-",
    ],
    secret: ["tool-secret-"],
    block: ["interrupt-", "resume-", "tool-call-cap-", "worked-"],
    checked: ["verify-caveat-"],
  };
  const other = new Set(
    `told- refused-answer- refused-answer-why- interrupt-left- sys-starts-on- start-safety- undo- redo- auto-model- auto-model-feedback- auto-model-toggle- autocompact-failed- autocompact-stopped- bg-follow- bg-runtime-
    browser-grounding-unresolved- browser-profile- cancel-task- candidate-resolution-audit-receipt- candidate-resolution-gate-
    candidate-resolution-presentation-mismatch- candidate-resolution-unresolved- candidate-verify-resolved- cmd- cmd-empty-turn-
    cmd-err- cmd-late- cmd-progress- cmd-stop- completion-red-green- computed-result-fidelity-unresolved- connect- connect-busy-
    ctx-warn- default-model- deprecated- deterministic-execution-evidence-unresolved- dream-ready- edited- effort-route- elicit-
    evidence-finalization-deadline- evidence-finalization-unresolved- execution-result-reconciliation-unresolved- external-
    fanout- forge- forge-not-attached- forge-receipt- forge-refused- forget-named-users- forget-undo- goal-busy- goal-done-
    goal-err- goal-esc- goal-start- goal-status- goal-stop- goal-turn- handoff- hooks-config- img- key-home- local-memory-
    managed-settings- mcp- mcp-late- mcp-reauth- mcp-reauth-progress- mcp-surface- mcp-warning- mem- mem-search- memory-masked-
    memory-secrets- memory-upgrade- mention- merge- mode- model-switch- model-switch-compact- model-switch-compact-done-
    normal-turn-goal-stop- not-computed- oauth-login- output-limit- past-turns- pid- pinned- post-answer-audit-budget-exhausted-
    post-turn-failed- provider-recovery-failed- qs- queue-limit- queue-stop- queued- reduced-trust- resume-held- rsi- rsi-error-
    sched-cut-off- sched-refused- sched-skip- sched-stop- sched-unsaved- scheduled-cycle- script-run-recording- sh- sh-err-
    sh-esc- sh-esc-unstopped- shell-cmd- sign-in-host- skills-loaded- skills-withheld- soc-nofinal- soc-nofinal-receipts-
    soc-recap- soc-truth- society-refused- society-verify-unconfined- steer- steer-deferred- stream-withdrawn-
    strict-task-tool-cap-witness- summary-model- sys- sys-demo- sys-hold- sys-keyless- sys-mcp-wait sys-network-none sys-no-held-
    sys-noboot- sys-noboot-err- sys-noboot-late- sys-noboot-refuse- sys-noboot-slow- sys-queue-restored- sys-resume-empty-
    sys-resumed- sys-retry-fail- sys-retry-ok- sys-retry-start- sys-sanitize- sys-saved-session- sys-shared-session- sys-schedules-not-saved- sys-schedules-unreadable
    sys-shell-noboot- sys-start-drop- sys-start-err sys-start-fix- sys-stored-choice sys-unread- trust-applied- trust-withheld-
    turn-progress- verified-answer-retry-unresolved-`.split(/\s+/u),
  );
  /** Passes that run after an answer: their rows are `<id>-<turn>` and `<id>-failed-<turn>`. A running shell is no row. */
  const passes = new Set(
    `answer-contract-audit browser-completion-continuation browser-evidence-continuation browser-grounding-gate
    candidate-resolution-remediation candidate-verify computed-result-fidelity-gate deterministic-execution-evidence-gate
    evidence-finalization-gate execution-result-reconciliation implementation-completion-continuation
    normal-turn-goal-continuation response-scope-fidelity-gate structured-row-mapping-deadline verified-answer-retry`.split(
      /\s+/u,
    ),
  );

  it("every row the engine can write has its place; a new one has to be decided here", () => {
    const placed = new Map<string, RowPlace>();
    for (const [place, list] of Object.entries(expected))
      for (const id of list) placed.set(id, place as RowPlace);
    for (const id of other) placed.set(id, "other");
    expect(ids.filter((id) => !placed.has(id) && !passes.has(id) && id !== "tool-")).toEqual([]);
    for (const id of passes) {
      expect([id, whereRowGoes(row(`${id}-3-x`))]).toEqual([
        id,
        id === "normal-turn-goal-continuation" ? "note" : "other",
      ]);
      expect(whereRowGoes(row(`${id}-failed-3-x`))).toBe("other");
    }
    for (const id of ids.filter((it) => placed.has(it))) {
      expect([id, whereRowGoes(row(`${id}${/-$/u.test(id) ? "x1" : ""}`))]).toEqual([
        id,
        placed.get(id),
      ]);
    }
    // Ids whose beginning is a variable: the two forms of a pass, a doubt about the work, what `/diff` left out.
    const variable = [...engine.matchAll(/\bid: `(\$\{[^}]*\})/gu)].map((it) => it[1]);
    expect(variable).toEqual([
      "${options.id}",
      "${options.id}",
      '${line.kind === "caveat" ? "verify-caveat" : "verify-tree"}',
      "${id}",
    ]);
    for (const id of ["soc-plan-", "soc-start-", "soc-mesh-", "soc-end-", "soc-rollup-"])
      expect(whereRowGoes(row(`${id}7`))).toBe("note");
    expect(whereRowGoes(row("sys-41"))).toBe("always");
    expect(whereRowGoes(row("something-new-1"))).toBe("other");
  });

  const send = (id: string, n = 500): { printed: readonly TuiMessage[]; tally: RunTally } => {
    const tally = chat();
    start(tally);
    for (let i = 0; i < 4; i += 1) run(tally, read(`${i}.ts`));
    const printed = Array.from({ length: n }, (_, i) =>
      tally.message(row(`${id}${i}-x`, `${id} number ${i}`)),
    ).flat();
    return { printed, tally };
  };
  const closing = (tally: RunTally): string =>
    texts(tally.message(says("a-final-1", "Done.")).slice(0, -1));

  it.each([
    ["soc-start-", 0, ""],
    ["mcp-late-", 5, "and 495 notes"],
    ["tool-secret-", 1, "and 499 notes"],
    ["payer-", 10, "and 490 notes"],
  ])("500 rows of %s: %d are printed, the others are in the list", (id, count, words) => {
    const { printed, tally } = send(id);
    expect(printed).toHaveLength(count);
    if (id === "payer-")
      expect(screen(tally)[3]).toMatch(/^ {2}payer- number 499 · Esc stops · Ctrl\+O steps$/u);
    expect(tally.steps.page(0, 9_999, false).filter((it) => it.word === "note")).toHaveLength(
      500 - count,
    );
    const last = closing(tally);
    if (words === "") expect(last).not.toContain("note");
    else expect(last).toContain(words);
  });

  it("the app's own rows have the same bound, and Enter makes room again", () => {
    const tally = chat();
    start(tally);
    expect(Array.from({ length: 9 }, () => tally.own("something")).filter(Boolean)).toHaveLength(5);
    tally.asked("/help");
    expect(tally.own("the answer to /help")).toBe(true);
  });

  it("every command gets its answer, whether it is echoed or not and whatever the engine prints", () => {
    const tally = chat();
    start(tally);
    for (let i = 0; i < 40; i += 1) {
      tally.typed();
      for (let n = 0; n < 9; n += 1) tally.message(row(`unknown-${n}`, `a row of the engine ${n}`));
      expect(tally.own(`the answer to command ${i}`)).toBe(true);
    }
  });

  it("the same account row is printed once, another number makes it another row", () => {
    const tally = chat();
    start(tally);
    const printed = ["80 percent", "80 percent", "95 percent"].flatMap((text, i) =>
      tally.message(row(`sentinel-budget-${i}`, text)),
    );
    expect(printed.map((it) => it.text)).toEqual(["80 percent", "95 percent"]);
  });

  it("the person's own command keeps ten lines, of more only the first and last five", () => {
    const tally = chat();
    const card = (n: number): string =>
      [
        "  ┌─ ! $ seq",
        ...Array.from({ length: n }, (_, i) => `  │ ${i + 1}`),
        "  │ ↳ exit 0",
        "  └─",
      ].join("\n");
    expect(texts(tally.message(row("sh-1", card(10))))).toBe(card(10));
    const short = texts(tally.message(row("sh-2", card(60)))).split("\n");
    expect(short).toHaveLength(1 + 5 + 1 + 5 + 2);
    expect(short[6]).toBe("  │ … 50 more lines · Ctrl+O opens all");
    expect(short[7]).toBe("  │ 56");
    expect(tally.steps.output(tally.steps.page(1, 1, false)[0]!)).toContain("\n30\n");
  });
});

describe("every width, plain words", () => {
  const sentences = [
    "移动退款页面：它们的总额差一分钱。然后运行全部测试。",
    "Moved 👩‍👩‍👧‍👦 the pages 🎉 and it works 🎉🎉🎉 now again and again and again and again.",
    "x".repeat(300),
    "The rounding happens twice. I take the second one out.",
  ];
  const names = [
    "src/支付/退款页面组件的完整名称.ts",
    `src/${"y".repeat(160)}.ts`,
    "src/a b 🎉.ts",
  ];
  const FORBIDDEN =
    /\b(?:tools?|turns?|tokens?|receipts?|lanes?|society|sessions?|subagents?|guard|cap)\b|TUI-/iu;

  it.each([59, 60, 80, 100, 200])(
    "no row is wider than %d columns, and none speaks in inside words",
    (columns) => {
      for (const text of sentences) {
        const tally = chat({ firstClosing: () => undefined }, columns);
        start(tally, text);
        const seen: string[] = [];
        const look = (): void => void seen.push(...screen(tally));
        look();
        tally.message(says("a-seg-1", text));
        for (const file of names) run(tally, edit(file), 2_000);
        look();
        for (let i = 0; i < 3; i += 1)
          run(tally, fails(`npm test -- ${names[1]} ${text}`, `${text}\n${text}`), 2_000);
        look();
        tally.step({ id: "r", name: "shell", state: "running", detail: text });
        look();
        tally.approval("q", true);
        look();
        tally.approvalDone("q");
        tally.stopping();
        look();
        tally.step({
          id: "r",
          name: "shell",
          state: "failed",
          detail: text,
          output: "Tool was interrupted before it produced a result.",
        });
        tally.status({ busy: false, statusLabel: "interrupted" });
        look();
        tally.message(row("resume-1"));
        tally.status({ busy: true, statusLabel: "thinking" });
        tally.message(row("tool-call-cap-1", "Tool-call limit reached (32 calls)"));
        look();
        tally.message(row("resume-1"));
        const end = texts(tally.message(says("a-final-1", "Done.")).slice(0, -1)).split("\n");
        expect(end.length).toBeLessThanOrEqual(6);
        for (const line of seen) expect(stringWidth(line), line).toBeLessThanOrEqual(columns);
        for (const line of end) expect(stringWidth(line) + 2, line).toBeLessThanOrEqual(columns);
        for (const line of [...seen, ...end]) expect(line).not.toMatch(FORBIDDEN);
      }
    },
  );

  it("a very small window gets two rows", () => {
    const tally = chat({}, 59);
    start(tally);
    run(tally, read("a.ts"));
    expect(screen(tally)).toHaveLength(2);
    tally.fitTo({ columns: 100, rows: 15, calm: false, key: true });
    expect(screen(tally)).toHaveLength(2);
    tally.fitTo({ columns: 100, rows: 16, calm: false, key: true });
    expect(screen(tally)).toHaveLength(4);
  });

  it("the last row names /steps when another action sits on Ctrl+O", () => {
    const tally = chat();
    tally.fitTo({ columns: 100, rows: 40, calm: false, key: false });
    start(tally);
    run(tally, read("a.ts"));
    expect(screen(tally)[3]).toBe("  Nothing needs you · Esc stops · /steps shows all");
  });

  it("without motion the clock moves every five seconds", () => {
    const tally = chat();
    tally.fitTo({ columns: 100, rows: 40, calm: false, motion: "off", key: true });
    let drawn = 0;
    tally.subscribe(() => void (drawn += 1));
    start(tally);
    drawn = 0;
    vi.advanceTimersByTime(60_000);
    expect(drawn).toBe(12);
  });

  it("/access on: the rows change every ten seconds at most, and what matters is printed once", () => {
    const tally = chat();
    tally.fitTo({ columns: 100, rows: 40, calm: true, key: true });
    let drawn = 0;
    tally.subscribe(() => void (drawn += 1));
    start(tally);
    const before = drawn;
    for (let i = 0; i < 600; i += 1) run(tally, read(`${i}.ts`), 100);
    expect(drawn - before).toBeLessThanOrEqual(7);
    expect(screen(tally).join("\n")).not.toMatch(/\d+s\b/u);
    expect(texts(tally.approval("q", false))).toBe("Waits for your answer.");
    tally.approvalDone("q");
    expect(texts(tally.message(row("tool-call-cap-1", "Tool-call limit reached (32 calls)")))).toBe(
      "Paused after 32 steps, the limit for one go. /continue goes on where it was.",
    );
  });
});

describe("cost", () => {
  it("100,000 steps: the same rows, at most four redraws a second, bounded memory", () => {
    const tally = chat();
    let drawn = 0;
    tally.subscribe(() => void (drawn += 1));
    start(tally);
    const work = [
      read("src/a.ts"),
      shell("npm run lint", "x".repeat(4_000)),
      edit("src/b.ts"),
      fails("npm test", `${"y".repeat(4_000)}\n1 failed`),
    ];
    const step = (i: number): void =>
      run(
        tally,
        { ...work[i % 4]!, ...(i % 4 === 0 ? { detail: `src/f${i % 20_000}.ts` } : {}) },
        10,
      );
    for (let i = 0; i < 1_000; i += 1) step(i);
    const early = screen(tally).length;
    drawn = 0;
    const from = Date.now();
    for (let i = 1_000; i < 100_000; i += 1) step(i);
    expect(screen(tally)).toHaveLength(early);
    expect(screen(tally)[2]).toBe("  so far    100,000 steps · changed b.ts");
    expect(drawn / ((Date.now() - from) / 1_000)).toBeLessThanOrEqual(4.1);
    // What is kept: the newest 2,000 steps and 500 that failed, their outputs within 16 MB.
    const kept = tally.steps.page(0, Number.MAX_SAFE_INTEGER, false);
    expect(kept.length).toBe(2_500);
    expect(kept.reduce((sum, it) => sum + (it.output?.length ?? 0), 0)).toBeLessThanOrEqual(
      16 * 1024 * 1024,
    );
    expect(tally.steps.lost()).toBe(98_000);
    expect(tally.steps.total()).toBe(100_000);
    expect(tally.steps.failed()).toBe(25_000);
  }, 60_000);
});
