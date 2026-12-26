import stringWidth from "string-width";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { createStepMemory, type StepMemory } from "../step-source.js";
import { defaultTuiTheme } from "../theme.js";
import { StepsView, stepsRequest, type StepsRequest } from "./StepsView.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const pause = (ms = 30): Promise<void> => new Promise((done) => setTimeout(done, ms));
const UP = "\u001b[A";
const DOWN = "\u001b[B";
const ENTER = "\r";
const ESC = "\u001b";
const CTRL_O = "\u000f";

function fill(memory: StepMemory, from: number, to: number): void {
  for (let i = from; i <= to; i += 1) {
    const failed = i % 50 === 0;
    memory.put({
      seq: memory.nextSeq(),
      n: memory.nextNumber(),
      run: 1,
      at: new Date(2026, 11, 25, 1, 34, i % 60).getTime(),
      word: i % 3 === 0 ? "read" : "ran",
      what: i % 3 === 0 ? `src/file${i}.ts` : `npm test -- part${i}`,
      state: failed ? "failed" : "ok",
      right: failed
        ? ["failed · 20 lines · 6.1s", "failed · 20 lines", "failed"]
        : ["20 lines · 6.1s", "20 lines"],
      tail: [],
      output: Array.from({ length: 20 }, (_, line) => `step ${i} line ${line + 1}`).join("\n"),
    });
  }
}

function show(
  memory: StepMemory,
  options: {
    readonly request?: StepsRequest;
    readonly columns?: number;
    readonly rows?: number;
    readonly working?: boolean;
  } = {},
) {
  let version = 0;
  const listeners = new Set<() => void>();
  const onClose = vi.fn();
  const onCopy = vi.fn(() => "Copied.");
  const onTeam = vi.fn();
  const view = render(
    <StepsView
      theme={defaultTuiTheme}
      source={memory}
      subscribe={(listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      }}
      version={() => version}
      request={options.request ?? { kind: "all" }}
      working={options.working ?? false}
      allOpen={false}
      columns={options.columns ?? 100}
      rows={options.rows ?? 30}
      onClose={onClose}
      onCopy={onCopy}
      onTeam={onTeam}
    />,
  );
  const changed = (): void => {
    version += 1;
    for (const listener of listeners) listener();
  };
  const lines = (): string[] => (view.lastFrame() ?? "").split("\n");
  const press = async (...keys: readonly string[]): Promise<void> => {
    for (const key of keys) {
      view.stdin.write(key);
      await pause(key === ESC ? 60 : 15);
    }
  };
  return { lines, press, changed, onClose, onCopy, onTeam, frame: () => view.lastFrame() ?? "" };
}

const chosen = (lines: readonly string[]): string =>
  lines.find((line) => line.startsWith("›")) ?? "";

describe("a piece of work with one step", () => {
  const work = (memory: StepMemory, run: number, ...commands: string[]): void => {
    for (const what of commands) {
      memory.put({
        seq: memory.nextSeq(),
        n: memory.nextNumber(),
        run,
        at: Date.now(),
        word: "ran",
        what,
        state: "ok",
        right: ["2 lines · 0.1s"],
        tail: [],
        output: `${what} says one\n${what} says two`,
      });
    }
    memory.put({
      seq: memory.nextSeq(),
      run,
      at: Date.now(),
      word: "said",
      what: "Done.",
      state: "text",
      right: [],
      tail: [],
    });
  };

  it("opens at once, and Ctrl+O or Enter leads back to the chat", async () => {
    const memory = createStepMemory();
    work(memory, 1, "git status", "npm test");
    work(memory, 2, "ls src");
    for (const key of [CTRL_O, ENTER]) {
      const { press, frame, onClose } = show(memory);
      expect(frame()).toContain("ls src says two");
      expect(frame()).toContain("Esc all steps");
      await press(key);
      expect(onClose).toHaveBeenCalledOnce();
    }
    const { press, frame, onClose } = show(memory);
    await press(ESC);
    expect(frame()).toContain("npm test");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("more steps, or one that still runs, open as the list", () => {
    const memory = createStepMemory();
    work(memory, 1, "ls src");
    expect(show(memory, { working: true }).frame()).toContain("All steps");
    work(memory, 2, "git status", "npm test");
    expect(show(memory).frame()).toContain("All steps");
  });
});

describe("an opened step", () => {
  const running = (memory: StepMemory) => {
    const row = {
      seq: memory.nextSeq(),
      n: memory.nextNumber(),
      run: 1,
      at: Date.now(),
      word: "running",
      what: "npm test",
      state: "running",
      right: [],
      tail: [],
    } as const;
    memory.put(row);
    return row;
  };
  const printed = (from: number, to: number): string[] =>
    Array.from({ length: to - from + 1 }, (_, n) => `test ${from + n} passed`);

  it("shows what a running command prints as it comes, and all of it when it has ended", async () => {
    const memory = createStepMemory();
    const row = running(memory);
    const { press, frame, changed } = show(memory, { working: true, rows: 20 });
    expect(frame()).toContain("It runs now.");
    memory.printing(row, printed(1, 20));
    changed();
    await pause();
    expect(frame()).toContain("test 20 passed");
    await press(ENTER);
    expect(frame()).toContain("test 20 passed");
    expect(frame()).not.toContain("test 2 passed");
    memory.printing(row, printed(2, 21));
    changed();
    await pause();
    expect(frame()).toContain("test 21 passed");
    // Who goes up reads on where he is.
    await press("g");
    expect(frame()).toContain("npm test");
    memory.printing(row, printed(3, 22));
    changed();
    await pause();
    expect(frame()).not.toContain("test 22 passed");
    await press("G");
    const output = printed(1, 300).join("\n");
    memory.put({ ...row, word: "ran", state: "ok", right: ["300 lines"], output });
    changed();
    await pause();
    expect(frame()).toContain("test 300 passed");
    expect(frame()).toContain("of 302");
    expect(memory.live(row)).toEqual([]);
  });

  it("is searched with /, and n goes on", async () => {
    const memory = createStepMemory();
    memory.put({ ...running(memory), state: "ok", output: printed(1, 300).join("\n") });
    const { press, frame, onClose } = show(memory);
    await press("/", "t 29", ENTER);
    expect(frame()).toContain("test 29 passed");
    expect(frame()).not.toContain("test 28 passed");
    expect(frame()).toContain("Row 31 · n finds the next one");
    await press("n");
    expect(frame()).toContain("Row 292 ·");
    expect(frame()).toContain("test 290 passed");
    await press("/", "nowhere", ENTER);
    expect(frame()).toContain('"nowhere" is not in it.');
    expect(onClose).not.toHaveBeenCalled();
  });

  it("a number that is no step is looked for in the outputs", async () => {
    const memory = createStepMemory();
    memory.put({ ...running(memory), state: "ok", output: printed(1, 300).join("\n") });
    const { press, frame } = show(memory, { working: true });
    await press("/", "150", ENTER);
    await pause();
    expect(frame()).toContain('"150": 1 found');
    await press("/", "1", ENTER);
    expect(frame()).not.toContain("found");
  });

  it("is the person's own command when that came last", async () => {
    const memory = createStepMemory();
    memory.put({ ...running(memory), state: "ok", output: "of Omega" });
    const typed = {
      seq: memory.nextSeq(),
      run: 1,
      at: Date.now(),
      word: "you",
      right: [],
      tail: [],
    };
    memory.put({
      ...typed,
      what: "! seq 1 300",
      state: "text",
      output: printed(1, 300).join("\n"),
    });
    const { frame, press } = show(memory);
    expect(frame()).toContain("! seq 1 300");
    expect(frame()).toContain("test 1 passed");
    await press("G");
    expect(frame()).toContain("test 300 passed");
  });

  it("that was found by words opens where they stand", async () => {
    const memory = createStepMemory();
    const row = { ...running(memory), state: "ok" as const };
    memory.put({ ...row, output: printed(1, 300).join("\n") });
    const { press, frame } = show(memory, { request: { kind: "words", words: "test 150 " } });
    await pause();
    await press(ENTER);
    expect(frame()).toContain("test 150 passed");
    expect(frame()).not.toContain("test 1 passed");
  });
});

describe("the list of steps", () => {
  it("promises only the lines that are there when others were left out because they look alike", async () => {
    const memory = createStepMemory();
    fill(memory, 1, 1);
    const kept = Array.from({ length: 27 }, (_, line) => `line ${line + 1}`);
    kept.splice(5, 0, "… 374 lines that look alike are left out");
    const [row] = memory.page(0, 1, false);
    memory.put({ ...row!, right: ["401 lines · 6.1s"], output: kept.join("\n") });
    const { press, frame } = show(memory);
    await press(ESC);
    expect(frame()).toContain("Enter opens 27 of 401 lines");
    expect(frame()).not.toContain("all 401");
    await press(ENTER);
    expect(frame()).toContain("… 374 lines that look alike are left out");
  });

  it("opens on the newest step with the end of its output, and Enter opens all of it", async () => {
    const memory = createStepMemory();
    fill(memory, 1, 200);
    const { lines, press, frame } = show(memory, { working: true });
    expect(lines()[1]).toMatch(/^▌ All steps {3}200, still working +Esc back$/u);
    expect(chosen(lines())).toMatch(
      /^› +200 {2}01:34:20 {2}ran +npm test -- part200 +failed · 20 lines · 6\.1s$/u,
    );
    expect(frame()).toContain("step 200 line 20");
    expect(frame()).not.toContain("step 200 line 3\n");
    expect(frame()).toContain("Enter opens all 20 lines");
    await press(ENTER);
    expect(frame()).toContain("Step 200 · ran · failed · 20 lines · 6.1s");
    expect(frame()).toContain("npm test -- part200");
    expect(frame()).toContain("step 200 line 1\n");
    await press(ENTER);
    expect(frame()).toContain("All steps");
  });

  it("stands still while somebody reads further up, and says how many steps came", async () => {
    const memory = createStepMemory();
    fill(memory, 1, 100);
    const { lines, press, changed, frame } = show(memory, { working: true });
    await press(UP, UP, UP);
    const before = lines().slice(4, 20);
    expect(chosen(before)).toContain("part97");
    fill(memory, 101, 107);
    changed();
    await pause();
    expect(lines().slice(4, 20)).toEqual(before);
    expect(frame()).toContain("7 new steps below, G");
    await press("G");
    expect(chosen(lines())).toContain("part107");
    fill(memory, 108, 108);
    changed();
    await pause();
    expect(chosen(lines())).toMatch(/108/u);
  });

  it("f shows only failed steps, / searches rows and outputs, a number goes to that step", async () => {
    const memory = createStepMemory();
    fill(memory, 1, 200);
    const { lines, press, frame } = show(memory);
    await press("f");
    expect(lines().filter((line) => /npm test|src\/file/u.test(line))).toHaveLength(4);
    expect(frame()).toContain("4 failed · f shows all again");
    await press("f", "/", ..."step 57 line 9", ENTER);
    await pause();
    expect(frame()).toContain('"step 57 line 9": 1 found · Esc ends the search');
    expect(chosen(lines())).toContain("src/file57.ts");
    await press(ESC);
    expect(chosen(lines())).toContain("src/file57.ts");
    expect(lines().filter((line) => /npm test|src\/file/u.test(line)).length).toBeGreaterThan(5);
    await press("/", ..."42", ENTER);
    expect(chosen(lines())).toMatch(/^› +42 /u);
    await press("/", ..."999", ENTER);
    expect(frame()).toContain("There is no step 999 yet.");
  });

  it("says which steps are counted and no longer kept", async () => {
    const memory = createStepMemory();
    fill(memory, 1, 10_000);
    const { lines, press, frame } = show(memory);
    expect(memory.size(false)).toBe(2_000 + 160);
    expect(frame()).toContain(
      "Steps 1 to 8,000 are counted, not kept. Omega keeps the newest 2,000 and 500 that failed.",
    );
    const quick = async (...keys: string[]): Promise<number> => {
      const at = performance.now();
      for (const key of keys) {
        const before = frame();
        await press(key);
        for (let i = 0; i < 200 && frame() === before; i += 1) await pause(1);
      }
      return performance.now() - at;
    };
    expect(await quick("g")).toBeLessThan(200);
    expect(chosen(lines())).toContain("50 ");
    expect(await quick("G")).toBeLessThan(200);
    expect(await quick("f")).toBeLessThan(200);
    await press("f", "/", ..."7,999", ENTER);
    expect(frame()).toContain("Step 7,999 is counted, not kept.");
  }, 30_000);

  it("closes on Ctrl+O, q and Esc, copies the whole output, and Tab goes to the team board", async () => {
    for (const key of [CTRL_O, "q", ESC]) {
      const memory = createStepMemory();
      fill(memory, 1, 3);
      const { press, onClose } = show(memory);
      await press(key);
      expect(onClose).toHaveBeenCalledTimes(1);
      cleanup();
    }
    const memory = createStepMemory();
    fill(memory, 1, 3);
    const { press, onCopy, onTeam, frame } = show(memory);
    expect(frame()).toContain("Tab team");
    await press("c");
    expect(onCopy).toHaveBeenCalledWith(memory.output(memory.page(2, 1, false)[0]!));
    expect(frame()).toContain("Copied.");
    await press("\t");
    expect(onTeam).toHaveBeenCalledTimes(1);
  });

  it("a click opens the step it hits, a second click closes it, the wheel scrolls", async () => {
    const memory = createStepMemory();
    fill(memory, 1, 100);
    const { lines, press, frame } = show(memory);
    const at = lines().findIndex((line) => line.includes("part95"));
    const height = lines().length;
    // The terminal answers the question for the cursor: right below the drawn rows.
    const click = async (index: number): Promise<void> =>
      press(`\u001b[<0;10;${index + 1}M`, `\u001b[${height + 1};1R`);
    await click(at);
    expect(frame()).toContain("Step 95 · ran");
    await click(5);
    expect(frame()).toContain("All steps");
    await press("\u001b[<64;10;10M", "\u001b[<64;10;10M");
    expect(chosen(lines())).toContain("89");
  });

  it("an empty list, a chat of one remark, a dropped output have words", async () => {
    const empty = show(createStepMemory());
    expect(empty.frame()).toContain("No step yet.");
    await empty.press(ENTER, DOWN, "g", "f");
    expect(empty.frame()).toContain("No step failed.");
    cleanup();
    const small = createStepMemory(() => undefined, {
      steps: 2_000,
      failed: 500,
      outputChars: 300,
    });
    fill(small, 1, 5);
    const view = show(small);
    await view.press("g");
    expect(view.frame()).toContain("The output of this step is no longer kept.");
  });

  it.each([60, 80, 100, 200])("no row is wider than %d columns", async (columns) => {
    const memory = createStepMemory();
    for (const what of ["移动退款页面 ".repeat(30), "npm test 🎉 ".repeat(30), "x".repeat(500)]) {
      memory.put({
        seq: memory.nextSeq(),
        n: memory.nextNumber(),
        run: 1,
        at: 0,
        word: "ran",
        what,
        state: "ok",
        right: ["212 lines · 6.1s", "212 lines"],
        tail: [],
        output: what,
      });
    }
    const { lines, press } = show(memory, { columns });
    for (const line of lines()) expect(stringWidth(line), line).toBeLessThanOrEqual(columns);
    await press(ENTER);
    for (const line of lines()) expect(stringWidth(line), line).toBeLessThanOrEqual(columns);
  });
});

it("reads what /steps asks for", () => {
  expect(stepsRequest("")).toEqual({ kind: "all" });
  expect(stepsRequest("failed")).toEqual({ kind: "failed" });
  expect(stepsRequest("84,208")).toEqual({ kind: "step", n: 84_208 });
  expect(stepsRequest("npm test")).toEqual({ kind: "words", words: "npm test" });
});
