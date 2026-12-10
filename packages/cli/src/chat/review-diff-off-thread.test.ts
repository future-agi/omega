/**
 * P2 — `/code-review`, `/review` and `/security-review` with a scope flag, and the TUI's `/diff`,
 * ran `git diff` (plus up to five `rev-parse` probes for `--base`, and more probes on failure) with
 * `execFileSync` on the thread that renders Ink and reads keys: the UI froze with no spinner and
 * dropped keystrokes for as long as git took. The diff now runs off the event loop.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeReviewDiff, parseReviewScope } from "./git-diff.js";
import { createPromptWorkflowSlashCommands, type PromptWorkflowSlashContext } from "./prompt-workflow-surface.js";

const created: string[] = [];
afterEach(() => {
  while (created.length > 0) rmSync(created.pop()!, { recursive: true, force: true });
});

function repoWithChange(): string {
  const repo = mkdtempSync(path.join(tmpdir(), "omega-review-diff-"));
  created.push(repo);
  const git = (args: readonly string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-q"]);
  git(["config", "user.email", "t@t"]);
  git(["config", "user.name", "t"]);
  writeFileSync(path.join(repo, "a.txt"), "before\n");
  git(["add", "."]);
  git(["commit", "-qm", "init"]);
  writeFileSync(path.join(repo, "a.txt"), "after\n");
  return repo;
}

async function loopTurnsDuring<T>(work: () => T | Promise<T>): Promise<{ readonly value: T; readonly turns: number }> {
  let turns = 0;
  const interval = setInterval(() => { turns += 1; }, 1);
  try {
    return { value: await work(), turns };
  } finally {
    clearInterval(interval);
  }
}

describe("P2 — review diffs run off the event loop", () => {
  it("computes a scoped diff with the real git runner while the loop keeps turning", async () => {
    const repo = repoWithChange();
    const { value, turns } = await loopTurnsDuring(() => computeReviewDiff(repo, parseReviewScope("--uncommitted")));
    expect(value.ok).toBe(true);
    expect(value.diff).toContain("+after");
    expect(turns).toBeGreaterThan(0);
  });

  it("probes for a default base (`--base` with no ref) off the event loop and says why it failed", async () => {
    const repo = repoWithChange();
    // No origin/HEAD, main or master: every probe fails, then the failure is classified.
    execFileSync("git", ["-C", repo, "branch", "-m", "trunk"], { stdio: "ignore" });
    const { value, turns } = await loopTurnsDuring(() => computeReviewDiff(repo, parseReviewScope("--base")));
    expect(value).toMatchObject({ ok: false, cause: "unresolved-base" });
    expect(turns).toBeGreaterThan(0);
  });

  it("/code-review --uncommitted queues the real diff without blocking the command dispatcher", async () => {
    const repo = repoWithChange();
    const written: string[] = [];
    const ctx: PromptWorkflowSlashContext = { pendingTurnInput: undefined };
    const command = createPromptWorkflowSlashCommands<PromptWorkflowSlashContext>({
      io: { stdout: { write: (value: string) => { written.push(value); return true; } }, workspace: repo },
      json: false
    }).find((candidate) => candidate.name === "/code-review")!;

    const { turns } = await loopTurnsDuring(() => command.run("/code-review --uncommitted", ctx));
    expect(turns).toBeGreaterThan(0);
    expect(written.join("")).toContain("review scope: uncommitted");
    expect(ctx.pendingTurnInput).toContain("+after");
  });
});
