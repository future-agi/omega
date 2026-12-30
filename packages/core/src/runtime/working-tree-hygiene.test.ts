import { describe, expect, it } from "vitest";
import {
  WorkingTreeHygieneGuard,
  createWorkingTreeHygieneGuard,
  parseWorkingTreePorcelainStatus,
  type GitCommandRunner,
  type WorkingTreeHygieneEvent,
} from "./working-tree-hygiene.js";

describe("WorkingTreeHygieneGuard", () => {
  it("parses porcelain status including renames and quoted paths", () => {
    const parsed = parseWorkingTreePorcelainStatus(
      [
        " M src/service.ts",
        "M  tests/fixture/state.sqlite",
        "?? tmp/debug.log",
        "R  old/name.ts -> new/name.ts",
        ' M "path with spaces/file.txt"',
      ].join("\n"),
    );
    expect(parsed).toEqual([
      { code: " M", path: "src/service.ts" },
      { code: "M ", path: "tests/fixture/state.sqlite" },
      { code: "??", path: "tmp/debug.log" },
      { code: "R ", path: "new/name.ts" },
      { code: " M", path: "path with spaces/file.txt" },
    ]);
  });

  it("preserves intentional and pre-existing files while reverting tracked test-runner side effects", async () => {
    const commands: string[][] = [];
    const execGit: GitCommandRunner = async (args) => {
      commands.push([...args]);
      if (args[0] === "status") {
        return {
          stdout: [
            " M src/handler.ts",
            " M src/preexisting.ts",
            " M tests/fixtures/data/testuser.sqlite",
            " M templates/script.bat",
            "?? .pytest_cache/v/cache/lastfailed",
          ].join("\n"),
          stderr: "",
        };
      }
      if (args[0] === "diff" && args.includes("templates/script.bat")) {
        // Empty diff when ignoring CR/whitespace -> CRLF-only drift.
        return { stdout: "", stderr: "" };
      }
      if (args[0] === "checkout") {
        return { stdout: "", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };

    const events: WorkingTreeHygieneEvent[] = [];
    const guard = createWorkingTreeHygieneGuard({
      cwd: "/repo",
      intentionalPaths: ["src/handler.ts"],
      preExistingDirtyPaths: ["src/preexisting.ts"],
      execGit,
      now: () => 42_000,
    });
    guard.subscribe((ev) => events.push(ev));

    const report = await guard.reconcile();
    expect(report.intentionalPaths).toEqual(["src/handler.ts"]);
    expect(report.preExistingPaths).toEqual(["src/preexisting.ts"]);
    expect(report.sideEffectTrackedPaths).toEqual([
      "tests/fixtures/data/testuser.sqlite",
      "templates/script.bat",
    ]);
    expect(report.sideEffectUntrackedPaths).toEqual([".pytest_cache/v/cache/lastfailed"]);
    expect(report.revertedPaths).toEqual([
      "tests/fixtures/data/testuser.sqlite",
      "templates/script.bat",
    ]);
    expect(report.revertErrors).toEqual([]);

    const sqliteEntry = report.entries.find((e) => e.path === "tests/fixtures/data/testuser.sqlite");
    const crlfEntry = report.entries.find((e) => e.path === "templates/script.bat");
    expect(sqliteEntry?.reason).toBe("binary_or_state_file");
    expect(crlfEntry?.reason).toBe("line_ending_only");

    expect(commands.filter((c) => c[0] === "checkout")).toEqual([
      ["checkout", "--", "tests/fixtures/data/testuser.sqlite"],
      ["checkout", "--", "templates/script.bat"],
    ]);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "hygiene:reconciled",
      dryRun: false,
      revertedPaths: ["tests/fixtures/data/testuser.sqlite", "templates/script.bat"],
      remainingIntentionalCount: 1,
    });
  });

  it("supports dryRun inspection and captureBaseline without mutating files", async () => {
    const execGit: GitCommandRunner = async (args) => {
      if (args[0] === "status") {
        return { stdout: " M README.md\n", stderr: "" };
      }
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    };

    const guard = new WorkingTreeHygieneGuard({ cwd: "/repo", execGit });
    const baseline = await guard.captureBaseline();
    expect(baseline).toEqual(["README.md"]);

    const dryReport = await guard.inspect();
    expect(dryReport.dryRun).toBe(true);
    expect(dryReport.preExistingPaths).toEqual(["README.md"]);
    expect(dryReport.sideEffectTrackedPaths).toEqual([]);
  });
});
