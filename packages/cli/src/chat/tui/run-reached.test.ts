import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { doingWords, resultWords, sortSentences } from "./run-reached.js";
import { createRunTally, type RunTally } from "./run-status.js";
import type { TuiTool } from "./types.js";

const open: RunTally[] = [];
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const tally of open.splice(0)) tally.dispose();
  vi.useRealTimers();
});

function chat(columns = 100, rows = 40): RunTally {
  const tally = createRunTally();
  open.push(tally);
  tally.fitTo({ columns, rows, calm: false, key: true });
  tally.asked("sigend in");
  tally.status({ busy: true, statusLabel: "thinking" });
  return tally;
}
let ids = 0;
function run(tally: RunTally, tool: Partial<TuiTool> & { name: string }, ms = 6_000): void {
  const id = `call-${(ids += 1)}`;
  tally.step({ id, name: tool.name, state: "running", detail: tool.detail ?? "" });
  vi.advanceTimersByTime(ms);
  tally.step({ state: "ok", elapsedMs: ms, ...tool, id });
}
const read = (file: string) => ({
  name: "file_read",
  detail: file,
  output: "a",
  summary: "1 line",
});
const edit = (file: string) => ({
  name: "edit_file",
  detail: file,
  output: `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,1 +1,1 @@\n-a\n+b`,
  summary: "done",
});
const shell = (command: string, output = "ok") => ({
  name: "shell",
  detail: command,
  output,
  summary: `exit 0 · ${output}`,
});
const fails = (command: string, output: string) =>
  ({ ...shell(command, output), state: "failed", summary: `exit 1 · ${output}` }) as const;
let texts = 0;
const says = (tally: RunTally, text: string): void =>
  void tally.message({ id: `a-seg-${(texts += 1)}`, role: "assistant", text });
function screen(tally: RunTally): string[] {
  vi.advanceTimersByTime(6_000);
  return tally.getSnapshot().rows.map((it) => `${it.mark} ${it.text}`.trim());
}
/** Without the times, and without the row of what runs now. */
const above = (tally: RunTally): string[] =>
  screen(tally)
    .slice(0, -1)
    .map((it) => it.replace(/ · (?:\d+m )?\d+s · Esc stops$/u, ""));

describe("what was reached", () => {
  it("what it is doing, the cause it found, what it changed, and what runs", () => {
    const tally = chat();
    run(tally, read("src/login.ts"));
    says(tally, "I found the cause: the session cookie was set twice. I'll fix login.ts now.");
    run(tally, edit("src/login.ts"));
    run(tally, edit("src/session.ts"));
    tally.step({ id: "t", name: "shell", state: "running", detail: "npm test" });
    vi.advanceTimersByTime(6_000);
    expect(screen(tally)).toEqual([
      expect.stringMatching(/^● Checking the changes · \d+s · Esc stops$/u),
      "✓ Found the cause: the session cookie was set twice",
      "✓ Changed login.ts and session.ts",
      "› Running npm test · 12s",
    ]);
  });

  it("what it found stands there behind a step that ended well; what it says it did does not", () => {
    const tally = chat();
    says(tally, "I found the cause: the clock is behind.");
    expect(screen(tally).join()).not.toContain("✓");
    run(tally, fails("make", "no rule"));
    says(tally, "I found the cause: the clock is behind.");
    expect(screen(tally).join()).not.toContain("✓");
    run(tally, read("clock.ts"));
    says(tally, "I fixed the login. I changed login.ts and removed the old check. All tests pass.");
    expect(above(tally).slice(1)).toEqual(["✓ Read clock.ts"]);
    says(tally, "I found the cause: the clock is behind.");
    expect(above(tally).slice(1)).toEqual([
      "✓ Read clock.ts",
      "✓ Found the cause: the clock is behind",
    ]);
  });

  const after = (...steps: (Partial<TuiTool> & { name: string })[]): string => {
    const tally = chat();
    for (const step of steps) run(tally, step);
    return above(tally).slice(1).join(" | ");
  };
  it("the tests are a result only when they said that some ran, and nothing hides how they ended", () => {
    expect(after(edit("a.ts"), shell("npm test", "12 passed"))).toBe(
      "✓ Changed a.ts | ✓ The tests passed",
    );
    expect(after(edit("a.ts"), shell("npm test -- login", "2 passed"))).toBe(
      "✓ Changed a.ts | ✓ Some of the tests passed",
    );
    expect(after(edit("a.ts"), fails("npm test", "2 failed, 10 passed"))).toBe(
      "✓ Changed a.ts | ✗ The tests failed: 2 failed, 10 passed",
    );
    for (const none of [
      shell("npm test | tail -3", "12 passed"),
      shell("npm test || true", "12 passed"),
      shell("npm test", "no tests found"),
      shell("npm test", "0 passed"),
      // The script behind it ends without an error all the same.
      shell("npm test", "Tests  2 failed | 10 passed (12)"),
      shell("npm test", "# pass 10\n# fail 2"),
      shell("npm test", ""),
      shell("npm run build", "done"),
      fails("npm test", 'Missing script: "test"'),
      fails("pytest", "pytest: command not found"),
      fails("npm test", "Error: no test specified"),
    ])
      expect(after(edit("a.ts"), none), `${none.detail} ${none.output}`).toBe("✓ Changed a.ts");
  });

  it("tests that failed are good again only by the same command", () => {
    const failed = fails("npm test", "2 failed, 40 passed");
    const still = "✗ The tests failed: 2 failed, 40 passed";
    // The other one may be about one file, or about another folder.
    for (const other of [
      shell("npx vitest run a.test.ts", "3 passed"),
      shell("cd other && npm test", "7 passed"),
      shell("pnpm test", "7 passed"),
    ]) {
      expect(after(failed, other)).toBe(`${still} | ✓ Some of the tests passed`);
      expect(after(failed, other, shell("npm test", "42 passed"))).toBe("✓ The tests passed");
    }
    const part = fails("npm test -- a", "1 failed");
    expect(after(edit("a.ts"), part, shell("npm test -- a", "1 passed"))).toBe(
      "✓ Changed a.ts | ✓ Some of the tests passed",
    );
    // Tests that passed say nothing about a later change, and the row says so.
    expect(after(shell("npm test", "12 passed"), edit("a.ts"))).toBe(
      "✓ The tests passed before the last change | ✓ Changed a.ts",
    );
    expect(after(failed, edit("a.ts"))).toBe(
      "✗ The tests failed: 2 failed, 40 passed | ✓ Changed a.ts",
    );
  });

  it("two results at most, the newest last, and a narrow or low window has none", () => {
    const tally = chat();
    run(tally, read("a.ts"));
    for (const one of ["first", "second", "third"]) {
      says(tally, `I found the ${one} fault.`);
      run(tally, read(`${one}.ts`));
    }
    expect(above(tally).slice(1)).toEqual(["✓ Found the second fault", "✓ Found the third fault"]);
    tally.fitTo({ columns: 59, rows: 40, calm: false, key: true });
    expect(screen(tally)).toHaveLength(2);
    tally.fitTo({ columns: 100, rows: 15, calm: false, key: true });
    expect(screen(tally)).toHaveLength(2);
  });

  it("the number of rows never falls while it works", () => {
    const tally = chat();
    let most = 0;
    for (let i = 0; i < 60; i += 1) {
      if (i % 9 === 4) says(tally, `I found the fault on page ${i}. Now I check the next one.`);
      const steps = [
        read(`${i}.ts`),
        edit(`${i}.ts`),
        shell("npm test", "1 passed"),
        fails("npm test", "1 failed"),
      ];
      run(tally, steps[(i * 7) % 4]!);
      const now = screen(tally).length;
      expect(now).toBeGreaterThanOrEqual(most);
      expect(now).toBeLessThanOrEqual(4);
      most = now;
    }
  });

  it("with a plan its parts stand there in their own words", () => {
    const tally = chat();
    run(tally, edit("a.ts"));
    tally.facts({
      plan: {
        done: 3,
        total: 5,
        now: "check the sign-in page",
        finished: ["Read the code", "Find the cause", "Set the cookie once"],
      },
    });
    expect(above(tally)).toEqual([
      "● Check the sign-in page",
      "✓ Find the cause",
      "✓ Set the cookie once",
    ]);
  });

  it("what the helpers reached stands there once Omega works alone again", () => {
    const tally = chat();
    run(tally, read("a.ts"));
    const team = {
      words: () => ["team", "2 done"] as const,
      atWork: false,
      needYou: 0,
      asksFirst: false,
    };
    tally.facts({ team: { ...team, ended: "3 helpers done" } });
    expect(above(tally)).toContain("✓ 3 helpers done");
    tally.facts({ team: { ...team, ended: "2 helpers done, 1 failed" } });
    expect(above(tally)).toContain("✗ 2 helpers done, 1 failed");
  });
});

describe("what it is at", () => {
  it("is the sentence in front of the tests, but not one that is older than another step", () => {
    const tally = chat();
    run(tally, read("a.ts"));
    says(tally, "I'll change a.ts now.");
    run(tally, edit("a.ts"));
    expect(above(tally)[0]).toBe("● Changing a.ts now");
    tally.step({ id: "t", name: "shell", state: "running", detail: "npm test" });
    expect(above(tally)[0]).toBe("● Checking the changes");
    tally.step({ ...shell("npm test", "1 passed"), id: "t", state: "ok" });
    expect(above(tally)[0]).toBe("● Checking the changes");
    says(tally, "Now I look at the last case.");
    tally.step({ id: "u", name: "shell", state: "running", detail: "npm test -- last" });
    expect(above(tally)[0]).toBe("● Looking at the last case");
  });
});

describe("what it is at when it says nothing", () => {
  const at = (...steps: (Partial<TuiTool> & { name: string })[]): string => {
    const tally = chat();
    for (const step of steps) run(tally, step);
    return above(tally)[0]!;
  };
  it("the action in words, from its last steps", () => {
    expect(at(read("src/a.ts"), read("src/b.ts"))).toBe("● Looking through src");
    expect(at(read("src/a.ts"), read("lib/b.ts"))).toBe("● Looking through the files");
    expect(at(read("src/a.ts"), edit("src/login.ts"))).toBe("● Working on login.ts");
    expect(at(edit("src/login.ts"), edit("src/session.ts"))).toBe(
      "● Working on login.ts and session.ts",
    );
    expect(at(edit("a.ts"), shell("npm test", "1 passed"))).toBe("● Checking the changes");
    expect(at(shell("npm test", "1 passed"))).toBe("● Running the tests");
    expect(at(shell("make all"))).toBe("● Trying it with commands");
    expect(at({ name: "web_search", detail: "laptops" })).toBe("● Looking on the web");
    // The name of a connected tool is no word for a person.
    expect(at({ name: "mcp_linear_get_issue", detail: "id=12" })).toBe("● Working");
  });
});

describe("its sentences", () => {
  it("are sorted into what is done and what comes now", () => {
    const sort = (text: string) => Object.values(sortSentences(text));
    expect(sort("I found the cause: it is set twice. I'll change login.ts now.")).toEqual([
      "I found the cause: it is set twice.",
      "I'll change login.ts now.",
    ]);
    expect(sort("The cause is a second cookie.")).toEqual([
      "The cause is a second cookie.",
      undefined,
    ]);
    // A doubt, a plan, a condition, a question, and what it says it did.
    for (const text of [
      "The tests do not pass yet.",
      "I fixed the login.",
      "I have fixed only the first one.",
      "I completed the first of five steps.",
      "The page is ready.",
      "The error is still there.",
      "Nothing works.",
      "None of it works.",
      "The cause is unclear.",
      "The cause is still unknown.",
      "I think I found the cause.",
      "I found nothing.",
      "I found no cause.",
      "Hopefully this works.",
      "The loader works by reading three files.",
      "The error is gone when I skip the check.",
      "Is the cause a second cookie?",
      "It seems the cookie is fixed.",
      "Let me see whether it works.",
    ])
      expect(sort(text)[0], text).toBeUndefined();
  });

  it("read as what is being done, and as what was done", () => {
    for (const [said, words] of [
      ["I'll run the tests now.", "Running the tests now"],
      ["Now I run the tests.", "Running the tests"],
      ["Let me check the config", "Checking the config"],
      ["Next, I'm going to write the page.", "Writing the page"],
      ["I am looking at the cart.", "Looking at the cart"],
      ["The loader reads three files.", "The loader reads three files"],
      ["Ich lese die Datei.", "Ich lese die Datei"],
    ] as const)
      expect(doingWords(said)).toBe(words);
    expect(resultWords("I've now found the cause.")).toBe("Found the cause");
    expect(resultWords("So the cause is a second cookie.")).toBe("The cause is a second cookie");
  });
});
