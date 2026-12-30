import { describe, expect, it } from "vitest";
import {
  DiffScopeGuard,
  createDiffScopeGuard,
  deriveVerificationTargets,
  parseGitDiffNumstat,
  type DiffScopeEvent,
} from "./diff-scope-guard.js";
import type { GitCommandRunner } from "./working-tree-hygiene.js";

describe("DiffScopeGuard", () => {
  it("reports clean status for minimal focused diffs and derives targeted verification modules", () => {
    const guard = createDiffScopeGuard({ maxChangedFiles: 5, maxChangedLines: 300, maxDiffBytes: 15_000 });
    const files = parseGitDiffNumstat(
      [
        "12\t4\tsrc/parser/tokenizer.ts",
        "18\t0\ttests/parser/tokenizer.test.ts",
      ].join("\n"),
    );

    const report = guard.evaluateStats(files, 1_400);
    expect(report.status).toBe("clean");
    expect(report.findings).toEqual([]);
    expect(report.recommendedVerificationTargets).toEqual([
      "tokenizer",
      "tests/parser/tokenizer.test.ts",
    ]);
    expect(guard.buildReviewDirective(report)).toBeNull();
  });

  it("flags excessive churn, unsolicited changelog edits, and emits diff_scope:evaluated", () => {
    const events: DiffScopeEvent[] = [];
    const guard = new DiffScopeGuard({
      maxChangedFiles: 3,
      maxChangedLines: 100,
      maxDiffBytes: 5_000,
      now: () => 99_000,
    });
    guard.subscribe((ev) => events.push(ev));

    const files = parseGitDiffNumstat(
      [
        "120\t30\tsrc/a.ts",
        "80\t20\tsrc/b.ts",
        "10\t5\tsrc/c.ts",
        "5\t0\tCHANGELOG.md",
      ].join("\n"),
    );

    const report = guard.evaluateStats(files, 12_000);
    expect(report.status).toBe("excessive");
    expect(report.findings.map((f) => f.code)).toEqual([
      "excessive_file_count",
      "excessive_line_churn",
      "excessive_diff_bytes",
      "unsolicited_doc_or_changelog_edit",
    ]);

    const directive = guard.buildReviewDirective(report);
    expect(directive).toContain("[DiffScopeGuard: EXCESSIVE]");
    expect(directive).toContain("Targeted regression checks");
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("diff_scope:evaluated");
  });

  it("flags test-only diffs and supports live evaluateWorkingTree via injectable execGit", async () => {
    const execGit: GitCommandRunner = async (args) => {
      if (args.includes("--numstat")) {
        return { stdout: "10\t2\ttests/unit/test_auth.py\n", stderr: "" };
      }
      return { stdout: "diff --git a/tests/unit/test_auth.py b/tests/unit/test_auth.py\n", stderr: "" };
    };

    const guard = createDiffScopeGuard({ cwd: "/repo", execGit });
    const report = await guard.evaluateWorkingTree();
    expect(report.status).toBe("warning");
    expect(report.findings.map((f) => f.code)).toEqual(["test_only_diff"]);
    expect(deriveVerificationTargets(report.files)).toEqual(["tests/unit/test_auth.py"]);
  });
});
