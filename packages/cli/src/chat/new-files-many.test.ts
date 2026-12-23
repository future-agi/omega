/**
 * The review reads new files git does not track with one git process each. A folder with thousands of them started all
 * of those at once, and a file whose process failed was missing from the diff without a word. The recovery patch of a
 * lane once read them in the same way; it now takes them all in one step.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const git = vi.hoisted(() => ({
  calls: 0,
  started: 0,
  running: 0,
  most: 0,
  fails: (_args: readonly string[]): boolean => false,
}));
vi.mock("./git-exec.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./git-exec.js")>();
  return {
    ...real,
    execGit: async (...call: Parameters<typeof real.execGit>) => {
      git.calls += 1;
      if (!call[0].includes("--no-index")) {
        if (git.fails(call[0])) throw new Error("git failed");
        return real.execGit(...call);
      }
      git.started += 1;
      git.running += 1;
      git.most = Math.max(git.most, git.running);
      try {
        if (git.fails(call[0])) throw new Error("git failed");
        return await real.execGit(...call);
      } finally {
        git.running -= 1;
      }
    },
  };
});

const { exportBackgroundWorktreePatch, prepareBackgroundWorktree, sweepStaleBackgroundWorktrees } =
  await import("./background-worktrees.js");
const { computeReviewDiff, parseReviewScope } = await import("./git-diff.js");
const { createPromptWorkflowSlashCommands } = await import("./prompt-workflow-surface.js");

let repo: string;
const writeNew = (folder: string, count: number): void => {
  for (let index = 1; index <= count; index += 1)
    writeFileSync(
      path.join(folder, `new-${String(index).padStart(4, "0")}.txt`),
      `line of ${index}\n`,
    );
};
const uncommitted = () => computeReviewDiff(repo, parseReviewScope("--uncommitted"));

beforeEach(() => {
  Object.assign(git, { calls: 0, started: 0, running: 0, most: 0, fails: () => false });
  repo = mkdtempSync(path.join(tmpdir(), "omega-new-files-"));
  const run = (...args: string[]) =>
    execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      stdio: "ignore",
    });
  run("init", "-q");
  writeFileSync(path.join(repo, "a.txt"), "before\n");
  run("add", ".");
  run("commit", "-qm", "init");
});
afterEach(async () => {
  await sweepStaleBackgroundWorktrees({ workspaceRoot: repo, maxAgeMs: -1 });
  rmSync(repo, { recursive: true, force: true });
});

describe("a diff with many new files", () => {
  it("reads at most 200 of 300, eight at a time, and says how many are missing", async () => {
    writeNew(repo, 300);
    const result = await uncommitted();
    expect(git.started).toBe(200);
    expect(git.most).toBe(8);
    expect(result.stat?.files).toBe(200);
    expect(result.leftOut).toBe("100 new files left out: 100 over the limit of 200 files or 8 MB.");
  });

  it("keeps the order of the files and says nothing when all are there", async () => {
    writeNew(repo, 200);
    const result = await uncommitted();
    const numbers = [...(result.diff ?? "").matchAll(/^\+line of (\d+)$/gmu)].map(
      (line) => +line[1]!,
    );
    expect(numbers).toEqual(Array.from({ length: 200 }, (_, index) => index + 1));
    expect(result.leftOut).toBeUndefined();
  });

  it("counts a file that is too large and one git cannot read", async () => {
    writeNew(repo, 3);
    truncateSync(path.join(repo, "new-0002.txt"), 9 * 1024 * 1024);
    git.fails = (args) => args.includes("new-0003.txt");
    const result = await uncommitted();
    expect(result.stat?.files).toBe(1);
    expect(result.leftOut).toBe(
      "2 new files left out: 1 over the limit of 200 files or 8 MB, 1 that git could not read.",
    );
  });

  it("says so when git cannot list the new files", async () => {
    const result = await computeReviewDiff(repo, parseReviewScope("--uncommitted"), (args) => {
      if (args[0] === "ls-files") throw new Error("git failed");
      return "";
    });
    expect(result).toMatchObject({
      ok: true,
      leftOut: "New files left out: git could not list them.",
    });
  });

  describe("a review", () => {
    const review = async (json: boolean, atTerminal: boolean) => {
      const out: string[] = [];
      const err: string[] = [];
      const ctx: { pendingTurnInput: string | undefined } = { pendingTurnInput: undefined };
      const command = createPromptWorkflowSlashCommands<typeof ctx>({
        io: {
          stdout: { write: (text: string) => out.push(text) > 0 },
          stderr: { write: (text: string) => err.push(text) > 0 },
          isTty: atTerminal,
          stdinIsTty: atTerminal,
          color: false,
          workspace: repo,
        },
        json,
      }).find((candidate) => candidate.name === "/review")!;
      await command.run("/review --uncommitted", ctx);
      return { out: out.join(""), err: err.join(""), prompt: String(ctx.pendingTurnInput) };
    };
    const line = "2 new files are not in this review; `git add -N <file>` puts one in.";

    beforeEach(() => {
      writeFileSync(path.join(repo, "a.txt"), "after\n");
      for (const file of [
        ".env",
        ".env.local",
        "sub/.env",
        "secrets/key.txt",
        "other.txt",
        "plain.txt",
      ]) {
        mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
        writeFileSync(path.join(repo, file), "not for the model\n");
      }
    });

    it("sends tracked changes only, and the line goes to the person, not to the model", async () => {
      const script = await review(false, false);
      expect(script.err).toBe(`${line}\n`);
      const json = await review(true, false);
      expect(json.err).toBe(`${line}\n`);
      const person = await review(false, true);
      expect(person.err).toBe("");
      expect(person.out).toContain(`  ${line}\n`);
      for (const { out, prompt } of [script, json, person]) {
        expect(prompt).toContain("+after");
        expect(prompt).not.toMatch(
          /not for the model|not in this review|(?:plain|other)\.txt|\.env\.local|sub\//u,
        );
        expect(out).not.toContain("not for the model");
      }
      for (const { out } of [script, json]) expect(out).not.toContain("not in this review");
      expect(git.started).toBe(0);
    });

    it("holds a new file after `git add -N`, and only that one", async () => {
      execFileSync("git", ["-C", repo, "add", "-N", "plain.txt"]);
      const { prompt, err } = await review(false, false);
      expect(prompt).toContain("b/plain.txt");
      expect(prompt.match(/not for the model/gu)).toHaveLength(1);
      expect(err).toContain("1 new file is not in this review");
    });

    it("sends no new file when nothing else has changed", async () => {
      writeFileSync(path.join(repo, "a.txt"), "before\n");
      const { prompt, err } = await review(false, false);
      expect(prompt).not.toMatch(/not for the model|plain\.txt/u);
      expect(err).toBe(`${line}\n`);
    });
  });
});

describe("the recovery patch of a lane with many new files", () => {
  const lane = async () => {
    const prepared = await prepareBackgroundWorktree({
      workspaceRoot: repo,
      sessionId: "s",
      taskId: "bg-many",
    });
    if (!prepared.ok) throw new Error(prepared.reason);
    writeNew(prepared.worktree.path, 300);
    return () =>
      exportBackgroundWorktreePatch({
        workspaceRoot: repo,
        taskId: "bg-many",
        worktree: prepared.worktree,
      });
  };

  it("holds all 300, and starts no git process for each file", async () => {
    const save = await lane();
    git.calls = 0;
    const patch = await save();
    expect(git.started).toBe(0);
    expect(git.calls).toBeLessThan(20);
    expect(patch?.files).toBe(300);
    expect(readFileSync(patch!.path, "utf8").match(/^\+line of \d+$/gmu)).toHaveLength(300);
  });

  it("is not made when git cannot read the files, so the checkout stays", async () => {
    const save = await lane();
    let refused = 0;
    git.fails = (args) => args.includes("--all") && (refused += 1) > 0;
    expect(await save()).toBeUndefined();
    expect(refused).toBe(1);
    expect(existsSync(path.join(repo, ".omega", "background-recovery"))).toBe(false);
  });
});
