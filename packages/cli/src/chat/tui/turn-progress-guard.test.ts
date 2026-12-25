import { describe, expect, it } from "vitest";
import {
  IMPLEMENTATION_AUDIT_ESCALATE_AT,
  IMPLEMENTATION_AUDIT_NUDGE_AT,
  IMPLEMENTATION_DEFERRED_GATE_AT,
  IMPLEMENTATION_PROGRESS_ESCALATE_AT,
  IMPLEMENTATION_PROGRESS_NUDGE_AT,
  createImplementationProgressGuard,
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

describe("proportional completion audit (interactive chat)", () => {
  it("lets red→green evidence satisfy the completion audit: no gates, and no critic beside a skeptic that judged", () => {
    const guard = createImplementationProgressGuard(RED_GREEN_TASK, { completionAudit: "proportional" });
    expect(guard.observe({ name: "file_read", ok: true, detail: "calc.js" })).toBeUndefined();
    expect(guard.observe(shellRun("npm test", 1))).toBeUndefined();
    // The failing reproducer already exists, so the first edit draws no completion gate.
    expect(guard.observe(editOf("calc.js"))).toBeUndefined();
    expect(guard.redGreenEvidence()).toBeUndefined();
    // The passing rerun draws no verification gate.
    expect(guard.observe(shellRun("npm test", 0))).toBeUndefined();
    expect(guard.redGreenEvidence()).toEqual({ kind: "red-green", failingCommand: "npm test", passingCommand: "npm test" });
    expect(guard.completionContinuation("Fixed add in calc.js; npm test passes.", { skepticJudged: true })).toBeUndefined();
    expect(guard.snapshot()).toMatchObject({
      completionAudit: "proportional",
      completionGateDeferred: true,
      completionGateIssued: false,
      verificationGateIssued: false,
      completionContinuationIssued: false,
      redGreen: true,
    });
  });

  it("runs the critic on a red→green turn whose skeptic did not judge it", () => {
    // No skeptic armed, or one that abstained, failed or withheld judgement, reviewed nothing:
    // red→green alone never removes the last audit.
    for (const review of [undefined, {}, { skepticJudged: false }]) {
      const guard = createImplementationProgressGuard(RED_GREEN_TASK, { completionAudit: "proportional" });
      guard.observe(shellRun("npm test", 1));
      guard.observe(editOf("calc.js"));
      guard.observe(shellRun("npm test", 0));
      expect(guard.redGreenEvidence()).toBeDefined();
      expect(guard.completionContinuation("Fixed add in calc.js; npm test passes.", review)?.modelInstruction)
        .toContain("[implementation completion continuation]");
    }
  });

  it("keeps every gate and the critic for a turn with no reproducer", () => {
    const guard = createImplementationProgressGuard(RED_GREEN_TASK, { completionAudit: "proportional" });
    expect(guard.observe(editOf("calc.js"))).toMatchObject({ level: "completion" });
    expect(guard.observe(shellRun("npm test", 0))).toMatchObject({ level: "verification" });
    expect(guard.redGreenEvidence()).toBeUndefined();
    expect(guard.completionContinuation("done")?.modelInstruction).toContain("[implementation completion continuation]");
  });

  it("an edit after the last passing run sends the turn back to the critic", () => {
    const guard = createImplementationProgressGuard(RED_GREEN_TASK, { completionAudit: "proportional" });
    guard.observe(shellRun("npm test", 1));
    guard.observe(editOf("calc.js"));
    guard.observe(shellRun("npm test", 0));
    expect(guard.redGreenEvidence()).toBeDefined();
    expect(guard.observe(editOf("calc.js"))).toBeUndefined();
    expect(guard.redGreenEvidence()).toBeUndefined();
    expect(guard.completionContinuation("done")?.modelInstruction).toContain("fresh-context implementation critic pass");
  });

  it("falls back to the verification gate when a different test passes instead of the reproducer", () => {
    const guard = createImplementationProgressGuard(RED_GREEN_TASK, { completionAudit: "proportional" });
    guard.observe(shellRun("pytest tests/test_range.py", 1));
    guard.observe(editOf("range.py"));
    // A still-failing rerun means red→green is not settling this turn yet: the withheld gate is owed.
    expect(guard.observe(shellRun("pytest tests/test_range.py", 1))).toMatchObject({ level: "completion" });
    expect(guard.observe(shellRun("pytest tests/test_other.py", 0))).toMatchObject({ level: "verification" });
    expect(guard.completionContinuation("done")).toBeDefined();
  });

  it("editing the test after the reproducer withdraws red→green: the withheld gate, the verification gate and the critic all run", () => {
    const guard = createImplementationProgressGuard(RED_GREEN_TASK, { completionAudit: "proportional" });
    guard.observe(shellRun("npm test", 1));
    expect(guard.observe(editOf("calc.js"))).toBeUndefined();
    expect(guard.observe(editOf("calc.test.js"))).toMatchObject({ level: "completion" });
    expect(guard.observe(shellRun("npm test", 0))).toMatchObject({ level: "verification" });
    expect(guard.redGreenEvidence()).toBeUndefined();
    expect(guard.snapshot()).toMatchObject({ redGreen: false, redGreenVoid: { reason: "test-file", path: "calc.test.js" } });
    expect(guard.completionContinuation("done")?.modelInstruction).toContain("[implementation completion continuation]");
  });

  it("does not withhold the gate when the first edit already touches the test's runner config", () => {
    const guard = createImplementationProgressGuard(RED_GREEN_TASK, { completionAudit: "proportional" });
    guard.observe(shellRun("npm test", 1));
    expect(guard.observe(editOf("package.json"))).toMatchObject({ level: "completion" });
    expect(guard.snapshot()).toMatchObject({ completionGateDeferred: false, completionGateIssued: true });
  });

  it("issues the withheld gate for a masked or inconclusive rerun, or when the rerun does not come", () => {
    const masked = createImplementationProgressGuard(RED_GREEN_TASK, { completionAudit: "proportional" });
    masked.observe(shellRun("npm test", 1));
    masked.observe(editOf("calc.js"));
    expect(masked.observe(shellRun("npm test | tail -5", 0))).toMatchObject({ level: "completion" });

    // The withheld gate must not wait forever for a rerun that is not coming.
    const slow = createImplementationProgressGuard("The add function in calc.js has a bug. Fix it.", { completionAudit: "proportional" });
    slow.observe(shellRun("npm test", 1));
    expect(slow.observe(editOf("calc.js"))).toBeUndefined();
    for (let index = 1; index < IMPLEMENTATION_DEFERRED_GATE_AT; index += 1) {
      expect(slow.observe({ name: "file_read", ok: true, readOnly: true, content: { path: "calc.js" } })).toBeUndefined();
    }
    // Further edits are progress, not waiting: they do not count toward the bound.
    expect(slow.observe(editOf("util.js"))).toBeUndefined();
    expect(slow.observe({ name: "file_read", ok: true, readOnly: true, content: { path: "calc.js" } })).toMatchObject({ level: "completion" });
  });

  it("keeps the full audit for conjoined imperatives on one line, and not for one fix", () => {
    expect(implementationActionClauseCount(RED_GREEN_TASK)).toBe(1);
    expect(implementationActionClauseCount("python3 test_pager.py is failing. Fix the bug in pager.py (not the test) and make sure the test passes.")).toBe(1);
    expect(implementationActionClauseCount("Fix the parser and add a --strict flag.")).toBe(2);
    expect(implementationActionClauseCount("Users report that jane+news@example.com is rejected. Fix it (keep rejecting the invalid cases) and add that case to validate.test.js.")).toBe(2);
    const guard = createImplementationProgressGuard("Fix the parser function in parse.js and also add a --strict flag.", { completionAudit: "proportional" });
    expect(guard.snapshot().completionAudit).toBe("full");
    guard.observe(shellRun("npm test", 1));
    expect(guard.observe(editOf("parse.js"))).toMatchObject({ level: "completion" });
    guard.observe(shellRun("npm test", 0));
    expect(guard.redGreenEvidence()).toBeUndefined();
  });

  it("keeps the full audit when the request lists several behaviors one reproducer cannot witness", () => {
    const guard = createImplementationProgressGuard([
      "Fix the parser function in this codebase.",
      "`decode(input)` should preserve escaped separators.",
    ].join("\n"), { completionAudit: "proportional" });
    expect(guard.snapshot().completionAudit).toBe("full");
    guard.observe(shellRun("npm test", 1));
    expect(guard.observe(editOf("calc.js"))).toMatchObject({ level: "completion" });
    guard.observe(shellRun("npm test", 0));
    expect(guard.redGreenEvidence()).toBeUndefined();
    expect(guard.completionContinuation("done")).toBeDefined();
  });

  it("the full posture (benchmark / unattended, and the default) is unchanged by red→green evidence", () => {
    for (const guard of [
      createImplementationProgressGuard(RED_GREEN_TASK),
      createImplementationProgressGuard(RED_GREEN_TASK, { completionAudit: "full" }),
    ]) {
      guard.observe(shellRun("npm test", 1));
      expect(guard.observe(editOf("calc.js"))).toMatchObject({ level: "completion" });
      expect(guard.observe(shellRun("npm test", 0))).toMatchObject({ level: "verification" });
      expect(guard.redGreenEvidence()).toBeUndefined();
      expect(guard.snapshot()).toMatchObject({ completionAudit: "full", redGreen: false });
      expect(guard.completionContinuation("done")?.modelInstruction).toContain("[implementation completion continuation]");
    }
  });
});

describe("proportional audit scope (round 2)", () => {
  it("counts the behaviors one clause names, not only its action verbs", () => {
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
      const guard = createImplementationProgressGuard(several, { completionAudit: "proportional" });
      expect(guard.snapshot().completionAudit, several).toBe("full");
      guard.observe(shellRun("pytest tests/test_unicode.py", 1));
      expect(guard.observe(editOf("parser.py")), several).toMatchObject({ level: "completion" });
      guard.observe(shellRun("pytest tests/test_unicode.py", 0));
      expect(guard.redGreenEvidence(), several).toBeUndefined();
      expect(guard.completionContinuation("done"), several).toBeDefined();
    }
  });

  it("keeps the completion gate eager for a request with no critic to fall back on", () => {
    // Not a bug-fix request: no fresh-context critic runs if the rerun never comes, so the first
    // edit draws the completion gate even though a reproducer exists.
    const guard = createImplementationProgressGuard("Update the add function in calc.js so the test passes.", { completionAudit: "proportional" });
    guard.observe(shellRun("npm test", 1));
    expect(guard.observe(editOf("calc.js"))).toMatchObject({ level: "completion" });
    expect(guard.snapshot()).toMatchObject({ completionGateDeferred: false, completionGateIssued: true });
    // Its red→green still spares it the verification gate.
    expect(guard.observe(shellRun("npm test", 0))).toBeUndefined();
    expect(guard.redGreenEvidence()).toBeDefined();
  });
});
