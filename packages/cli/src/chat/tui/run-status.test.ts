import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import stringWidth from "string-width";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatAutoCompactConsentPrompt } from "../auto-compaction.js";
import { formatContextRecoveryNotices, ownStopWords } from "./context-recovery-notice.js";
import { formatNormalTurnContinuationHint } from "./normal-turn-continuation.js";
import { describeLiveActivity } from "./live-activity.js";
import { createLiveActivityTracker } from "./live-activity-tracker.js";
import { whereRowGoes, type RowPlace } from "./run-rows.js";
import { createRunTally, type RunTally, type RunTallyOptions } from "./run-status.js";
import { callWord } from "./call-word.js";
import { salientToolCallDetail } from "./tool-format.js";
import { replacedChangeNotice } from "./tool-output-preview.js";
import { isClosingRow } from "./terminal-row.js";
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
  const call = callWord(tool.name, tool.detail);
  tally.step({ id, name: tool.name, state: "running", detail: tool.detail ?? "", call });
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

/** The two other file tools, with the result that each of them gives back. */
const remove = (file: string, kind = "file"): Partial<TuiTool> & { name: string } => ({
  name: "file_delete",
  detail: file,
  output: "done",
  raw: JSON.stringify({ path: file, deleted: true, kind, evidence: { path: file } }, null, 2),
  summary: "done",
});
const move = (from: string, to: string, copied = false): Partial<TuiTool> & { name: string } => ({
  name: "file_move",
  detail: `from=${from} to=${to}${copied ? " copy" : ""}`,
  output: "done",
  raw: JSON.stringify({ from, to, moved: !copied, copied, evidence: { from, to } }, null, 2),
  summary: `${copied ? "copied" : "moved"} ${from} → ${to}`,
});
const cutOff = (command: string): Partial<TuiTool> & { name: string } => ({
  name: "shell",
  state: "failed",
  detail: command,
  output: "Tool was interrupted before it produced a result.",
});

const says = (id: string, text: string): TuiMessage => ({ id, role: "assistant", text });

describe("a last answer that is word for word the refused one above it", () => {
  const ANSWER = "Made index.html with 3 levels.\n\nOpen it in a browser.";
  const STAYS = "Omega stays with this answer.";
  /** A turn whose first answer a second look refused. */
  const refused = (options: RunTallyOptions = {}): RunTally => {
    const tally = chat(options);
    start(tally, "make a game");
    run(tally, edit("index.html"));
    expect(texts(tally.message(says("refused-answer-1", ANSWER)))).toContain(ANSWER);
    return tally;
  };

  it("is not printed again: one line says that Omega stays with it", () => {
    const tally = refused();
    tally.delta(ANSWER);
    const streamed = tally.streamEnd(`${ANSWER}\n`);
    expect(texts(streamed)).toContain(STAYS);
    expect(texts(streamed)).not.toContain("Open it in a browser.");
    expect(texts(refused().message(says("a-final-1", ANSWER)))).toMatch(
      /^✓ Changed index\.html[^\n]*\nOmega stays with this answer\.$/u,
    );
  });

  it("the rows go on through it: the time is that of the message, and the row that stays comes once", () => {
    const tally = chat();
    start(tally, "make a game");
    run(tally, edit("index.html"), 60_000);
    expect(texts(tally.message(says("refused-answer-1", ANSWER)))).toBe(ANSWER);
    tally.message(
      row("second-look-1", "↻ A second look found: the sound is missing. Omega works on it."),
    );
    vi.advanceTimersByTime(8_000);
    expect(doing(tally)).toMatch(/^● .* · 1m 0[89]s · Esc stops$/u);
    expect(runs(tally)).toMatch(/^ {2}› Thinking · [89]s$/u);
    run(tally, edit("sound.js"), 2_000);
    const end = texts(tally.streamEnd("It has sound now."));
    expect(end).toMatch(/^✓ Changed index\.html, sound\.js · 1m 1\ds/u);
    expect(end).toContain("It has sound now.");
    expect(tally.status({ busy: false, statusLabel: "ready" })).toEqual([]);
  });

  it("a refused answer that stays the last one gets its closing row all the same", () => {
    const tally = refused();
    expect(texts(tally.status({ busy: false, statusLabel: "ready" }))).toMatch(
      /^✓ Changed index\.html/u,
    );
  });

  it("is printed whole when a number, a line or the question is another one", () => {
    for (const other of [ANSWER.replace("3", "4"), `${ANSWER}\nIt has sound.`])
      expect(texts(refused().streamEnd(other))).toContain(other);
    const tally = refused();
    tally.streamEnd(ANSWER);
    tally.status({ busy: false });
    start(tally, "say that again");
    expect(texts(tally.streamEnd(ANSWER))).toContain(ANSWER);
  });

  it("is printed whole when the first one does not stand on the screen", () => {
    const tally = refused();
    // With /verbose the chat prints every row itself, so nothing is replaced here.
    tally.setOpen(true);
    tally.message(says("refused-answer-2", ANSWER));
    tally.setOpen(false);
    expect(texts(tally.streamEnd(ANSWER))).toContain(ANSWER);
  });
});
const row = (id: string, text = id): TuiMessage => ({ id, role: "system", text });
function screen(tally: RunTally): string[] {
  vi.advanceTimersByTime(400);
  return tally
    .getSnapshot()
    .rows.map((it) => `${it.first ? "" : "  "}${it.mark}${it.mark === "" ? "" : " "}${it.text}`);
}
/** What it is doing, and what runs now. */
const doing = (tally: RunTally): string => screen(tally)[0] ?? "";
const runs = (tally: RunTally): string => screen(tally).at(-1) ?? "";
const texts = (rows: readonly TuiMessage[]): string => rows.map((it) => it.text).join("\n");

describe("the running rows", () => {
  it("one row before the first step, then what it is doing and what runs, whatever the number of steps", () => {
    const tally = chat();
    start(tally);
    expect(screen(tally)).toEqual(["● Thinking · 0s · Esc stops"]);
    tally.message(
      says(
        "a-seg-1",
        "The test only fails when the clock is behind. I look at how the age is counted.\n",
      ),
    );
    run(tally, shell("npm test -- login"), 6_000);
    expect(doing(tally)).toBe("● Looking at how the age is counted · 6s · Esc stops");
    expect(runs(tally)).toMatch(/^ {2}› Thinking · \d+s$/u);
    for (let i = 0; i < 4_999; i += 1) run(tally, read(`src/mod${i % 300}.ts`), 1);
    expect(screen(tally).length).toBeLessThanOrEqual(4);
  });

  it("no word of the person stands in it or in the row that stays, however long nothing is said", () => {
    for (const typed of [
      "sigend in",
      "can you add them in a sheet, ill addd it myself , and ny souldbt you add",
    ]) {
      const tally = chat();
      start(tally, typed);
      const seen: string[] = [...screen(tally)];
      for (let i = 0; i < 39; i += 1) {
        run(tally, i % 4 === 0 ? shell(`ls src/${i}`) : read(`src/${i}.ts`), 30_000);
        seen.push(...screen(tally));
      }
      vi.advanceTimersByTime(5 * 60_000);
      seen.push(...screen(tally), texts(tally.message(says("a-final-1", "Done."))));
      for (const word of typed.split(/[ ,]+/u).filter((it) => it.length > 4))
        expect(seen.join("\n")).not.toContain(word);
      expect(seen.join("\n")).not.toMatch(/Nothing needs you|window is open|so far|not run/u);
    }
  });

  it("the code of a script stands in no row, neither while it runs nor after a no nor in the row that stays", () => {
    const script =
      "python3 - <<'PY'\nfrom pathlib import Path\nimport re\np=Path('src/login.ts')\nprint(re.sub('a','b',p.read_text()))\nPY";
    const no = "Tool shell was declined — you chose deny on its approval card.";
    for (const end of [
      { state: "ok", output: "x" },
      { state: "failed", output: "Traceback: no such file" },
      { state: "failed", output: no },
    ] as const) {
      const tally = chat();
      start(tally);
      const seen: string[] = [];
      tally.step({
        id: "p",
        name: "shell",
        state: "running",
        detail: script.slice(0, 60),
        whole: script,
      });
      vi.advanceTimersByTime(4_000);
      expect(runs(tally)).toBe("  › Running a Python script · 4s");
      tally.step({ id: "p", name: "shell", detail: script.slice(0, 60), ...end });
      vi.advanceTimersByTime(2_000);
      expect(runs(tally)).toMatch(/^ {2}› Thinking · \ds$/u);
      seen.push(...screen(tally), texts(tally.message(says("a-final-1", "Done."))));
      expect(seen.join("\n")).toContain("a Python script");
      expect(seen.join("\n")).not.toMatch(/PY|pathlib|import|re\.sub/u);
      expect(screen(tally).join("\n")).not.toContain("you said no");
    }
  });

  it("a call without its main argument shows no name of another one", () => {
    const tally = chat();
    start(tally);
    for (const [name, detail, words] of [
      ["file_list", "maxEntries=50", "Looking at this folder"],
      ["file_list", "src", "Looking at src"],
      ["shop_update_price", "sku=12 price=3", "Using Shop update price"],
    ] as const) {
      tally.step({ id: name + detail, name, state: "running", detail });
      vi.advanceTimersByTime(1_500);
      expect(runs(tally)).toMatch(new RegExp(`^ {2}› ${words} · \\ds$`, "iu"));
      tally.step({ id: name + detail, name, state: "ok", detail });
      vi.advanceTimersByTime(1_500);
    }
  });

  it("a path with many equal signs is read at once", () => {
    const tally = chat();
    start(tally);
    const from = performance.now();
    tally.step({ id: "l", name: "file_list", state: "running", detail: `${"a=".repeat(29)}/ b` });
    expect(performance.now() - from).toBeLessThan(200);
  });

  it("thinking is counted from the end of what had a word of its own", () => {
    const checking = {
      tone: "working",
      phase: "checking the answer",
      elapsed: "1s",
      hint: "",
      waitingFor: "checking the answer",
    };
    let model: object = { tone: "working", phase: "thinking", elapsed: "1s", hint: "" };
    const tally = chat({ model: () => model as ReturnType<NonNullable<RunTallyOptions["model"]>> });
    start(tally);
    run(tally, read("a.ts"));
    vi.advanceTimersByTime(9_000);
    model = checking;
    vi.advanceTimersByTime(4_000);
    expect(runs(tally)).toBe("  › Checking the answer");
    model = { ...checking, phase: "thinking", waitingFor: undefined };
    vi.advanceTimersByTime(3_000);
    expect(runs(tally)).toMatch(/^ {2}› Thinking · [2-4]s$/u);
  });

  it("everything stands at the left, also in a very wide window", () => {
    const tally = chat({}, 240);
    start(tally);
    tally.message(
      says("a-seg-1", `I look at ${"one file after the other and ".repeat(9)}then I stop.`),
    );
    run(tally, read("a.ts"), 2_000);
    for (const it of screen(tally)) {
      expect(it).not.toMatch(/ {3}/u);
      expect(stringWidth(it)).toBeLessThanOrEqual(102);
    }
    expect(doing(tally)).toMatch(/ · 2s · Esc stops$/u);
  });

  it("says how to stop it in the second row when the first one has no room for it", () => {
    const tally = chat({}, 40);
    start(tally);
    tally.message(says("a-seg-1", "I look at how the age of a session is counted."));
    tally.step({ id: "a", name: "shell", state: "running", detail: "npm test" });
    vi.advanceTimersByTime(64_000);
    const [first, second] = screen(tally);
    expect(first).toMatch(/^● Looking at how the age .*… · 1m 04s$/u);
    expect(second).toBe("  › Running npm test · Esc stops");
    for (const it of [first!, second!]) expect(stringWidth(it)).toBeLessThan(42);
    tally.writing({ id: 1, name: "file_write", file: "src/pages/checkout/summary.ts", chars: 21 });
    tally.step({ id: "a", name: "shell", state: "ok", detail: "npm test" });
    tally.writing({ id: 2, name: "file_write", file: "src/pages/checkout/summary.ts", chars: 21 });
    vi.advanceTimersByTime(3_000);
    // How much came gives way to the way to stop it.
    expect(runs(tally)).toMatch(/^ {2}› Writing src\S*… · Esc stops$/u);
  });

  it("names the command from the moment it starts, and several steps at once by their number", () => {
    const tally = chat();
    start(tally);
    tally.step({ id: "a", name: "shell", state: "running", detail: "npm run build" });
    vi.advanceTimersByTime(14_000);
    expect(runs(tally)).toBe("  › Running npm run build · 14s");
    tally.step({ ...fails("npm run build", "error TS2322: no\n"), id: "a" } as TuiTool);
    for (const id of ["b", "c", "d"])
      tally.step({ id, name: "file_read", state: "running", detail: `src/${id}.ts` });
    vi.advanceTimersByTime(2_000);
    expect(runs(tally)).toMatch(/^ {2}› Reading 3 files · \ds$/u);
    tally.step({ id: "e", name: "grep", state: "running", detail: "refund in src" });
    vi.advanceTimersByTime(1_000);
    expect(runs(tally)).toMatch(/^ {2}› Reading src\/b\.ts and 3 more · \ds$/u);
  });

  it("says that it may be stuck after the third failure of the same command in a row, and what to do", () => {
    const tally = chat();
    start(tally);
    for (let i = 0; i < 4; i += 1) {
      run(tally, fails("npm test -- login", "expected 200, got 401"), 1_500);
      run(tally, edit("src/token.ts"), 1_500);
      run(tally, fails("npm test -- login", "expected 200, got 401"), 1_500);
    }
    expect(doing(tally)).toMatch(/^● It may be stuck, npm test -- login failed 8 times in a row/u);
    expect(tally.getSnapshot().rows[0]?.warn).toBe(true);
    run(tally, shell("npm test -- login"), 1_500);
    expect(doing(tally)).toMatch(/^● Checking the changes · /u);
    expect(tally.getSnapshot().rows[0]?.warn).toBe(false);
  });

  it("a team of any size is one row, and what needs the person comes first", () => {
    const tally = chat();
    start(tally, "move every page to the new form");
    const team = {
      words: (room: number) => ["team", "1,949 done, 43 work, 2 failed".slice(0, room)] as const,
      atWork: true,
      needYou: 0,
      asksFirst: true,
    };
    tally.facts({ team });
    expect(screen(tally)).toEqual([
      "● Working · 0s · Esc asks, then stops",
      "  › Team: 1,949 done, 43 work, 2 failed",
    ]);
    expect(tally.getSnapshot().rows.some((it) => it.team === true)).toBe(true);
    // The same number as at the top of the board.
    tally.facts({ team: { ...team, needYou: 2 } });
    expect(doing(tally)).toMatch(/^● 2 helpers need you · \ds · Esc asks, then stops$/u);
    tally.facts({ team: { ...team, needYou: 1, asksFirst: false } });
    expect(doing(tally)).toMatch(/^● 1 helper needs you · \ds · Esc stops$/u);
    // The question of the first Esc takes the first row, whatever else stood there, and goes again.
    tally.facts({
      team: { ...team, needYou: 1, asked: () => "Stop all 43 helpers?" },
      money: { spent: 79, limit: 80 },
    });
    expect(doing(tally)).toBe("● Stop all 43 helpers?");
    tally.facts({ team });
    expect(doing(tally)).toMatch(/^● Working · /u);
  });

  it("the row that stays names the way to the steps and not the team's key, which is the next message's soon, and a click on it is known", () => {
    const tally = chat();
    start(tally);
    run(tally, read("a.ts"));
    tally.facts({
      team: { words: () => ["team", "2 done"], atWork: false, needYou: 0, asksFirst: false },
    });
    const closed = texts(tally.message(says("a-final-1", "Done.")));
    expect(closed).toContain(" · /steps all steps");
    expect(closed).not.toContain("Ctrl+O");
    expect(isClosingRow("    a.ts · /steps all steps")).toBe(true);
  });

  it("says nothing of money until it is nearly gone", () => {
    const tally = chat();
    start(tally);
    run(tally, read("a.ts"));
    tally.facts({ helpers: 5, money: { spent: 12.5, limit: 80 } });
    expect(screen(tally).join("\n")).not.toContain("$");
    tally.facts({ money: { spent: 73.1, limit: 80 } });
    expect(doing(tally)).toMatch(/^● \$73\.10 of \$80\.00 used, it stops at \$80\.00 · /u);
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
    expect(doing(tally)).toMatch(/^● Reading the config loader · /u);
    tally.message(says("a-seg-1", "The loader reads three files."));
    run(tally, read("b.ts"), 6_000);
    expect(doing(tally)).toMatch(/^● The loader reads three files · /u);
    summary = "Fixing the order of the files";
    run(tally, edit("b.ts"), 31_000);
    expect(doing(tally)).toMatch(/^● Fixing the order of the files · /u);
    summary = undefined; // a long command runs: nothing newer to say
    run(tally, shell("npm test"), 60_000);
    expect(doing(tally)).toMatch(/^● Fixing the order of the files · /u);
    vi.advanceTimersByTime(11 * 60_000);
    expect(doing(tally)).toMatch(/^● Fixing the order of the files · /u);
  });

  it("after a silent minute and many steps an old sentence no longer stands for what is done", () => {
    const tally = chat();
    start(tally, "move every page to the new form");
    tally.message(says("a-seg-1", "I run the whole test suite."));
    run(tally, shell("npm test"), 25 * 60_000);
    expect(doing(tally)).toMatch(/^● Running the whole test suite · /u);
    for (let i = 0; i < 30; i += 1) run(tally, read(`${i}.ts`), 1_000);
    expect(doing(tally)).toMatch(/^● Looking through the files · /u);
    tally.message(says("a-seg-2", "I start the agents."));
    for (let i = 0; i < 30; i += 1) run(tally, read(`${i}.ts`), 1_000);
    expect(doing(tally)).toMatch(/^● Starting the agents · /u);
  });

  it("says that nothing changed only while every step just looked", () => {
    const so = (...steps: (Partial<TuiTool> & { name: string })[]): string => {
      const tally = chat();
      start(tally);
      run(tally, read("a.ts"));
      for (const it of steps) run(tally, it);
      return texts(tally.leave()).replace(
        /^■ Stopped at 12:00 after \d+s · \d+ steps?(?:, )?/u,
        "",
      );
    };
    const no = { state: "failed", output: "Tool x was declined — you chose deny" } as const;
    const end = " · Ctrl+O all steps";
    expect(so({ name: "grep", detail: "x" })).toBe(`nothing changed${end}`);
    expect(so(shell("sed -i s/a/b/ *.ts"))).toBe(`ran 1 command${end}`);
    expect(so(fails("make all", "no"))).toBe(`ran 1 command${end}`);
    expect(so(shell("rm x", "", no))).toBe(`nothing changed${end}`);
    expect(so({ name: "shop_update_price" })).toBe(`${end}`);
    expect(so({ name: "run_task_tree_society" })).toBe(`${end}`);
    expect(so({ name: "society:shell", detail: "make" })).toBe(`ran 1 command${end}`);
    expect(so(edit("a.ts"), shell("make"))).toBe(`changed a.ts, ran 1 command${end}`);
  });

  it("a command that runs or waits for a yes may be changing something already", () => {
    const no = "Tool shell was declined — you chose deny on its approval card.";
    for (const refused of [false, true]) {
      const tally = chat();
      start(tally);
      run(tally, read("a.ts"));
      const call = { id: "w", name: "shell", detail: "echo one > note.txt" };
      tally.step({ ...call, state: "running" });
      if (refused) tally.step({ ...call, state: "failed", output: no });
      expect(texts(tally.leave()).includes("nothing changed")).toBe(refused);
    }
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
    expect(runs(tally)).toBe("  › No word from the model for 18s");
    model = {
      tone: "retry",
      phase: "retrying in 4s",
      summary: "rate limited",
      elapsed: "19s",
      hint: "",
    };
    vi.advanceTimersByTime(1_000);
    expect(runs(tally)).toBe("  › Trying again in 4s");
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
    expect(screen(tally)).toEqual([
      expect.stringMatching(/^● Waiting for your answer · 3m 0\ds$/u),
    ]);
    expect(tally.getSnapshot().rows[0]?.warn).toBe(true);
    tally.approvalDone("q");
    expect(screen(tally).length).toBeGreaterThan(1);
    tally.approval("r", true);
    expect(doing(tally)).toBe("● 1 helper waits for your answer, the others go on · 0s");
    // It is the only one: nobody goes on.
    const words = () => ["helper", "Explore needs you"] as const;
    const team = { words, atWork: true, needYou: 1, asker: "Explore", asksFirst: true };
    tally.facts({ team: { ...team, othersWork: false } });
    expect(doing(tally)).toMatch(/^● Explore waits for your answer · \ds$/u);
    tally.facts({ team: { ...team, othersWork: true } });
    expect(doing(tally)).toContain("Explore waits for your answer, the others go on");
  });

  it("in a low window the card gets the rows", () => {
    const tally = chat();
    start(tally);
    run(tally, edit("build.ts"));
    tally.approval("q", false);
    for (const [rows, shown] of [
      [40, 1],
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
      expect(rows[0]).toMatch(/^● Paused after 32 steps, the limit for one go · /u);
      expect(rows.at(-1)).toBe("  /continue goes on where it was, or write something else");
      expect(tally.asked("/continue")).toEqual([]);
      expect(tally.message(row("resume-1", "↺ resuming the cancelled work"))).toEqual([]);
      expect(tally.status({ busy: true, statusLabel: "thinking" })).toEqual([]);
    }
    run(tally, read("last.ts"));
    const [closing] = tally.message(says("a-final-2", "All done."));
    expect(closing?.text).toMatch(/^✓ 481 steps in /u);
  });

  it("a run that repeats itself pauses and says so; the reason is gone when it goes on", () => {
    const tally = chat();
    start(tally);
    for (let i = 0; i < 33; i += 1) run(tally, read("a.ts"));
    const why = "The last 32 steps brought nothing new, so the message stopped with partial work.";
    expect(tally.message(row("no-progress-1", why))).toEqual([]);
    tally.status({ busy: false, statusLabel: "ready" });
    expect(doing(tally)).toMatch(/^● Paused: the last 32 steps brought nothing new · /u);
    expect(screen(tally).at(-1)).toContain("/continue goes on where it was");
    tally.message(row("resume-1", "↺ resuming the cancelled work"));
    tally.status({ busy: true, statusLabel: "thinking" });
    tally.message(row("tool-call-cap-1", "Tool-call limit reached (40 calls)"));
    expect(doing(tally)).toMatch(/^● Paused after 40 steps, the limit for one go/u);
  });

  it("what it uses stands in the rows at the bottom of the chat, not here", () => {
    const tally = chat();
    start(tally);
    for (let i = 0; i < 40; i += 1) run(tally, read(`f${i}.ts`));
    tally.facts({ used: { tokens: 1_239_000, dollars: 3.1 } });
    expect(screen(tally).join("\n")).not.toMatch(/tokens|\$/u);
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
    expect(screen(tally)[1]).toBe(`  › ${words}`);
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
    expect(doing(tally)).toMatch(/ 10s$/u);
    tally.message(row("resume-1"));
    tally.status({ busy: true, statusLabel: "thinking" });
    expect(doing(tally)).toMatch(/ 1[01]s · Esc stops$/u);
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
    expect(rows[0]).toBe("● Stopped by you · 9s");
    expect(rows[1]).toBe(
      "  › Cut off: npm run migrate, after 9s. It may have done a part of its work.",
    );
    expect(rows.at(-1)).toBe("  /continue goes on, or write what it should do instead");
    const closing = tally.asked("what did you do?");
    expect(closing).toHaveLength(1);
    expect(closing[0]?.text).toBe(
      "■ Stopped at 12:00 after 9s · 2 steps, changed token.ts, 1 cut off · Ctrl+O all steps\n  Cut off, it may have done a part of its work: npm run migrate",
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
    expect(screen(tally).length).toBeGreaterThan(1);
  });

  it.each([false, true])(
    "is off the running rows at once and for good (steps before it: %s)",
    (steps) => {
      const tally = chat();
      start(tally, "explain the note");
      if (steps) run(tally, read("a.ts"));
      tally.delta("The note says that it is empty. And ");
      expect(doing(tally)).toContain(steps ? "The note says that it is empty ·" : "Writing");
      const back: TuiMessage = {
        ...row("stream-withdrawn-1", "The unfinished reply was taken back (connection)."),
        liveStream: "discard",
      };
      tally.message(back, "The note says that it is empty. And ");
      for (let i = 0; i < 20; i += 1) {
        const rows = tally.getSnapshot().rows.map((it) => it.text);
        expect(rows.join("\n")).not.toMatch(/The note says|writing/iu);
        vi.advanceTimersByTime(400);
      }
      if (steps) expect(doing(tally)).toMatch(/^● Looking through the files · /u);
      tally.delta("It is empty.");
      tally.message(says("a-final-1", "It is empty."));
      expect(tally.getSnapshot().rows).toEqual([]);
    },
  );
});

describe("a long call while the model writes it", () => {
  /** The real clock of the silence, fed as the app feeds it. */
  const watched = (columns = 100) => {
    const tracker = createLiveActivityTracker(NOON);
    const tally = chat(
      {
        model: () => {
          const { busySince, lastDataAt, labelSince, outputChars, phaseLabel } = tracker.snapshot();
          return describeLiveActivity({
            now: Date.now(),
            busySince,
            lastDataAt,
            labelSince,
            outputChars,
            statusLabel: phaseLabel,
            tools: [],
            answerStreaming: false,
          });
        },
      },
      columns,
    );
    start(tally);
    tracker.status({ busy: true, statusLabel: "thinking" }, NOON);
    const writes = (name: string, file: string | undefined, chars: number, id = 1): void => {
      tracker.touch(Date.now());
      tally.writing({ id, name, chars, ...(file === undefined ? {} : { file }) });
    };
    return { tally, writes };
  };

  it("says what is written and how much came, for 90 seconds, and then that nothing comes any more", () => {
    const { tally, writes } = watched();
    run(tally, shell("npm test"));
    for (let second = 0; second < 90; second += 1) {
      writes("file_write", second < 3 ? undefined : "index.html", second * 400);
      vi.advanceTimersByTime(600); // and 400 more until the rows are drawn
      const rows = screen(tally);
      expect(rows.length).toBeGreaterThan(1);
      expect(rows.join("\n")).not.toMatch(/no word/iu);
      if (second === 2) expect(rows.at(-1)).toMatch(/^ {2}› Writing a file, 800 characters · /u);
      if (second > 3)
        expect(rows.at(-1)).toMatch(/^ {2}› Writing index\.html, [\d,]+ characters · /u);
    }
    expect(runs(tally)).toMatch(/^ {2}› Writing index\.html, 35,600 characters · \d+m \d\ds$/u);
    vi.advanceTimersByTime(30_000);
    expect(runs(tally)).toMatch(
      /^ {2}› Writing index\.html, 35,600 characters · no word from the model for 3\ds$/u,
    );
    // The file is complete and the step begins.
    tally.step({ id: "w", name: "file_write", state: "running", detail: "index.html" });
    expect(runs(tally)).toMatch(/^ {2}› Changing index\.html · /u);
  });

  it("before the first step it is the one row that is there", () => {
    const { tally, writes } = watched(80);
    writes("file_write", "index.html", 100);
    expect(screen(tally)).toEqual([expect.stringMatching(/^● Thinking · \ds · Esc stops$/u)]);
    vi.advanceTimersByTime(2_000);
    writes("file_write", "index.html", 12_000);
    expect(screen(tally)).toEqual([
      expect.stringMatching(/^● Writing index\.html, 12,000 characters · 2s · Esc stops$/u),
    ]);
    vi.advanceTimersByTime(40_000);
    expect(screen(tally)).toEqual([
      expect.stringMatching(/^● No word from the model for 40s · 43s · Esc stops$/u),
    ]);
  });

  it("a long path gives way, the number stays; commands and other calls have words of their own", () => {
    for (const [name, file, words] of [
      [
        "edit_file",
        `src/${"deep/".repeat(20)}page.ts`,
        /^ {2}› Writing src\/deep\/.*…, 1,200 characters · \d+s/u,
      ],
      ["shell", undefined, /^ {2}› Writing a command, 1,200 characters · \d+s/u],
      ["delegate_to_society", undefined, /^ {2}› Thinking · \d+s/u],
    ] as const) {
      const { tally, writes } = watched(60);
      run(tally, shell("ls"));
      writes(name, file, 600);
      vi.advanceTimersByTime(3_000);
      writes(name, file, 1_200);
      const second = runs(tally);
      expect(second).toMatch(words);
      expect(stringWidth(second)).toBeLessThan(60);
    }
  });

  it("a call that is there at once is not announced, and one that is taken back is forgotten", () => {
    const { tally, writes } = watched();
    run(tally, shell("npm test"));
    writes("shell", undefined, 40);
    expect(runs(tally)).toMatch(/› Thinking · /u);
    vi.advanceTimersByTime(5_000);
    writes("shell", undefined, 900);
    expect(runs(tally)).toContain("Writing a command, 900 characters");
    tally.writing(undefined);
    vi.advanceTimersByTime(1_000);
    expect(runs(tally)).toMatch(/› Thinking · /u);
  });

  it("the list of steps calls them helpers, as the rows do", () => {
    const tally = chat();
    start(tally);
    run(tally, { name: "delegate_to_society", detail: "Build a game" });
    expect(tally.steps.page(0, 99, false).at(-1)?.what).toBe("Run helpers · Build a game");
  });

  it("also when the helpers are done and Omega works alone", () => {
    const { tally, writes } = watched();
    tally.step({
      id: "team",
      name: "delegate_to_society",
      state: "running",
      detail: "Build a game",
    });
    // Nobody works yet: the helpers are chosen and the work is split up.
    vi.advanceTimersByTime(130_000);
    expect(runs(tally)).toMatch(/^ {2}› Getting the helpers ready · 2m 1\ds$/u);
    const team = { needYou: 0, asksFirst: false };
    const says4 = () => ["team", "4 work, 0 done"] as const;
    tally.facts({ team: { ...team, words: says4, atWork: true } });
    vi.advanceTimersByTime(1_000);
    expect(runs(tally)).toBe("  › Team: 4 work, 0 done");
    const saysEnd = () => ["team", "3 done, 1 failed"] as const;
    const ended = "3 helpers done, 1 failed";
    tally.facts({ team: { ...team, words: saysEnd, atWork: false, ended } });
    expect(runs(tally)).toBe("  › Team: 3 done, 1 failed");
    tally.step({ id: "team", name: "delegate_to_society", state: "ok", detail: "Build a game" });
    writes("file_write", "index.html", 600);
    vi.advanceTimersByTime(4_000);
    writes("file_write", "index.html", 12_000);
    expect(runs(tally)).toBe("  › Writing index.html, 12,000 characters · 4s");
    run(tally, shell("npm test"));
    vi.advanceTimersByTime(1_000);
    expect(runs(tally)).toMatch(/^ {2}› Thinking · /u);
  });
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
    expect(close(wide)).toBe("✓ Ran the tests · 1 line · 9s · Ctrl+O opens it"); // a long command by what it does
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

  it("a deleted, a moved and a copied file have their own words", () => {
    const after = (...steps: (Partial<TuiTool> & { name: string })[]): string => {
      const tally = chat();
      start(tally);
      for (const it of steps) run(tally, it);
      return close(tally);
    };
    const one = " · 0.1s · /diff · Ctrl+O opens it";
    expect(after(remove("src/mod001.ts"))).toBe(`✓ Deleted mod001.ts${one}`);
    expect(after(remove("src/old", "directory"))).toBe(`✓ Deleted old/${one}`);
    expect(after(move("src/mod025.ts", "archive/f.ts"))).toBe(
      `✓ Moved mod025.ts to archive/f.ts${one}`,
    );
    expect(after(move("src/a.ts", "src/b.ts"))).toBe(`✓ Moved a.ts to b.ts${one}`);
    expect(after(move("src/a.ts", "src/b.ts", true))).toBe(`✓ Copied a.ts to b.ts${one}`);
    expect(after(move("my copy", "d.ts"))).toBe(`✓ Moved my copy to d.ts${one}`);
    expect(after({ ...move("a.ts", "b.ts", true), raw: "{" })).toBe(`✓ Copied a.ts to b.ts${one}`);
    expect(after(edit("a.ts"), remove("b.ts"), move("c.ts", "d.ts"))).toBe(
      "✓ Changed a.ts, deleted b.ts, moved c.ts to d.ts · 0s · /diff · Ctrl+O all steps",
    );
    const moves = [..."abcde"].map((name) => move(`src/${name}.ts`, `old/${name}.ts`));
    expect(after(...moves.slice(0, 4))).toBe(
      "✓ 4 steps in 0s · moved 4 files\n  a.ts to old/a.ts, b.ts to old/b.ts, c.ts to old/c.ts, d.ts to old/d.ts · /diff",
    );
    expect(after(...moves)).toBe("✓ 5 steps in 0s\n  moved 5 files · /diff · Ctrl+O all steps");
    const no = { state: "failed", output: "Tool shell was declined — you chose deny." } as const;
    expect(
      after(
        remove("src/b.ts"),
        move("c.ts", "d.ts"),
        { ...shell("ls"), ...no },
        { ...shell("ls -a"), ...no },
      ),
    ).toBe(
      "✓ 4 steps in 0s · deleted 1 file, moved 1, 2 not run\n  deleted b.ts, moved c.ts to d.ts · /diff · Ctrl+O all steps",
    );
    expect(
      after(
        ...Array.from({ length: 9 }, (_, i) => edit(`${i}.ts`)),
        remove("x.ts"),
        remove("y", "directory"),
      ),
    ).toBe(
      "✓ 11 steps in 1s\n  changed 9 files, deleted 2 files and folders · /diff · Ctrl+O all steps",
    );
  });

  it("a file counts under the name it has now, and never as changed when it is gone", () => {
    const rows = (...steps: (Partial<TuiTool> & { name: string })[]): string | undefined => {
      const tally = chat();
      start(tally);
      for (const it of steps) run(tally, it);
      return /^■ Stopped at .* steps?, (.*?)(?: · Ctrl\+O all steps)?$/su.exec(
        texts(tally.leave()),
      )?.[1];
    };
    expect(rows(edit("src/a.ts"), remove("./src/a.ts"))).toBe("deleted a.ts");
    expect(rows(remove("src/a.ts"), edit("src/a.ts"))).toBe("changed a.ts");
    expect(rows(edit("old/a.ts"), remove("old", "directory"))).toBe("deleted old/");
    expect(rows(edit("a.ts"), move("a.ts", "b.ts"))).toBe("changed b.ts, moved a.ts to b.ts");
    expect(rows(move("a.ts", "b.ts"), move("b.ts", "c.ts"))).toBe("moved a.ts to c.ts");
    expect(rows(move("a.ts", "b.ts"), remove("b.ts"))).toBe("deleted a.ts");
    expect(rows(remove("src/a.ts"), edit("test/a.ts"))).toBe("changed test/a.ts, deleted src/a.ts");
    // A name that did not arrive whole is still no reason to say that nothing changed.
    expect(rows({ name: "file_move", detail: "from=src/a/very/long…", output: "done" })).toBe(
      "changed long…",
    );
  });

  it("deleted and moved files are named while it works, in the rows with the time and in the list", () => {
    const printed: string[] = [];
    const tally = chat({ print: (rows) => printed.push(...rows.map((it) => it.text)) });
    start(tally);
    tally.step({
      id: "m",
      name: "file_move",
      state: "running",
      detail: "from=src/a.ts to=old/a.ts",
    });
    expect(runs(tally)).toMatch(/^ {2}› Moving src\/a\.ts to old\/a\.ts/u);
    tally.step({ ...move("src/a.ts", "old/a.ts"), id: "m", state: "ok" });
    run(tally, remove("src/b.ts"), 2_000);
    screen(tally);
    vi.advanceTimersByTime(1_000);
    for (const file of ["c.ts", "d.ts", "e.ts"]) run(tally, edit(file));
    vi.setSystemTime(NOON + 10 * 60_000);
    vi.advanceTimersByTime(1_000);
    expect(printed).toEqual(["12:10  5 steps, 3 files changed, 1 deleted, 1 moved."]);
    expect(
      tally.steps.page(0, 9, false).flatMap((it) => (it.n === undefined ? [] : [it.word])),
    ).toEqual(["moved", "deleted", "changed", "changed", "changed"]);
    tally.stopping();
    tally.status({ busy: false, statusLabel: "interrupted" });
    expect(texts(tally.leave())).toContain("5 steps, changed 3 files, deleted 1, moved 1");
  });

  it("a delete or a move that was refused is not counted, and says so", () => {
    const refused = (tool: Partial<TuiTool> & { name: string }, error: string): string => {
      const tally = chat();
      start(tally);
      run(tally, {
        ...tool,
        state: "failed",
        output: "failed",
        summary: "failed",
        raw: JSON.stringify({ ok: false, error, evidence: { from: "a.ts", to: "b.ts" } }),
      });
      return close(tally);
    };
    expect(
      refused(remove("old"), "old is a non-empty directory. Pass recursive:true to delete it."),
    ).toBe("✗ Deleting old failed · 0.1s · Ctrl+O opens it\n    old is a non-empty directory");
    expect(refused(move("a.ts", "b.ts"), "b.ts is there already.")).toBe(
      "✗ Moving a.ts to b.ts failed · 0.1s · Ctrl+O opens it\n    b.ts is there already.",
    );
  });

  it("the cause of a failed step does not begin with the name of a tool", () => {
    const tally = chat();
    start(tally);
    run(tally, {
      ...move("a.ts", "b.ts"),
      state: "failed",
      raw: undefined as never,
      output: "File Move couldn't complete. The destination is there already: b.ts",
    });
    expect(close(tally)).toBe(
      "✗ Moving a.ts to b.ts failed · 0.1s · Ctrl+O opens it\n    The destination is there already: b.ts",
    );
  });

  it("no tick while a command that was cut off did not run again", () => {
    const after = (...steps: (Partial<TuiTool> & { name: string })[]): string => {
      const tally = chat();
      start(tally);
      steps.forEach((it, index) => {
        run(tally, it, 2_000);
        if (index > 0) return;
        tally.stopping();
        tally.status({ busy: false, statusLabel: "interrupted" });
        tally.message(row("resume-1"));
        tally.status({ busy: true, statusLabel: "thinking" });
      });
      return close(tally);
    };
    const migrate = cutOff("npm run migrate; sleep 60");
    const part = "\n  What was cut off did not run again. It may have done a part of its work.";
    expect(after(migrate, read("src/mod001.ts"))).toBe(
      `! Cut off npm run migrate; sleep 60, read src/mod001.ts · 4s · Ctrl+O all steps${part}`,
    );
    expect(after(migrate)).toBe(
      `! Cut off npm run migrate; sleep 60 · 2s · Ctrl+O opens it${part}`,
    );
    expect(after(migrate, shell("npm run migrate; sleep 60"))).toBe(
      "✓ Cut off npm run migrate; sleep 60, ran npm run migrate; sleep 60 · 4s · Ctrl+O all steps",
    );
    const reads = ["a.ts", "b.ts", "c.ts"].map(read);
    expect(after(migrate, ...reads, shell("ls"))).toBe(
      "! 5 steps in 10s · read 3 files, ran 1 command, 1 cut off · Ctrl+O all steps\n  Cut off and not run again: npm run migrate; sleep 60",
    );
    expect(after(migrate, ...reads, shell("npm run migrate; sleep 60"))).toBe(
      "✓ 5 steps in 10s · read 3 files, ran 1 command, 1 cut off · Ctrl+O all steps",
    );
    const small = chat({}, 60);
    start(small);
    run(small, migrate);
    expect(close(small).split("\n")[1]).toBe("  What was cut off did not run again.");
    // A change that was cut off is the same; looking again is not.
    const half = { ...edit("a.ts"), state: "failed", output: migrate.output! } as const;
    expect(after(half, ...reads, shell("ls"))).toContain("! 5 steps in 10s");
    expect(
      after({ ...half, ...read("a.ts"), state: "failed", output: migrate.output! }, read("b.ts")),
    ).toBe("✓ Cut off a.ts, read b.ts · 4s · Ctrl+O all steps");
  });

  describe("a run that was stopped, or that failed, says in every width what was done", () => {
    type Step = Partial<TuiTool> & { name: string };
    const ends = {
      stopped: (tally: RunTally): string => {
        tally.message(row("interrupt-1"));
        tally.status({ busy: false, statusLabel: "interrupted" });
        return texts(tally.asked("something else"));
      },
      failed: (tally: RunTally): string => texts(tally.message(row("sys-1")).slice(0, -1)),
    };
    /** The rows that stay after these steps, and after `later` in which nothing was drawn. */
    const at = (
      columns: number,
      how: keyof typeof ends,
      steps: readonly Step[],
      ms = 9_000,
      later = 0,
    ): string => {
      vi.setSystemTime(NOON);
      const tally = chat({}, columns);
      start(tally);
      for (const it of steps) run(tally, it, ms);
      vi.setSystemTime(Date.now() + later);
      const closed = ends[how](tally);
      tally.dispose();
      return closed;
    };
    const few = [
      edit("src/session.ts"),
      remove("src/old.ts"),
      move("src/a.ts", "archive/a.ts"),
      shell("npm test"),
      cutOff("npm run build"),
    ];
    const many = Array.from({ length: 12 }, (_, i) => [
      edit(`src/changed-${i}.ts`),
      remove(`src/deleted-${i}.ts`),
      move(`src/moved-${i}.ts`, `archive/${i}.ts`),
      shell(`echo ${i}`),
    ]).flat();

    it.each(["stopped", "failed"] as const)("%s", (how) => {
      expect(at(130, how, few.slice(0, 4))).toBe(
        "■ Stopped at 12:00 after 36s · 4 steps, changed session.ts, deleted old.ts, moved a.ts to archive/a.ts, ran 1 command",
      );
      expect(at(100, how, few)).toBe(
        [
          "■ Stopped at 12:00 after 45s · 5 steps, ran 1 command",
          "  changed session.ts, deleted old.ts, moved a.ts to archive/a.ts · /diff · Ctrl+O all steps",
          "  Cut off, it may have done a part of its work: npm run build",
        ].join("\n"),
      );
      expect(at(80, how, few)).toBe(
        [
          "■ Stopped at 12:00 after 45s · 5 steps, ran 1 command",
          "  changed session.ts, deleted old.ts, moved a.ts to archive/a.ts · /diff",
          "  Cut off, it may have done a part of its work: npm run build",
        ].join("\n"),
      );
      // The names first give way to numbers.
      expect(at(60, how, few)).toBe(
        [
          "■ Stopped at 12:00 after 45s · 5 steps, ran 1 command",
          "  changed 1 file, deleted 1, moved 1 · /diff",
          "  Cut off: npm run build",
        ].join("\n"),
      );
      expect(at(80, how, many, 1_000)).toBe(
        [
          "■ Stopped at 12:00 after 48s · 48 steps, ran 12 commands",
          "  changed 12 files, deleted 12, moved 12 · /diff · Ctrl+O all steps",
        ].join("\n"),
      );
      expect(at(60, how, many, 1_000, 48_000_000)).toBe(
        [
          "■ Stopped at 01:20 after 13h 20m · 48 steps",
          "  changed 12 files, deleted 12, moved 12, ran 12 commands",
        ].join("\n"),
      );
    });

    it("no width loses a kind of work, and no row is wider than the window", () => {
      for (let columns = 60; columns <= 200; columns += columns < 130 ? 1 : 10)
        for (const steps of [few, many]) {
          const text = at(columns, "failed", steps, 1_000);
          expect(text, `${columns} columns`).toMatch(
            /changed (?:session\.ts|\d+ files?), deleted (?:old\.ts|\d+), moved (?:a\.ts|\d+)/u,
          );
          expect(text, `${columns} columns`).toMatch(/ran \d+ command/u);
          expect(text, `${columns} columns`).toMatch(/\d+ steps/u);
          if (steps === few) expect(text).toMatch(/Cut off[^\n]*: npm run build/u);
          for (const line of text.split("\n")) expect(stringWidth(line)).toBeLessThan(columns);
        }
    }, 30_000);

    it("a stop by Omega itself loses nothing in a narrow window either", () => {
      const tally = chat({}, 60);
      start(tally);
      for (const it of [read("a.ts"), ...many, cutOff("npm run build")]) run(tally, it);
      const why = { ...says("a-final-1", "I look again."), ownStop: "no progress" };
      expect(texts(tally.message(why)).split("\n").slice(0, 5)).toEqual([
        "■ Omega stopped by itself after 50 steps in 5s",
        "  Why: no progress",
        "  read 1 file, ran 12 commands, changed 12 files,",
        "  deleted 12, moved 12, 1 cut off · /diff",
        "  Cut off and not run again: npm run build",
      ]);
    });

    it("one row stays one row when nothing changed, and the commands stay in a narrow window", () => {
      expect(at(60, "stopped", [read("a.ts")])).toBe(
        "■ Stopped at 12:00 after 9s · 1 step, nothing changed",
      );
      expect(at(60, "stopped", [shell("ls")], 1_000, 60_000_000)).toBe(
        "■ Stopped at 04:40 after 16h 40m · 1 step, ran 1 command",
      );
      const long = Array.from({ length: 1_200 }, (_, i) => shell(`job ${i}`));
      expect(at(60, "stopped", long, 10, 72_000_000)).toBe(
        "■ Stopped at 08:00 after 20h 00m · 1,200 steps\n  ran 1,200 commands · Ctrl+O all steps",
      );
    });
  });

  describe("a call is known again by all of it, never by its beginning", () => {
    /** The events of a call as the engine sends them: all of it comes once, when it begins; what follows has 60 characters. */
    const call = (
      tally: RunTally,
      name: string,
      args: Record<string, unknown>,
      whole: string | undefined,
      end: Partial<TuiTool>,
    ): void => {
      const first = whole === undefined ? {} : { whole, call: callWord(name, args) };
      const id = `call-${(ids += 1)}`;
      const detail = salientToolCallDetail(name, args);
      tally.step({ id, name, state: "queued", detail });
      tally.step({ id, name, state: "running", detail, ...first });
      vi.advanceTimersByTime(1_000);
      tally.step({ state: "ok", elapsedMs: 1_000, ...end, id, name, detail });
    };
    const cut = { state: "failed", output: cutOff("x").output! } as const;
    /** Esc in the first call, /continue, then the second one runs to its end. */
    const afterEsc = (first: (tally: RunTally) => void, second: (tally: RunTally) => void) => {
      const tally = chat({}, 110);
      start(tally);
      first(tally);
      tally.stopping();
      tally.status({ busy: false, statusLabel: "interrupted" });
      tally.message(row("resume-1"));
      tally.status({ busy: true, statusLabel: "thinking" });
      second(tally);
      return close(tally);
    };
    const commands = (first: string, second: string): string =>
      afterEsc(
        (tally) => call(tally, "shell", { command: first }, first, cut),
        (tally) => call(tally, "shell", { command: second }, second, shell(second)),
      );
    const line = (length: number, end = ""): string =>
      `${"npm run migrate -- --target staging && echo ".padEnd(length - end.length, "x")}${end}`;

    it.each([59, 60, 61, 91, 2_500])("a command of %i characters", (length) => {
      const same = commands(line(length), line(length));
      expect(same).toMatch(/^✓ /u);
      expect(same).not.toContain("not run again");
      // As long, and only its last character is another one.
      const other = commands(line(length), line(length, "y"));
      expect(other).toMatch(/^! /u);
      expect(other).toContain("not run again");
    });

    it("spaces and line ends belong to a command", () => {
      expect(commands("npm  run a\nnpm run b\n", "npm  run a\nnpm run b\n")).toMatch(/^✓ /u);
      expect(commands("npm run a\nnpm run b", "npm run a npm run b")).toMatch(/^! /u);
    });

    it("the path of a change, and both ends of a move", () => {
      const folder = "packages/shop/src/checkout/payment-methods/";
      const change = (file: string, end: Partial<TuiTool>) => (tally: RunTally) =>
        call(tally, "edit_file", { path: file }, file, end);
      const long = `${folder}invoice-with-a-very-long-name.ts`;
      expect(afterEsc(change(long, cut), change(long, edit(long)))).toMatch(/^✓ /u);
      expect(afterEsc(change(long, cut), change(`${long}x`, edit(`${long}x`)))).toMatch(/^! /u);
      const goes = (to: string, end: Partial<TuiTool>) => (tally: RunTally) =>
        call(tally, "file_move", { from: `${folder}a.ts`, to }, `from=${folder}a.ts to=${to}`, end);
      const [here, there] = [`${folder}old/a.ts`, `${folder}old/b.ts`];
      expect(afterEsc(goes(here, cut), goes(here, move(`${folder}a.ts`, here)))).toMatch(/^✓ /u);
      const other = afterEsc(goes(here, cut), goes(there, move(`${folder}a.ts`, there)));
      expect(other).toMatch(/^! /u);
      expect(other).toContain("not run again");
    });

    it.each([
      [
        "a look at the thing that a cut-off call would have deleted",
        ["linear_delete_issue", { id: "OPS-1" }],
        ["linear_get_issue", { id: "OPS-1" }],
      ],
      [
        "two changes of one thing",
        ["linear_update_issue", { id: "OPS-1", state: "done" }],
        ["linear_update_issue", { id: "OPS-1", assignee: "me" }],
      ],
      [
        "one address, another body",
        ["http_post", { url: "https://api.example.com/orders", body: "one" }],
        ["http_post", { url: "https://api.example.com/orders", body: "two" }],
      ],
      [
        "one command, another folder",
        ["shell", { command: "npm test", cwd: "packages/a" }],
        ["shell", { command: "npm test", cwd: "packages/b" }],
      ],
      [
        "one command, another input",
        ["shell", { command: "psql shop", stdin: "delete from t" }],
        ["shell", { command: "psql shop", stdin: "select 1" }],
      ],
      [
        "one argument with a space, and two",
        ["terminal_exec", { command: "rm", args: ["a b"] }],
        ["terminal_exec", { command: "rm", args: ["a", "b"] }],
      ],
      [
        "another change of the same file",
        ["edit_file", { path: "a.ts", oldString: "1", newString: "2" }],
        ["edit_file", { path: "a.ts", oldString: "3", newString: "4" }],
      ],
    ] as const)("%s is another call", (_what, first, second) => {
      const whole = "the same words on the row";
      const ends = (tool: readonly [string, Record<string, unknown>], end: Partial<TuiTool>) => {
        return (tally: RunTally) => call(tally, tool[0], tool[1], whole, end);
      };
      const text = afterEsc(ends(first, cut), ends(second, { output: "ok" }));
      expect(text).toMatch(/^! /u);
      expect(text).toContain("not run again");
      const again = afterEsc(ends(first, cut), ends(first, { output: "ok" }));
      expect(again).toMatch(/^✓ /u);
      if (first[0] === "edit_file") return; // of a failure another change of the file is the repair
      const tally = chat({}, 160);
      start(tally);
      ends(first, { state: "failed", output: "no", summary: "exit 1" })(tally);
      ends(second, { output: "ok" })(tally);
      expect(close(tally)).toMatch(/^! /u);
    });

    it("a call of which only the beginning is known is never taken for the same", () => {
      const part = (end: Partial<TuiTool>) => (tally: RunTally) =>
        call(tally, "shell", { command: line(91) }, undefined, end);
      expect(afterEsc(part(cut), part({ output: "ok" }))).toMatch(/^! /u);
    });

    it("a command of more than 60 characters is named by what it runs, in the running row and after Esc", () => {
      const long = `${line(80)} --end`;
      const tally = chat({}, 180);
      start(tally);
      tally.step({ id: "long", name: "shell", state: "running", detail: "npm run…", whole: long });
      expect(runs(tally)).toMatch(/^ {2}› Running \S.* · 0s/u);
      expect(screen(tally).join("\n")).not.toContain("--end");
      tally.stopping();
      tally.step({ id: "long", name: "shell", detail: "npm run…", ...cut });
      tally.status({ busy: false, statusLabel: "interrupted" });
      expect(screen(tally).join("\n")).toMatch(/, after \S+\. It may have done a part/u);
      expect(screen(tally).join("\n")).not.toContain("--end");
    });

    it("commands that begin alike do not fail in a row", () => {
      const three = (lines: readonly string[]): string => {
        const tally = chat();
        start(tally);
        for (const it of lines)
          call(tally, "shell", { command: it }, it, fails(it, "expected 200, got 401"));
        return screen(tally).join("\n");
      };
      expect(three([line(91), line(91), line(91)])).toContain("It may be stuck");
      const others = three([line(91, "a"), line(91, "b"), line(91, "c")]);
      expect(others).not.toContain("It may be stuck");
      expect(others).not.toContain("in a row");
    });
  });

  it("says that Omega stopped by itself, why, and what can be done", () => {
    const escalated = {
      id: "e",
      traceId: "t",
      runId: "r",
      timestamp: "2026-12-25T12:00:00.000Z",
      kind: "context.escalated",
      data: {
        reason:
          "Tool 'shell:{}' repeated 4 times; fresh-start cap exhausted (3/3) — escalating to human/parent to avoid infinite loop.",
      },
    } as const;
    const notices = formatContextRecoveryNotices([escalated]).map((text, i) =>
      row(`context-recovery-1-${i}-x`, text),
    );
    const why = "the same step again and again, no progress";
    const next =
      "\n  Write what it should do instead · /checkpoint-fresh goes on from a short summary · /new starts over";
    const stuck = (columns = 120): RunTally => {
      const tally = chat({}, columns);
      start(tally);
      run(tally, read("src/mod000.ts"));
      for (let i = 0; i < 16; i += 1) run(tally, shell("test -f ready.txt"), 300);
      return tally;
    };
    const said = `■ Omega stopped by itself after 17 steps in 4s: ${why}\n  read 1 file, ran 16 commands · Ctrl+O all steps${next}`;
    const answer = says("a-final-1", "The build is not there yet, I look again (16).");
    // As the engine sends them: the last text, which knows of the stop, and then its own rows.
    const real = stuck();
    const ownStop = ownStopWords([escalated], "t")!;
    expect(real.message({ ...answer, ownStop }).map((it) => it.text)).toEqual([said, answer.text]);
    expect(notices.flatMap((it) => real.message(it))).toEqual([]);
    expect(real.steps.page(0, 99, false).filter((it) => it.word === "note")).toHaveLength(2);
    // The rows first, or a last text that does not know it: the chat says it all the same.
    const before = stuck();
    expect(notices.flatMap((it) => before.message(it))).toEqual([]);
    expect(texts(before.message(answer))).toBe(`${said}\n${answer.text}`);
    const late = stuck();
    expect(texts(late.message(answer))).toMatch(/^✓ 17 steps/u);
    expect(texts(notices.flatMap((it) => late.message(it)))).toBe(
      `■ Omega stopped by itself: ${why}${next}`,
    );
    // It goes on: then it did not stop.
    const goesOn = stuck();
    notices.forEach((it) => goesOn.message(it));
    run(goesOn, shell("npm test"));
    expect(texts(goesOn.message(answer))).toMatch(/^✓ 18 steps/u);
    expect(
      texts(stuck(60).message({ ...answer, ownStop }))
        .split("\n")
        .slice(0, 4),
    ).toEqual([
      "■ Omega stopped by itself after 17 steps in 4s",
      `  Why: ${why}`,
      "  read 1 file, ran 16 commands · Ctrl+O all steps",
      "  Write what to do instead · /checkpoint-fresh · /new",
    ]);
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
    // A write that would have deleted most of the file.
    const most =
      "Not written: src/mod003.ts has 6690 bytes and this content has 24, so writing it would delete most of the file";
    expect(
      after({ ...bare(`${most}. file_write replaces`), output: "refused, nothing written" }),
    ).toContain(`\n    ${most.slice(0, 80)}`);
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

  it("a file outside the open folder keeps its whole path, and /diff is not offered for it", () => {
    const outside = (file: string): Partial<TuiTool> & { name: string } => ({
      name: "edit_file",
      detail: file,
      output: "done",
      summary: "changed outside the open folder · +2 −1",
    });
    const after = (...steps: (Partial<TuiTool> & { name: string })[]): string => {
      const tally = chat();
      start(tally);
      for (const it of steps) run(tally, it);
      return close(tally);
    };
    expect(after(outside("~/notes/todo.txt"))).toBe(
      "✓ Changed ~/notes/todo.txt · +2 −1 · 0.1s · Ctrl+O opens it",
    );
    expect(after(outside("~/notes/todo.txt"), edit("src/a.ts"))).toBe(
      "✓ Changed ~/notes/todo.txt, a.ts · 0s · /diff · Ctrl+O all steps",
    );
    const looks = [read("a.ts"), read("b.ts"), read("c.ts")];
    const long = after(...looks, outside("~/notes/todo.txt"));
    expect(long).toContain("~/notes/todo.txt");
    expect(long).not.toContain("/diff");
    expect(after(...looks, outside("~/notes/todo.txt"), edit("src/a.ts"))).toContain("/diff");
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

  it("what helps after a refusal stays whole, also when Omega then stops by itself", () => {
    const sentence =
      "Omega did not run it: this git command needs a program of your own. You can type it in a terminal of your own.";
    const refused = {
      name: "shell",
      state: "failed",
      detail: "git push",
      output: `Tool shell was not run.\n${sentence}`,
    } as const;
    const tally = chat({}, 60);
    start(tally);
    for (let i = 0; i < 4; i += 1) run(tally, refused);
    const rows = texts(
      tally.message({ ...says("a-final-1", "Once more."), ownStop: "no progress" }),
    );
    expect(rows).toMatch(/^■ Omega stopped by itself /u);
    expect(rows.replace(/\n {2}/gu, " ")).toContain(sentence);
    for (const line of rows.split("\n")) expect(stringWidth(line)).toBeLessThan(60);
  });

  it("several deletes and moves that were not run are changes", () => {
    const tally = chat();
    start(tally);
    const refusal = {
      state: "failed",
      output: "Tool x was declined — you chose deny.",
      raw: "",
    } as const;
    for (const it of [remove("a.ts"), move("b.ts", "c.ts")]) run(tally, { ...it, ...refusal });
    expect(close(tally)).toBe("– Not run: 2 changes (you said no)");
  });

  it("a call that never began because the connection dropped is not run either", () => {
    const tally = chat();
    start(tally);
    tally.message(says("a-seg-1", "I read the note."));
    tally.step({ id: "x", name: "file_read", state: "queued", detail: "note.txt" });
    expect(doing(tally)).toMatch(/^● Reading the note · 0s/u);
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
    const lines = (count: number): string =>
      Array.from({ length: count }, (_, i) => `+line ${i}`).join("\n");
    const diff = (count: number): string =>
      `--- /dev/null\n+++ b/long.txt\n@@ -0,0 +1,${count} @@\n${lines(count)}`;
    const tally = chat({ readOutput: () => diff(3_000) });
    start(tally);
    run(tally, {
      name: "file_write",
      state: "ok",
      detail: "long.txt",
      output: `${diff(970)}\n…(truncated)`,
      outputPath: "/saved/output.txt",
    });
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

  it("a fourth long text in front of a long answer is counted as well", () => {
    const tally = chat();
    start(tally);
    for (let i = 0; i < 4; i += 1) {
      tally.message(says(`a-seg-${i}`, long(i)));
      run(tally, read("a.ts"));
    }
    expect(tally.message(says("a-final-1", long(9))).map((it) => it.text)).toEqual([
      "✓ 4 steps in 0s · read 1 file · and 1 note · Ctrl+O all steps",
      long(9),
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
    expect(runs(tally)).toBe("  › Writing");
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

  it("a row with the time does not quote what was said long before", () => {
    const printed: string[] = [];
    const tally = chat({ print: (rows) => printed.push(...rows.map((it) => it.text)) });
    start(tally);
    tally.message(says("a-seg-1", "I look at the first page."));
    for (let i = 0; i < 40; i += 1) run(tally, read(`${i}.md`));
    vi.setSystemTime(NOON + 10 * 60_000);
    vi.advanceTimersByTime(1_000);
    expect(printed).toEqual(["12:10  40 steps, nothing changed yet."]);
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
      "git-left-alone-",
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
      "autocompact-forecast-",
      "autocompact-plan-",
      "autocompact-receipt-",
      "autocompact-start-",
      "completion-file-check-",
      "evidence-",
      "goal-iter-",
      "progress-label-",
      "provider-recovery-",
      "soc-plan-start-",
    ],
    secret: ["tool-secret-"],
    block: [
      "context-recovery-",
      "interrupt-",
      "no-progress-",
      "resume-",
      "tool-call-cap-",
      "worked-",
    ],
    checked: ["verify-caveat-"],
    after: ["normal-turn-goal-open-"],
    replaced: ["replaced-change-"],
  };
  const other = new Set(
    `told- refused-answer- refused-answer-why- interrupt-left- sys-starts-on- start-safety- undo- redo- auto-model- auto-model-feedback- auto-model-toggle- autocompact-ask- autocompact-failed- autocompact-hold-
    autocompact-released- autocompact-stopped- bg-follow- bg-runtime-
    browser-grounding-unresolved- browser-profile- cancel-task- candidate-resolution-audit-receipt- candidate-resolution-gate-
    candidate-resolution-presentation-mismatch- candidate-resolution-unresolved- candidate-verify-resolved- cmd- cmd-empty-turn-
    cmd-err- cmd-late- cmd-progress- cmd-stop- completion-red-green- computed-result-fidelity-unresolved- connect- connect-busy-
    ctx-warn- default-model- deprecated- deterministic-execution-evidence-unresolved- dream-ready- edited- edits-end- effort-route- elicit-
    evidence-finalization-deadline- evidence-finalization-unresolved- execution-result-reconciliation-unresolved- external-
    fanout- free-search- forge- forge-not-attached- forge-receipt- forge-refused- forget- forget-failed- forget-named-users- forget-undo- goal-busy- goal-done-
    goal-err- goal-esc- goal-start- goal-status- goal-stop- goal-turn- handoff- hooks-config- img- key-home- lane-settled- local-memory-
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
    // The last text of a turn knows whether Omega ended the work by itself.
    expect(engine).toMatch(/id: `a-final-\$\{turn\}[^\n]*\{ ownStop \}/u);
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
    if (id === "payer-") expect(doing(tally)).toMatch(/^● payer- number 499 · \ds · Esc stops$/u);
    expect(tally.steps.page(0, 9_999, false).filter((it) => it.word === "note")).toHaveLength(
      500 - count,
    );
    const last = closing(tally);
    if (words === "") expect(last).not.toContain("note");
    else expect(last).toContain(words);
  });

  it("a question of the engine and a refusal are printed, also after the answer", () => {
    const ask = formatAutoCompactConsentPrompt(91);
    const refusal = "Your message was not kept: the queue is full.";
    for (const done of [false, true]) {
      const tally = chat();
      start(tally);
      run(tally, read("a.ts"));
      if (done) {
        tally.message(says("a-final-1", "Done."));
        tally.status({ busy: false, statusLabel: "ready" });
      }
      expect(texts(tally.message(row("autocompact-ask-x", ask)))).toBe(ask);
      expect(texts(tally.message(row("autocompact-hold-x", refusal)))).toBe(refusal);
    }
  });

  it("an answer that names open steps has a row below it that says how to go on", () => {
    const words =
      "The answer names steps that are still open. Write continue, and Omega goes on with them.";
    const hint = row("normal-turn-goal-open-1-x", formatNormalTurnContinuationHint());
    const tally = chat();
    start(tally);
    run(tally, read("a.ts"));
    expect(tally.message(hint)).toEqual([]);
    expect(tally.message(says("a-final-1", "Two of five are done.")).map((it) => it.text)).toEqual([
      expect.stringMatching(/^✓ Read a\.ts/u),
      "Two of five are done.",
      words,
    ]);
    expect(texts(tally.message(hint))).toBe(words); // the answer is there already
  });

  it("says when Omega wrote over a version it had not read: the first files by name, all of them counted", () => {
    let n = 0;
    const notice = (file: string): TuiMessage =>
      row(
        `replaced-change-${(n += 1)}`,
        replacedChangeNotice({
          path: file,
          changedSinceRead: true,
          replacedDiff: `--- a/${file}\n+++ b/${file}\n@@ -1,2 +1 @@\n-by hand\n+x`,
        })!,
      );
    const write = (tally: RunTally, file: string): readonly TuiMessage[] => {
      run(tally, { ...edit(file), name: "file_write" });
      return tally.message(notice(file));
    };
    const tally = chat();
    start(tally);
    expect(texts(write(tally, "src/mod003.ts"))).toBe(
      "⚠ src/mod003.ts had changed since this chat last read it, for example by you or in another chat. This write replaced that version. Ctrl+O shows the lines it removed, in the step that wrote the file.",
    );
    expect(write(tally, "src/mod003.ts")).toEqual([]); // once for each file
    expect(close(tally)).not.toContain("meanwhile"); // it stands above by name

    const many = chat();
    start(many);
    const printed = Array.from({ length: 500 }, (_, i) => write(many, `src/${i}.ts`)).flat();
    expect(printed).toHaveLength(3);
    expect(close(many).split("\n").at(-1)).toBe(
      "  500 files had changed meanwhile and were written over · Ctrl+O names them",
    );
    const small = chat({}, 60);
    start(small);
    for (let i = 0; i < 500; i += 1) write(small, `src/${i}.ts`);
    expect(close(small).split("\n").at(-1)).toBe(
      "  500 files had changed meanwhile and were written over",
    );
  });
  const close = (tally: RunTally): string => closing(tally);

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

  it("a very small window gets two rows at most, and no row speaks of a key but Esc", () => {
    const tally = chat({}, 59);
    start(tally);
    run(tally, read("a.ts"));
    expect(screen(tally)).toHaveLength(2);
    tally.fitTo({ columns: 100, rows: 15, calm: false, key: true });
    expect(screen(tally)).toHaveLength(2);
    tally.fitTo({ columns: 100, rows: 40, calm: false, key: true });
    expect(screen(tally).join("\n")).not.toMatch(/Ctrl|\/steps|\/team|↑|↓/u);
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
