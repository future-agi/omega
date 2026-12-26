import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import {
  CODER,
  createLaneFixture,
  reply,
  ScriptedProvider,
  settle,
  type ScriptStep,
} from "./lane-runtime-fixture.test-helper.js";

/**
 * What a person does in a lane's checkout, also while Omega makes or removes it: the work stays, and one line says
 * where. `background-runtime-done-artifact.test.ts` has the work of the lane itself.
 */
const temporary: string[] = [];
let stderr = "";
vi.setConfig({ testTimeout: 30_000 }); // real git, many times in each test
beforeEach(() => {
  stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  // A git that a test left at work can still write there.
  for (const folder of temporary.splice(0))
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    "git",
    ["-C", cwd, "-c", "user.name=Person", "-c", "user.email=person@example.invalid", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  ).trim();

const scratch = (name: string): string => {
  const folder = mkdtempSync(path.join(tmpdir(), `omega-unsaved-${name}-`));
  temporary.push(folder);
  return folder;
};

function repository(): string {
  const root = scratch("work");
  git(root, "init", "--quiet", "--initial-branch=main");
  writeFileSync(path.join(root, "a.txt"), "hello\n");
  writeFileSync(path.join(root, ".gitignore"), "*.log\nbuilt/\n.omega/\n");
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", "start");
  return root;
}

/** Records that the person trusts this folder, in an Omega home of the test. */
const trust = (root: string): void => {
  vi.stubEnv("OMEGA_HOME", scratch("home"));
  recordDirectoryTrustDecision({
    workspaceRoot: root,
    decision: "trusted",
    sessionId: "unsaved-work",
  });
};

const commitFile = (checkout: string, name = "mine.txt"): void => {
  writeFileSync(path.join(checkout, name), "an hour of work\n");
  git(checkout, "add", name);
  git(checkout, "commit", "--quiet", "-m", "my work");
};

/** One coder lane; `during` runs inside the checkout while the lane works. */
async function lane(
  options: { readonly during?: (checkout: string) => void; readonly step?: ScriptStep } = {},
) {
  const root = repository();
  let checkout = "";
  const provider = new ScriptedProvider([
    async (request) => {
      checkout = runtime.tasks[0]?.worktree?.path ?? "";
      // With no path, the git commands of a test would run in the folder of the test run.
      if (checkout === "") throw new Error("the lane got no checkout");
      temporary.push(checkout);
      (options.during ?? laneChange)(checkout);
      return (options.step ?? reply("finished"))(request);
    },
  ]);
  const fixture = await createLaneFixture({ provider, workspaceRoot: root, subagents: [CODER] });
  const { runtime, stdout } = fixture;
  await runtime.startBackgroundTask("coder change the file", false);
  const branch = runtime.tasks[0]?.worktree?.branch ?? "";
  expect(branch).toMatch(/^omega\/chat\//u);
  return {
    ...fixture,
    root,
    branch,
    get checkout() {
      return checkout;
    },
    task: () => runtime.tasks[0]!,
    said: () => stdout.join(""),
    kept: () => existsSync(checkout) && git(root, "branch", "--list", branch) !== "",
    released: () => !existsSync(checkout) && git(root, "branch", "--list", branch) === "",
    /** A merge turn that took the lane's file, as the chat records it after `/merge-task`. */
    merge: async () => {
      writeFileSync(path.join(root, "lane.txt"), "lane\n");
      await runtime.recordMergeReceipt({
        taskId: "bg-1",
        artifactId: runtime.tasks[0]!.artifact!.id,
        turn: 1,
        deltas: [{ path: "lane.txt", before: null, after: "lane\n" }],
      });
    },
  };
}

const laneChange = (checkout: string): void =>
  writeFileSync(path.join(checkout, "lane.txt"), "lane\n");
/** The line at exit. */
const stays = (checkout: string): string =>
  `omega chat: work of a background lane (bg-1) is not merged and stays in ${checkout}.`;

/** A `git` in front of the real one on the PATH that first runs `script`. */
function gitThatFirst(script: string): void {
  const folder = scratch("git");
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(path.join(folder, "git"), `#!/bin/sh\n${script}\nexec ${real} "$@"\n`);
  chmodSync(path.join(folder, "git"), 0o755);
  vi.stubEnv("PATH", `${folder}${path.delimiter}${process.env.PATH ?? ""}`);
}

describe("a checkout that holds work of a person", () => {
  it("stays for a repository in it that was added and committed: only its own folder has its commits", async () => {
    const h = await lane();
    await settle(h.runtime);
    const nested = path.join(h.checkout, "sub");
    mkdirSync(nested);
    git(nested, "init", "--quiet");
    commitFile(nested);
    git(h.checkout, "add", "sub");
    git(h.checkout, "commit", "--quiet", "-m", "add sub");
    git(h.checkout, "branch", "merged");
    await h.runtime.shutdown();
    expect(h.kept()).toBe(true);
    expect(stderr).toContain(stays(h.checkout));
  });
});

describe("while a checkout is made or removed", () => {
  it.each(["exit", "merge", "cancel"] as const)(
    "a commit made after the last look at it keeps its branch, and one line says so (%s)",
    async (end) => {
      const running = end === "cancel" ? { step: () => new Promise<never>(() => {}) } : {};
      const h = await lane(running);
      if (end === "cancel")
        await vi.waitFor(() => expect(existsSync(path.join(h.checkout, "lane.txt"))).toBe(true));
      else await settle(h.runtime);
      const [real, once] = [
        execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(),
        path.join(scratch("signs"), "once"),
      ];
      const person = `${real} -C ${h.root} -c user.name=t -c user.email=t@example.invalid`;
      const commit = `${person} update-ref refs/heads/${h.branch} $(${person} commit-tree -m "my work" -p ${h.branch} ${h.branch}^{tree})`;
      gitThatFirst(
        `case "$*" in *"worktree prune"*) [ -e ${once} ] || { : > ${once}; ${commit}; };; esac`,
      );
      if (end === "cancel") await h.runtime.cancelBackgroundTask("bg-1", false);
      else await (end === "merge" ? h.merge() : h.runtime.shutdown());
      expect(existsSync(h.checkout)).toBe(false);
      expect(git(h.root, "log", "-1", "--format=%s", h.branch)).toBe("my work");
      // The branch stays after a merge whatever is on it. A closing chat has given the screen back.
      const [here, notHere] = end === "exit" ? [stderr, h.said()] : [h.said(), stderr];
      expect(here.match(/Kept the .*/gu)).toEqual(
        end === "merge"
          ? null
          : [
              `Kept the branch of bg-1: it has a commit that is in no other branch. To bring it into your workspace: git merge ${h.branch}`,
            ],
      );
      expect(notHere).not.toContain("Kept the");
    },
  );

  /** Sets what a new checkout runs. */
  const setUp = (root: string, setup: string): void => {
    trust(root);
    mkdirSync(path.join(root, ".omega"));
    writeFileSync(path.join(root, ".omega", "worktree.json"), JSON.stringify({ setup }));
  };

  it.each(["cancel", "shutdown", "exit"] as const)(
    "keeps and names a commit made while the checkout was still being set up, on %s",
    async (end) => {
      const root = repository();
      const [started, go] = ["started", "go"].map((name) => path.join(root, ".omega", name));
      setUp(root, `: > ${started}; while [ ! -e ${go} ]; do sleep 0.05; done`);
      const { runtime, stdout, durableTasks } = await createLaneFixture({
        provider: new ScriptedProvider([]),
        workspaceRoot: root,
        subagents: [CODER],
      });
      const starting = runtime.startBackgroundTask("coder change the file", false);
      await vi.waitFor(() => expect(existsSync(started!)).toBe(true), { timeout: 10_000 });
      const checkout = /^worktree (.*omega-chat-worktrees.*)$/mu.exec(
        git(root, "worktree", "list", "--porcelain"),
      )![1]!;
      temporary.push(checkout);
      commitFile(checkout);
      if (end === "exit") runtime.detachForExit(); // the way `/exit` does it
      const over =
        end === "cancel" ? runtime.cancelBackgroundTask("bg-1", false) : runtime.shutdown();
      writeFileSync(go!, "");
      await Promise.all([over, starting]);
      expect(readFileSync(path.join(checkout, "mine.txt"), "utf8")).toBe("an hour of work\n");
      expect((stdout.join("") + stderr).split(stays(checkout))).toHaveLength(2);
      expect(runtime.tasks[0]?.worktree?.path).toBe(checkout);
      expect((await durableTasks())[0]?.worktree?.path).toBe(checkout);
    },
  );

  it("says on which branch a commit is that was made in a checkout whose setup then fails", async () => {
    const root = repository();
    const person = "git -c user.name=t -c user.email=t@example.invalid";
    setUp(
      root,
      `echo mine > mine.txt; git add mine.txt; ${person} commit --quiet -m "my work"; exit 1`,
    );
    const { runtime, stdout } = await createLaneFixture({
      provider: new ScriptedProvider([]),
      workspaceRoot: root,
      subagents: [CODER],
    });
    await runtime.startBackgroundTask("coder change the file", false);
    await settle(runtime);
    const [, branch] = /a commit made in its checkout is on the branch ([^\s)]+)/u.exec(
      stdout.join(""),
    )!;
    expect(git(root, "log", "-1", "--format=%s", branch!)).toBe("my work");
  });
});

describe("the attempts that a best-of run does not pick", () => {
  it("keeps and names the checkout of one that holds a person's commit, and gives the others back", async () => {
    const root = repository();
    trust(root);
    const checkouts: { readonly path: string; readonly branch: string }[] = [];
    const works =
      (lines: number): ScriptStep =>
      (request) => {
        const attempt = checkouts.length + 1;
        const worktree = runtime.tasks.find((task) => task.bestOf?.attempt === attempt)!.worktree!;
        checkouts.push(worktree);
        temporary.push(worktree.path);
        writeFileSync(path.join(worktree.path, "a.txt"), "line\n".repeat(lines));
        // Before this attempt ends: the last one to end picks the winner, and the others give their checkouts back.
        if (attempt === 1) commitFile(worktree.path);
        return reply("finished")(request);
      };
    const { runtime, durableTasks } = await createLaneFixture({
      // The smallest change wins: the third attempt.
      provider: new ScriptedProvider([works(30), works(20), works(1)]),
      workspaceRoot: root,
      subagents: [CODER],
      verificationCommand: "true",
    });
    await runtime.startBackgroundTask("coder --tries 3 change the file", false);
    await vi.waitFor(() => expect(checkouts).toHaveLength(3), { timeout: 10_000 });
    const [mine, loser, winner] = checkouts;
    await settle(runtime);
    expect([mine, loser, winner].map((worktree) => existsSync(worktree!.path))).toEqual([
      true,
      false,
      true,
    ]);
    // The saved record knows it too: a later chat offers no checkout that is gone.
    const saved = (await durableTasks()).flatMap(({ worktree }) => worktree?.path ?? []);
    expect(saved.sort()).toEqual([mine!.path, winner!.path].sort());
    const id = runtime.tasks.find((task) => task.worktree?.path === mine!.path)!.id;
    await runtime.shutdown();
    expect(git(root, "log", "-1", "--format=%s", mine!.branch)).toBe("my work");
    expect(readFileSync(path.join(mine!.path, "mine.txt"), "utf8")).toBe("an hour of work\n");
    expect(stderr).toContain(mine!.path);
    expect(stderr).toContain(`(${id})`);
    expect(existsSync(winner!.path)).toBe(false);
  }, 60_000);
});
