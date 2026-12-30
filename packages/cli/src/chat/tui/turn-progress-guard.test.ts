import { describe, expect, it } from "vitest";
import {
  IMPLEMENTATION_AUDIT_ESCALATE_AT,
  IMPLEMENTATION_AUDIT_NUDGE_AT,
  IMPLEMENTATION_PROGRESS_ESCALATE_AT,
  IMPLEMENTATION_PROGRESS_NUDGE_AT,
  createImplementationProgressGuard,
  failedTestOfTurn,
  implementationActionClauseCount,
  implementationBehaviorClauseCount,
  isImplementationTask,
} from "./turn-progress-guard.js";

describe("commands that only look something up", () => {
  const shell = (command: string, ok = true) => ({ name: "shell", ok, content: { exitCode: ok ? 0 : 1, evidence: { commandLine: ["bash", "-lc", command] } } });
  const after = (...results: Parameters<ReturnType<typeof createImplementationProgressGuard>["observe"]>[0][]) => {
    const guard = createImplementationProgressGuard("count the words in notes.txt");
    for (const result of results) guard.observe(result);
    return guard.readCommands();
  };

  it("counts them until anything else runs", () => {
    expect(after()).toBe(0);
    expect(after(shell("wc -l notes.txt"), shell("ls -la | head -3"), shell("git status"))).toBe(3);
    expect(after(shell("ls"), shell("touch made.txt"), shell("ls"))).toBeUndefined();
    expect(after(shell("ls"), { name: "file_write", ok: true, readOnly: false })).toBeUndefined();
    expect(after(shell("ls"), { name: "file_read", ok: true, readOnly: true })).toBe(1);
  });

  it("does not count a command that writes, builds, tests, failed or left no record", () => {
    for (const command of [
      "echo hi > a.txt", "cat a > b", "sort -o a.txt a.txt", "sort --output=a.txt b.txt", "find . -delete", "find . -exec rm {} +",
      "git log --output=x", "git add .", "git commit -m x", "uniq a b", "xxd -r a b", "rg --pre ./x y", "cat <(touch x)", "ls $(touch x)",
      "ls && touch x", "ls; npm test", "npm test", "cargo build", "tsc --noEmit", "python3 -c 'print(1)'", "A=1 ls", "sed -i s/a/b/ x", "tee a", "",
    ]) expect(after(shell(command)), command).toBeUndefined();
    expect(after(shell("ls", false))).toBeUndefined();
    expect(after({ name: "shell", ok: true, detail: "ls" })).toBeUndefined();
  });
});

describe("implementation turn progress guard", () => {
  it("activates for implementation work but not explanation or browser-only tasks", () => {
    expect(isImplementationTask("Fix this issue in the prepared repository and run the tests")).toBe(true);
    expect(isImplementationTask("Write a code module and tests for retry handling")).toBe(true);
    expect(isImplementationTask("Explain how this repository handles retries")).toBe(false);
    expect(isImplementationTask("Update the customer record in the browser dashboard")).toBe(false);
  });

  it("does not treat a local analysis script or evidence file as repository implementation", () => {
    const task = "Answer the research question. Save evidence to a file, then write and run a local script that computes the answer.";
    expect(isImplementationTask(task)).toBe(false);

    const guard = createImplementationProgressGuard(task);
    for (let i = 0; i <= IMPLEMENTATION_PROGRESS_NUDGE_AT; i += 1) {
      expect(guard.observe({ name: "terminal_exec", ok: true })).toBeUndefined();
    }
    expect(guard.observe({ name: "write_file", ok: true })).toBeUndefined();
    expect(guard.snapshot()).toMatchObject({
      enabled: false,
      mutationObserved: false,
      completionGateIssued: false,
      verificationGateIssued: false,
      toolResultsWithoutMutation: 0,
    });
  });

  it("nudges and escalates excessive tool work without a workspace mutation", () => {
    const guard = createImplementationProgressGuard("Implement the code fix and add a regression test");
    let nudge;
    for (let i = 0; i < IMPLEMENTATION_PROGRESS_NUDGE_AT; i += 1) {
      nudge = guard.observe({ name: i % 2 === 0 ? "grep" : "shell", ok: true });
    }
    expect(nudge).toMatchObject({
      level: "nudge",
      toolResultsWithoutMutation: IMPLEMENTATION_PROGRESS_NUDGE_AT,
    });
    expect(nudge?.modelInstruction).toContain("Do not start another broad read");

    let escalation;
    for (let i = IMPLEMENTATION_PROGRESS_NUDGE_AT; i < IMPLEMENTATION_PROGRESS_ESCALATE_AT; i += 1) {
      escalation = guard.observe({ name: "file_read", ok: true });
    }
    expect(escalation).toMatchObject({
      level: "escalate",
      toolResultsWithoutMutation: IMPLEMENTATION_PROGRESS_ESCALATE_AT,
    });
  });

  it("stops counting after a successful mutation but not after a failed edit", () => {
    const guard = createImplementationProgressGuard("Patch the module bug and update its test file");
    guard.observe({ name: "edit_file", ok: false });
    expect(guard.snapshot()).toMatchObject({ mutationObserved: false, toolResultsWithoutMutation: 1 });
    const completion = guard.observe({ name: "edit_file", ok: true });
    expect(completion).toMatchObject({ level: "completion", toolResultsWithoutMutation: 1 });
    expect(guard.snapshot()).toMatchObject({
      mutationObserved: true,
      completionGateIssued: true,
      toolResultsWithoutMutation: 1,
    });
    expect(guard.observe({ name: "grep", ok: true })).toBeUndefined();
    expect(guard.snapshot().toolResultsWithoutMutation).toBe(1);
  });

  it("does not treat an edit whose content reports ok:false as a mutation", () => {
    const guard = createImplementationProgressGuard("Patch the module bug and update its test file");
    const notice = guard.observe({
      name: "edit_file",
      ok: true,
      content: { ok: false, path: "math.js", error: "edit 1: oldString not found" },
      arguments: { path: "math.js", oldString: "MISSING", newString: "y" },
    });
    expect(notice).toBeUndefined();
    expect(guard.snapshot()).toMatchObject({ mutationObserved: false, completionGateIssued: false, toolResultsWithoutMutation: 1 });
  });

  it("treats an ok:false edit that still wrote as a mutation", () => {
    for (const content of [
      { ok: false, path: "math.js", verification: { status: "mismatch" }, error: "Persisted bytes differ" },
      { ok: false, path: "math.js", editApplied: true, formatting: { status: "failed" }, error: "fmt" },
      { ok: false, phase: "apply", committed: ["math.js"], failedPath: "b.js", failedWriteMayHaveChanged: true, error: "EIO" },
    ]) {
      const guard = createImplementationProgressGuard("Patch the module bug and update its test file");
      guard.observe({ name: "edit_file", ok: true, content });
      expect(guard.snapshot().mutationObserved, JSON.stringify(content)).toBe(true);
    }
  });

  it("arms a completion gate when the first edit follows a progress nudge", () => {
    const guard = createImplementationProgressGuard("Fix the repository code and add a regression test");
    for (let i = 0; i < IMPLEMENTATION_PROGRESS_NUDGE_AT; i += 1) {
      guard.observe({ name: "file_read", ok: true });
    }

    const completion = guard.observe({ name: "edit_file", ok: true });

    expect(completion).toMatchObject({
      level: "completion",
      toolResultsWithoutMutation: IMPLEMENTATION_PROGRESS_NUDGE_AT,
    });
    expect(completion?.modelInstruction).toContain("already passed before the edit");
    expect(completion?.modelInstruction).toContain("domain invariant");
    expect(guard.observe({ name: "file_read", ok: true })).toBeUndefined();

    const verification = guard.observe({
      name: "terminal_exec",
      ok: true,
      content: {
        evidence: { commandLine: ["python", "-m", "pytest", "tests/test_regression.py"] },
      },
    });
    expect(verification).toMatchObject({ level: "verification" });
    expect(verification?.modelInstruction).toContain("every independently requested behavior");
    expect(verification?.modelInstruction).toContain("periodic or shift identities");
    expect(guard.snapshot().verificationGateIssued).toBe(true);
    expect(guard.observe({ name: "terminal_exec", ok: true, detail: "pnpm test" })).toBeUndefined();
  });

  it("does not mistake a test path in a diff command for test execution", () => {
    const guard = createImplementationProgressGuard("Fix the repository code and update the tests");
    for (let i = 0; i < IMPLEMENTATION_PROGRESS_NUDGE_AT; i += 1) {
      guard.observe({ name: "file_read", ok: true });
    }
    guard.observe({ name: "file_write", ok: true });

    expect(guard.observe({
      name: "terminal_exec",
      ok: true,
      detail: "git diff -- tests/test_regression.py",
    })).toBeUndefined();
    expect(guard.snapshot().verificationGateIssued).toBe(false);
  });

  it("runs one independent completion review for issue fixes with verbatim obligations", () => {
    const guard = createImplementationProgressGuard([
      "Fix the parser function in this codebase.",
      "`decode(input)` should preserve escaped separators.",
      "Also modify `normalize(path)` to return a stable canonical path.",
    ].join("\n"));
    const completion = guard.observe({ name: "edit_file", ok: true });
    expect(completion?.modelInstruction).toContain("`decode(input)` should preserve escaped separators.");
    expect(completion?.modelInstruction).toContain("modify `normalize(path)`");
    guard.observe({ name: "terminal_exec", ok: true, detail: "pnpm test" });

    const continuation = guard.completionContinuation("All visible tests pass and the patch is complete.");

    expect(continuation?.modelInstruction).toContain("[implementation completion continuation]");
    expect(continuation?.modelInstruction).toContain("`decode(input)` should preserve escaped separators.");
    expect(continuation?.modelInstruction).toContain("baseline-failing evidence for one row cannot satisfy another");
    expect(continuation?.modelInstruction).toContain("fresh-context implementation critic pass");
    expect(continuation?.modelInstruction).toContain("symbolic or parameterized representative");
    expect(continuation?.modelInstruction).toContain("arbitrary periodic or shift parameters");
    expect(continuation?.modelInstruction).toContain("Fix the parser function in this codebase.");
    expect(guard.snapshot().completionContinuationIssued).toBe(true);
    expect(guard.completionContinuation("The baseline already had it working.")).toBeUndefined();

    let auditNudge;
    for (let i = 0; i < IMPLEMENTATION_AUDIT_NUDGE_AT; i += 1) {
      auditNudge = guard.observe({ name: "file_read", ok: true });
    }
    expect(auditNudge).toMatchObject({
      level: "audit-nudge",
      completionAuditToolResults: IMPLEMENTATION_AUDIT_NUDGE_AT,
    });
    expect(auditNudge?.modelInstruction).toContain("symbolic or parameterized equivalent");

    let auditEscalation;
    for (let i = IMPLEMENTATION_AUDIT_NUDGE_AT; i < IMPLEMENTATION_AUDIT_ESCALATE_AT; i += 1) {
      auditEscalation = guard.observe({ name: "grep", ok: true });
    }
    expect(auditEscalation).toMatchObject({
      level: "audit-escalate",
      completionAuditToolResults: IMPLEMENTATION_AUDIT_ESCALATE_AT,
    });
    expect(guard.snapshot().completionAuditToolResults).toBe(IMPLEMENTATION_AUDIT_ESCALATE_AT);
  });

  it("does not add the independent review continuation to non-fix feature work", () => {
    const guard = createImplementationProgressGuard("Implement a new code module and add tests");
    guard.observe({ name: "file_write", ok: true });
    guard.observe({ name: "terminal_exec", ok: true, detail: "pnpm test" });

    expect(guard.completionContinuation("The feature is implemented and verified.")).toBeUndefined();
  });
});

/** The shell tool's real result shape: a failing command still settles `ok: true`, with its exit code. */
function shellRun(command: string, exitCode: number) {
  return {
    name: "shell",
    ok: true,
    content: { exitCode, timedOut: false, stdout: "", stderr: "", evidence: { commandLine: ["bash", "-lc", command] } },
  };
}
const RED_GREEN_TASK = "The test in this repo fails. Run it, find the bug, fix it, and rerun the test.";
/** An `edit_file` result as the controller observes it: the path is in the call's arguments. */
const editOf = (path: string) => ({ name: "edit_file", ok: true, arguments: { path, oldString: "a", newString: "b" } });

describe("one check for a change (interactive chat)", () => {
  const chat = (task: string) => createImplementationProgressGuard(task, { completionAudit: "proportional" });
  const CRITIC = "[implementation completion continuation]";

  it("adds no gate on the way, with a reproducer or without one, and no critic", () => {
    for (const results of [
      [shellRun("npm test", 1), editOf("calc.js"), shellRun("npm test", 0)],
      [editOf("calc.js"), shellRun("npm test", 0)],
      [shellRun("npm test", 1), editOf("calc.js"), editOf("calc.test.js"), shellRun("npm test", 0)],
      [editOf("calc.js")],
    ]) {
      const guard = chat(RED_GREEN_TASK);
      for (const result of results) expect(guard.observe(result)).toBeUndefined();
      expect(guard.completionContinuation("done")).toBeUndefined();
      expect(guard.snapshot()).toMatchObject({ completionGateIssued: false, verificationGateIssued: false, completionContinuationIssued: false });
    }
  });

  it("knows an order to repair something that was tested in the turn: the second model has to look at it", () => {
    const red = shellRun("npm test", 1);
    const green = shellRun("npm test", 0);
    for (const results of [[red, editOf("calc.js"), green], [red, editOf("calc.js")], [editOf("calc.js"), green]]) {
      const guard = chat(RED_GREEN_TASK);
      for (const result of results) guard.observe(result);
      expect(guard.isTestedRepair()).toBe(true);
      expect(guard.completionContinuation("done")).toBeUndefined();
    }
    for (const results of [[editOf("calc.js")], [green, editOf("calc.js")], [editOf("calc.js"), red]]) {
      const guard = chat(RED_GREEN_TASK);
      for (const result of results) guard.observe(result);
      expect(guard.isTestedRepair()).toBe(false);
    }
  });

  it("is no tested repair after plain words, but the guard says that code was changed, so that the second model judges it", () => {
    for (const task of [
      "that is wrong, it should return 5",
      "no, it should round down",
      "no, it must be an integer",
      "make it blue",
      "undo that and use a loop",
      "that's not what I meant, use a list",
      "yes do it",
      "why does the login fail? fix it",
      "why is there no multiply function? add one",
      "add a function that multiplies two numbers",
    ]) {
      const guard = chat(task);
      guard.observe(shellRun("npm test", 1));
      expect(guard.hasChangedCode(), task).toBe(false);
      guard.observe(editOf("calc.js"));
      guard.observe(shellRun("npm test", 0));
      expect(guard.hasChangedCode(), task).toBe(true);
      expect(guard.isTestedRepair(), task).toBe(false);
    }
  });

  it("asks for no check and no proof when the person only takes something back", () => {
    for (const task of [
      "undo that", "Undo that.", "please undo that", "no, undo that", "take that back", "revert it", "ok, revert the last change",
      "that's not what I meant, undo it", "never mind, undo it", "put it back", "change it back", "go back to the old version", "roll back your changes",
      "sorry, go back", "bring back the old version", "i want the old version back", "restore the old file", "get rid of that change",
      "oh no undo that!!", "revert the last commit",
    ]) {
      const guard = chat(task);
      expect(guard.observe(shellRun("npm test", 1)), task).toBeUndefined();
      expect(guard.observe(editOf("add.js")), task).toBeUndefined();
      expect(guard.observe(shellRun("npm test", 0)), task).toBeUndefined();
      expect([guard.takesBack(), guard.hasChangedCode()], task).toEqual([true, false]);
      expect(guard.redGreenEvidence(), task).toBeUndefined();
      expect(guard.completionContinuation("done"), task).toBeUndefined();
      expect(guard.isTestedRepair(), task).toBe(false);
    }
    for (const task of [
      "undo the last change to add.js", "undo that, update the parser to handle commas", "revert that, then set the timeout to 30s in client.js",
      "please find out why the tests in parser.js fail, revert the last change if that is the cause", "undo and redo should work with ctrl+z in editor.ts",
      "undo your last change and only return the first ten rows from query.ts", "undo that and run the tests", "remove what you just added",
      "undo that and use a loop", "undo that, use a loop", "revert it, then add a test", "fix the login, undo the last change",
      "add an undo button", "undo button does nothing, fix the bug", "change the back button", "make it blue", "revert the array order in reverse.js",
      "go back to the first page when I click home", "undo that and fix the bug instead", "the rollback fails, repair it", "restore the previous state on reload", "that is wrong, it should return 5",
    ]) {
      const guard = chat(task);
      guard.observe(editOf("add.js"));
      expect([guard.takesBack(), guard.hasChangedCode()], task).toEqual([false, true]);
    }
    expect(createImplementationProgressGuard("undo that").takesBack()).toBe(false);
  });

  it("does not say that the last test run failed once a newer command may have run the tests", () => {
    const failed = shellRun("npm test", 1);
    const laterResults: readonly (readonly [Parameters<ReturnType<typeof chat>["observe"]>[0], boolean])[] = [
      [shellRun("npm test && git diff --check && printf 'final diff'", 0), false],
      [shellRun("npm test > out.txt", 0), false],
      [shellRun("npm test | tail -3", 0), false],
      [shellRun("make check", 0), false],
      [{ name: "delegate_to_society", ok: true }, false],
      [shellRun("git diff", 0), true],
      [shellRun("cat calc.js", 0), true],
      [{ name: "file_read", ok: true, readOnly: true }, true],
      [editOf("calc.js"), true],
    ];
    for (const [later, isSaid] of laterResults) {
      const guard = chat("fix the bug in calc.js");
      guard.observe(failed);
      guard.observe(later);
      const said = isSaid ? "npm test" : undefined;
      expect(guard.failedTest(), JSON.stringify(later)).toBe(said);
      expect(failedTestOfTurn("fix the bug in calc.js", [failed, later]), JSON.stringify(later)).toBe(said);
    }
  });

  it("does not count a note, a list or a page that was the wish itself as code", () => {
    for (const [isCode, task, ...paths] of [
      [false, "what should i cook this week? write me a list", "week.md"],
      [false, "how long do i boil an egg, put it in my notes", "notes/kitchen.txt", "notes/index.md"],
      [false, "ok save it", "budget.csv"],
      [false, "fix it", "letter.md"],
      [false, "make me a birthday page for my cat", "cat.html", "cat.css"],
      [true, "yes do it", "login.js"],
      [true, "ok save it", "notes.md", "tools/rename.py"],
      [true, "why is my page blank? fix it", "index.html"],
    ] as const) {
      const guard = chat(task);
      for (const path of paths) guard.observe(editOf(path));
      expect(guard.hasChangedCode(), task).toBe(isCode);
      expect(guard.isTestedRepair(), task).toBe(false);
    }
  });

  it("owes nothing for a turn that changed no file", () => {
    const guard = chat("why does the login fail? fix it");
    guard.observe({ name: "file_read", ok: true, readOnly: true });
    guard.observe(shellRun("npm test", 1));
    guard.observe({ ...editOf("login.js"), ok: false });
    expect(guard.completionContinuation("I could not find it.")).toBeUndefined();
    expect(guard.failedTest()).toBe("npm test");
  });

  it("reminds of several wishes once, after the first edit", () => {
    for (const task of ["Fix the parser function in parse.js and also add a --strict flag.", "Fix the parser function in this codebase.\n`decode(input)` should preserve escaped separators."]) {
      const guard = chat(task);
      guard.observe(shellRun("npm test", 1));
      expect(guard.observe(editOf("parse.js"))).toMatchObject({ level: "completion" });
      expect(guard.observe(shellRun("npm test", 0))).toBeUndefined();
      expect(guard.observe(editOf("parse.js"))).toBeUndefined();
      expect(guard.completionContinuation("done")).toBeUndefined();
      expect(guard.isTestedRepair()).toBe(true);
    }
  });

  it("knows the last test run that failed, until one passes, in a turn that changed something or was asked to", () => {
    const guard = chat(RED_GREEN_TASK);
    guard.observe(shellRun("npm test", 1));
    expect(guard.failedTest()).toBe("npm test");
    guard.observe(editOf("calc.js"));
    guard.observe(shellRun("npm test", 0));
    expect(guard.failedTest()).toBeUndefined();
    guard.observe(shellRun("npm test", 1));
    expect(guard.failedTest()).toBe("npm test");
    const question = chat("why does the test fail?");
    question.observe(shellRun("npm test", 1));
    expect(question.failedTest()).toBeUndefined();
    question.observe(editOf("calc.js"));
    expect(question.failedTest()).toBe("npm test");
    question.observe(shellRun(`API_KEY=${["sk", "ant", "api03", "not-a-real-key-0123456789abcdef"].join("-")} npm test`, 1));
    expect(question.failedTest()).toMatch(/^API_KEY=(?!.*not-a-real-key).* npm test$/);
  });

  it("reads the same from the results of a turn in the line chat", () => {
    const red = shellRun("npm test", 1);
    const green = shellRun("npm test", 0);
    expect(failedTestOfTurn("fix the bug in calc.js", [red])).toBe("npm test");
    expect(failedTestOfTurn("fix it", [red, editOf("calc.js"), green])).toBeUndefined();
    expect(failedTestOfTurn("run the tests", [red])).toBeUndefined();
    expect(failedTestOfTurn("it should say Boats", [red, editOf("title.js")])).toBe("npm test");
  });

  it("the full posture (benchmark, unattended, --lean, and the default) keeps every gate and the critic", () => {
    for (const guard of [
      createImplementationProgressGuard(RED_GREEN_TASK),
      createImplementationProgressGuard(RED_GREEN_TASK, { completionAudit: "full" }),
    ]) {
      guard.observe(shellRun("npm test", 1));
      expect(guard.observe(editOf("calc.js"))).toMatchObject({ level: "completion" });
      expect(guard.completionContinuation("done")).toBeUndefined();
      expect(guard.observe(shellRun("npm test", 0))).toMatchObject({ level: "verification" });
      expect(guard.redGreenEvidence()).toBeUndefined();
      expect(guard.snapshot()).toMatchObject({ completionAudit: "full", redGreen: false });
      expect(guard.completionContinuation("done")?.modelInstruction).toContain(CRITIC);
    }
  });
});

describe("what the task says about tests", () => {
  const instructionFor = (task: string): string => {
    const guard = createImplementationProgressGuard(task);
    guard.observe({ name: "file_write", ok: true });
    guard.observe({ name: "terminal_exec", ok: true, detail: "pnpm test" });
    return guard.completionContinuation("The parser is fixed.")!.modelInstruction;
  };

  it.each([
    "Fix the parser bug in src/parser.js without changing the tests",
    "Fix the parser bug in src/parser.js and add a regression test; do not modify existing tests",
    "Fix the parser bug in src/parser.js",
  ])("comes before the audit's own wish for tests, and no test the task asks for is forbidden: %s", (task) => {
    const instruction = instructionFor(task);
    expect(instruction).toContain(task);
    expect(instruction).toContain("Leave every test it tells you not to change as it is");
    expect(instruction).toContain("A new test it asks for is still required.");
    expect(instruction).toContain("production/test edits the original task allows");
    expect(instruction).toContain("Every row needs a focused regression");
    expect(instruction).not.toMatch(/do not (?:add|modify) (?:any )?tests/iu);
  });
});

describe("red→green evidence (interactive chat)", () => {
  const chat = (task: string = RED_GREEN_TASK) => createImplementationProgressGuard(task, { completionAudit: "proportional" });

  it("holds when the reproducer fails before the first edit and passes after the last", () => {
    const guard = chat();
    guard.observe({ name: "file_read", ok: true, detail: "calc.js" });
    guard.observe(shellRun("npm test", 1));
    guard.observe(editOf("calc.js"));
    expect(guard.redGreenEvidence()).toBeUndefined();
    guard.observe(shellRun("npm test", 0));
    expect(guard.redGreenEvidence()).toEqual({ kind: "red-green", failingCommand: "npm test", passingCommand: "npm test" });
    expect(guard.snapshot()).toMatchObject({ completionAudit: "proportional", redGreen: true });
    guard.observe(editOf("calc.js"));
    expect(guard.redGreenEvidence()).toBeUndefined();
  });

  it("does not hold for another test, a masked run or a run without a reproducer", () => {
    const other = chat();
    other.observe(shellRun("pytest tests/test_range.py", 1));
    other.observe(editOf("range.py"));
    other.observe(shellRun("pytest tests/test_other.py", 0));
    expect(other.redGreenEvidence()).toBeUndefined();
    const masked = chat();
    masked.observe(shellRun("npm test", 1));
    masked.observe(editOf("calc.js"));
    masked.observe(shellRun("npm test | tail -5", 0));
    expect(masked.redGreenEvidence()).toBeUndefined();
    const none = chat();
    none.observe(editOf("calc.js"));
    none.observe(shellRun("npm test", 0));
    expect(none.redGreenEvidence()).toBeUndefined();
  });

  it("is withdrawn when the turn edits the test or its runner's config", () => {
    for (const touched of ["calc.test.js", "package.json"]) {
      const guard = chat();
      guard.observe(shellRun("npm test", 1));
      guard.observe(editOf("calc.js"));
      guard.observe(editOf(touched));
      guard.observe(shellRun("npm test", 0));
      expect(guard.redGreenEvidence(), touched).toBeUndefined();
      expect(guard.snapshot().redGreenVoid, touched).toMatchObject({ path: touched });
    }
  });

  it("stands for one wish only: the behaviors one clause names count too, not only its action verbs", () => {
    expect(implementationActionClauseCount(RED_GREEN_TASK)).toBe(1);
    expect(implementationActionClauseCount("python3 test_pager.py is failing. Fix the bug in pager.py (not the test) and make sure the test passes.")).toBe(1);
    expect(implementationActionClauseCount("Fix the parser and add a --strict flag.")).toBe(2);
    expect(implementationActionClauseCount("Users report that jane+news@example.com is rejected. Fix it (keep rejecting the invalid cases) and add that case to validate.test.js.")).toBe(2);
    for (const single of [
      RED_GREEN_TASK,
      "python3 test_pager.py is failing. Fix the bug in pager.py (not the test) and make sure the test passes.",
      "Fix the bug so that the test passes.",
      "Update the add function in calc.js so the test passes.",
      "Fix the date parser so that it accepts ISO week dates.",
      "Fix the bug in the parser so it handles unicode input.",
    ]) {
      expect(implementationBehaviorClauseCount(single), single).toBe(1);
    }
    for (const several of [
      "Fix the bug in the parser so it handles unicode input and also empty strings.",
      "Fix the bug where parse() drops unicode; it must also accept empty strings and reject trailing commas.",
      "Fix the bug where parse() drops unicode; it must also accept empty strings.",
      "Fix the tokenizer function so it keeps quotes, so that it keeps escapes.",
      "Fix the bug in the slugify function: it should keep digits too.",
    ]) {
      expect(implementationBehaviorClauseCount(several), several).toBeGreaterThan(1);
      const guard = chat(several);
      expect(guard.snapshot().completionAudit, several).toBe("full");
      guard.observe(shellRun("pytest tests/test_unicode.py", 1));
      expect(guard.observe(editOf("parser.py")), several).toMatchObject({ level: "completion" });
      guard.observe(shellRun("pytest tests/test_unicode.py", 0));
      expect(guard.redGreenEvidence(), several).toBeUndefined();
    }
  });
});
