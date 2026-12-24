/**
 * Members that write files at the same time cannot lose each other's work.
 *
 * With `maxConcurrentSubtasks` above 1 and a `workDirectory`, each subtask of a wave of two or more works in its own
 * copy of the work directory; after the wave each copy's changes are brought into the work directory. Two members
 * that changed one path differently are a conflict that names the path and both members, and the work directory
 * keeps the bytes it had when the wave started. The next wave sees the merged files. At a width of 1 every member
 * works in the work directory itself and no copy is made, as before.
 *
 * In a git repository each copy is the member's own detached worktree at the task's HEAD, holding the task
 * directory's files as they are; a member's commits are named, never carried over, and a branch it makes in the
 * repository the worktrees share is named too. A skip-named entry (`.git`, `node_modules`) a member makes in its copy
 * is named as not merged; tool caches are never copied, compared or merged; a file that holds its copy's own path is
 * not merged. Copies and worktrees are removed however the wave ends, except one that holds work found nowhere else.
 *
 * Each merge record says what its member's copy cost: the bytes of the files copied into it, and the time, read from
 * the run's clock, to make it and to merge it back. A run that makes no copy has no merge record, so none of these.
 *
 * When a conflict's versions were saved, the final answer says where, right after the conflicted paths: at the
 * default location (the operating system's temporary directory) it says the folder is temporary; in a folder the
 * host set, it names the folder only.
 *
 * The task's completion check is given each conflict the run recorded, with whether an integrating step (the plan's
 * integrating subtask, or `integrate`) itself wrote its path: true when that step rewrote it, false when it did not
 * or when no integrating step ran. A path held back under a conflicted path says whether that step wrote it, not its
 * parent. With no conflict, or at a width of 1, the check is given no conflicts at all.
 *
 * Fake executors and real temporary directories (and the `git` command); deferred promises and bounded event-loop
 * turns hold members open, no sleeps.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  createMockDecompositionProvider,
  getAbortedSocietyRunResult,
  runSociety,
  type SocietyCandidate,
  type SocietyRunResult,
  type SocietyRuntimeOptions,
} from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";

const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "agent-alpha", name: "Alpha", capabilities: "research gather information explore planning" },
  { id: "agent-beta", name: "Beta", capabilities: "implement write code build execute" },
  { id: "agent-gamma", name: "Gamma", capabilities: "test verify validate critic review" },
];

const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "implementer", description: "implement write code", required: true },
  { name: "critic", description: "test verify validate", required: true },
];

const TWO_PARTS = [
  { id: "subtask-1", objective: "Write the notes file", role: "explore", dependsOn: [], successCriterion: "the notes file exists" },
  { id: "subtask-2", objective: "Write the code file", role: "implement", dependsOn: [], successCriterion: "the code file exists" },
];

const TWO_PARTS_THEN_ONE = [
  ...TWO_PARTS,
  { id: "subtask-3", objective: "List what the first two parts wrote", role: "review", dependsOn: ["subtask-1", "subtask-2"], successCriterion: "the files are listed" },
];

/** What `SocietyRunResult.workDirectory` reports, as these tests read it. */
interface WorkDirectoryReportView {
  readonly path: string;
  readonly merges: readonly {
    readonly waveIndex: number;
    readonly subtaskId: string;
    readonly memberId: string;
    readonly merged: readonly { readonly path: string; readonly change: string }[];
    readonly conflicted: readonly string[];
  }[];
  readonly conflicts: readonly {
    readonly waveIndex: number;
    readonly path: string;
    readonly members: readonly { readonly memberId: string; readonly subtaskId: string; readonly change: string; readonly savedPath?: string }[];
  }[];
  readonly sequentialWaves: readonly { readonly waveIndex: number; readonly reason: string }[];
  readonly conflictsDirectory?: string;
}

const reportOf = (result: SocietyRunResult): WorkDirectoryReportView | undefined =>
  (result as unknown as { readonly workDirectory?: WorkDirectoryReportView }).workDirectory;

/** The directory a member's executor was handed (`context.workDirectory`), if any. */
const workDirectoryOf = (context: unknown): string | undefined => {
  const value = (context as { readonly workDirectory?: unknown }).workDirectory;
  return typeof value === "string" ? value : undefined;
};

const decisionTypes = (result: SocietyRunResult): string[] => result.trace.events
  .filter((event) => event.kind === "agent.society.decision")
  .map((event) => String((event.metadata as Record<string, unknown> | undefined)?.["type"] ?? ""));

/** One member's merge record, with the fields these tests read beyond the view above. */
interface MergeView {
  readonly subtaskId: string;
  readonly failed?: readonly { readonly path: string; readonly reason: string; readonly neverMerged?: true }[];
  readonly notMerged?: string;
  readonly keptCopy?: string;
  readonly commits?: readonly string[];
  readonly refs?: readonly { readonly ref: string; readonly change: string; readonly from?: string; readonly to?: string; readonly attribution: string }[];
  readonly copyBytes?: number;
  readonly copyMs?: number;
  readonly mergeMs?: number;
}
const mergeOf = (result: SocietyRunResult, subtaskId: string): MergeView | undefined =>
  (reportOf(result)?.merges as readonly MergeView[] | undefined)?.find((merge) => merge.subtaskId === subtaskId);

const finalAnswerOf = (result: SocietyRunResult): string =>
  String((result as unknown as { readonly finalAnswer?: unknown }).finalAnswer ?? "");

/** `git` in `cwd`, with a fixed identity, no hooks and no signing, and none of the caller's repository variables. */
const GIT_ENV = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY"].includes(key)));
function gitOutput(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=Society Test", "-c", "user.email=society-test@example.com",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
const git = (cwd: string, ...args: string[]): string => gitOutput(cwd, ...args).trim();
const worktreeCount = (repository: string): number =>
  git(repository, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length;

/** A few turns of the event loop: long enough for the pool to start every member it will start now. */
async function turns(count: number): Promise<void> {
  for (let index = 0; index < count; index++) await new Promise<void>((done) => setImmediate(done));
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** Opens once `count` members have arrived, so they are all in flight at the same time. */
function startGate(count: number): { readonly arrive: () => Promise<void> } {
  let arrived = 0;
  const open = deferred();
  return {
    arrive: () => {
      arrived += 1;
      if (arrived >= count) open.resolve();
      return open.promise;
    },
  };
}

const made: string[] = [];
function tempDirectory(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  made.push(path);
  return path;
}
afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

function options(plan: Parameters<typeof createMockDecompositionProvider>[0], extra: Readonly<Record<string, unknown>>): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(plan),
    checkQuotedCriteria: false,
    termination: { maxRounds: 10, maxMessages: 200, maxWallClockMs: 60_000, maxStallRounds: 3, perSubtaskMs: 15_000 },
    ...(extra as Partial<SocietyRuntimeOptions>),
  };
}

describe("members that write at the same time work in their own copies", () => {
  it("(a) each writes a different file: both files reach the work directory, and the two had different directories", async () => {
    const task = tempDirectory("soc-wd-task-");
    const copies = tempDirectory("soc-wd-copies-");
    writeFileSync(join(task, "seed.txt"), "seed");
    writeFileSync(join(task, "old.txt"), "to be deleted");
    const gate = startGate(2);
    const dirs = new Map<string, string | undefined>();
    const sawSeed = new Map<string, boolean>();

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-a" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      workerExecutor: async (input: { readonly subtaskId: string; readonly assignee: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        dirs.set(input.subtaskId, dir);
        await gate.arrive();
        if (dir === undefined) return `no work directory for ${input.subtaskId}`;
        sawSeed.set(input.subtaskId, existsSync(join(dir, "seed.txt")) && readFileSync(join(dir, "seed.txt"), "utf8") === "seed");
        writeFileSync(join(dir, `${input.subtaskId}.txt`), `by ${input.assignee}`);
        if (input.subtaskId === "subtask-2") unlinkSync(join(dir, "old.txt"));
        return `wrote ${input.subtaskId}.txt`;
      },
    }));

    const owners = Object.fromEntries((result.subtaskExecution ?? []).map((row) => [row.subtaskId, row.assignee]));
    // Both files are in the work directory, the deletion too, and nothing else changed.
    expect(readFileSync(join(task, "subtask-1.txt"), "utf8")).toBe(`by ${owners["subtask-1"]}`);
    expect(readFileSync(join(task, "subtask-2.txt"), "utf8")).toBe(`by ${owners["subtask-2"]}`);
    expect(existsSync(join(task, "old.txt"))).toBe(false);
    expect(readdirSync(task).sort()).toEqual(["seed.txt", "subtask-1.txt", "subtask-2.txt"]);
    // The two members were given two different directories, neither of them the work directory itself.
    const one = dirs.get("subtask-1");
    const two = dirs.get("subtask-2");
    expect(one).toBeDefined();
    expect(two).toBeDefined();
    expect(one).not.toBe(two);
    expect(one).not.toBe(task);
    expect(two).not.toBe(task);
    // Each copy started as the work directory, and is gone once merged.
    expect(Object.fromEntries(sawSeed)).toEqual({ "subtask-1": true, "subtask-2": true });
    expect(readdirSync(copies)).toEqual([]);
    expect(result.status).toBe("completed");
    // A merge record per member, and one trace event each.
    const report = reportOf(result);
    expect(report?.conflicts).toEqual([]);
    expect(report?.merges.map((merge) => [merge.waveIndex, merge.subtaskId, merge.memberId, merge.merged, merge.conflicted])).toEqual([
      [0, "subtask-1", owners["subtask-1"], [{ path: "subtask-1.txt", change: "added" }], []],
      [0, "subtask-2", owners["subtask-2"], [{ path: "old.txt", change: "deleted" }, { path: "subtask-2.txt", change: "added" }], []],
    ]);
    expect(decisionTypes(result).filter((type) => type === "society-work-directory-merge")).toHaveLength(2);
  }, 60_000);

  it("(b) both write one path with different content: a conflict names the path and both members, nothing is overwritten", async () => {
    const task = tempDirectory("soc-wd-task-");
    const copies = tempDirectory("soc-wd-copies-");
    writeFileSync(join(task, "shared.txt"), "original");
    const gate = startGate(2);

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-b" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        await gate.arrive();
        if (dir === undefined) return `no work directory for ${input.subtaskId}`;
        writeFileSync(join(dir, "shared.txt"), `version of ${input.subtaskId}`);
        writeFileSync(join(dir, `${input.subtaskId}.txt`), "own file");
        return `changed shared.txt in ${input.subtaskId}`;
      },
    }));

    const owners = Object.fromEntries((result.subtaskExecution ?? []).map((row) => [row.subtaskId, row.assignee]));
    // Never a silent overwrite: the work directory keeps the bytes it had when the wave started.
    expect(readFileSync(join(task, "shared.txt"), "utf8")).toBe("original");
    // The paths only one member changed are still merged.
    expect(readFileSync(join(task, "subtask-1.txt"), "utf8")).toBe("own file");
    expect(readFileSync(join(task, "subtask-2.txt"), "utf8")).toBe("own file");
    const report = reportOf(result);
    expect(report?.conflicts).toHaveLength(1);
    const conflict = report!.conflicts[0]!;
    expect(conflict.path).toBe("shared.txt");
    expect(conflict.waveIndex).toBe(0);
    expect(conflict.members.map((member) => [member.memberId, member.subtaskId, member.change])).toEqual([
      [owners["subtask-1"], "subtask-1", "changed"],
      [owners["subtask-2"], "subtask-2", "changed"],
    ]);
    // Each member's version is kept where a reader can find it, in a folder named for the wave's index (from 0).
    for (const member of conflict.members) {
      expect(member.savedPath).toBeDefined();
      expect(readFileSync(member.savedPath!, "utf8")).toBe(`version of ${member.subtaskId}`);
      expect(member.savedPath!.split(/[\\/]/)).toContain("wave-0");
    }
    expect(report?.merges.map((merge) => merge.conflicted)).toEqual([["shared.txt"], ["shared.txt"]]);
    // A run whose members' work could not all be merged is not completed.
    expect(result.status).not.toBe("completed");
  }, 60_000);

  it("(c) a member of the next wave sees the merged files", async () => {
    const task = tempDirectory("soc-wd-task-");
    const copies = tempDirectory("soc-wd-copies-");
    writeFileSync(join(task, "seed.txt"), "seed");
    const gate = startGate(2);
    let listed: string[] | undefined;

    const result = await runSociety("Write two files, then list them", CANDIDATES, { societyId: "wd-c" }, options(TWO_PARTS_THEN_ONE, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        if (input.subtaskId === "subtask-3") {
          listed = dir === undefined ? [] : readdirSync(dir).sort();
          return `listed ${listed.join(", ")}`;
        }
        await gate.arrive();
        if (dir === undefined) return `no work directory for ${input.subtaskId}`;
        writeFileSync(join(dir, input.subtaskId === "subtask-1" ? "a.txt" : "b.txt"), input.subtaskId);
        return `wrote a file in ${input.subtaskId}`;
      },
    }));

    expect(listed).toEqual(["a.txt", "b.txt", "seed.txt"]);
    expect(result.subtaskExecution?.map((row) => row.state)).toEqual(["done", "done", "done"]);
    expect(reportOf(result)?.conflicts).toEqual([]);
  }, 60_000);

  it("(d) width 1 behaves as today: every member works in the work directory itself and no copy is made", async () => {
    const task = tempDirectory("soc-wd-task-");
    const copies = tempDirectory("soc-wd-copies-");
    writeFileSync(join(task, "shared.txt"), "original");
    const dirs: (string | undefined)[] = [];

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-d" }, options(TWO_PARTS, {
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        dirs.push(dir);
        if (dir !== undefined) writeFileSync(join(dir, "shared.txt"), `version of ${input.subtaskId}`);
        return `wrote in ${input.subtaskId}`;
      },
    }));

    expect(dirs).toEqual([task, task]);
    // One shared directory, one member after the other: the last writer's bytes are there, as before.
    expect(readFileSync(join(task, "shared.txt"), "utf8")).toBe("version of subtask-2");
    expect(readdirSync(copies)).toEqual([]);
    const report = reportOf(result);
    expect(report?.path).toBe(task);
    expect(report?.merges).toEqual([]);
    expect(report?.conflicts).toEqual([]);
    expect(report?.sequentialWaves).toEqual([]);
    expect(decisionTypes(result).some((type) => type.startsWith("society-work-directory"))).toBe(false);
    expect(result.status).toBe("completed");
  }, 60_000);
});

describe("what a copy holds and when there is none", () => {
  it("a skipped directory is linked into each copy, never copied or merged", async () => {
    const task = tempDirectory("soc-wd-task-");
    const copies = tempDirectory("soc-wd-copies-");
    mkdirSync(join(task, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(task, "node_modules", "pkg", "index.js"), "module.exports = 1;");
    writeFileSync(join(task, "main.js"), "require('pkg');");
    const gate = startGate(2);
    const linked = new Map<string, boolean>();
    const readable = new Map<string, boolean>();

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-skip" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        await gate.arrive();
        if (dir === undefined) return `no work directory for ${input.subtaskId}`;
        linked.set(input.subtaskId, lstatSync(join(dir, "node_modules")).isSymbolicLink());
        readable.set(input.subtaskId, readFileSync(join(dir, "node_modules", "pkg", "index.js"), "utf8") === "module.exports = 1;");
        writeFileSync(join(dir, `${input.subtaskId}.txt`), "x");
        return `checked node_modules in ${input.subtaskId}`;
      },
    }));

    expect(Object.fromEntries(linked)).toEqual({ "subtask-1": true, "subtask-2": true });
    expect(Object.fromEntries(readable)).toEqual({ "subtask-1": true, "subtask-2": true });
    // The work directory's own node_modules is untouched, and no merge record names a path under it.
    expect(lstatSync(join(task, "node_modules")).isDirectory()).toBe(true);
    const merged = (reportOf(result)?.merges ?? []).flatMap((merge) => merge.merged.map((change) => change.path));
    expect(merged.sort()).toEqual(["subtask-1.txt", "subtask-2.txt"]);
  }, 60_000);

  it("a work directory over the copy limit: the wave runs one member at a time in it, and the result says why", async () => {
    const task = tempDirectory("soc-wd-task-");
    const copies = tempDirectory("soc-wd-copies-");
    writeFileSync(join(task, "one.txt"), "1");
    writeFileSync(join(task, "two.txt"), "2");
    let inFlight = 0;
    let mostInFlight = 0;
    const dirs: (string | undefined)[] = [];
    const secondStarted = deferred();

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-limit" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies, maxFiles: 1 },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        inFlight += 1;
        mostInFlight = Math.max(mostInFlight, inFlight);
        if (inFlight >= 2) secondStarted.resolve();
        dirs.push(workDirectoryOf(input.context));
        // Hold this member until a second one has started, or for a bounded number of turns: an overlap would show.
        await Promise.race([secondStarted.promise, turns(50)]);
        inFlight -= 1;
        return `worked in ${input.subtaskId}`;
      },
    }));

    expect(dirs).toEqual([task, task]);
    expect(mostInFlight).toBe(1);
    expect(readdirSync(copies)).toEqual([]);
    const sequential = reportOf(result)?.sequentialWaves ?? [];
    expect(sequential).toHaveLength(1);
    expect(sequential[0]?.waveIndex).toBe(0);
    expect(sequential[0]?.reason).toMatch(/maxFiles/);
    expect(decisionTypes(result)).toContain("society-work-directory-sequential");
  }, 60_000);
});

describe("what a member makes that is not merged", () => {
  it("a member that makes node_modules where the work directory has none: a failed path named for it, which does not keep the run from completed", async () => {
    const task = tempDirectory("soc-wd-task-");
    const copies = tempDirectory("soc-wd-copies-");
    writeFileSync(join(task, "main.js"), "require('pkg');");
    const gate = startGate(2);

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-made-skip" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        await gate.arrive();
        if (dir === undefined) return `no work directory for ${input.subtaskId}`;
        if (input.subtaskId === "subtask-1") {
          mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
          writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "module.exports = 2;");
        }
        writeFileSync(join(dir, `${input.subtaskId}.txt`), "x");
        return `worked in ${input.subtaskId}`;
      },
    }));

    const failed = mergeOf(result, "subtask-1")?.failed ?? [];
    expect(failed.map((failure) => failure.path)).toEqual(["node_modules"]);
    expect(failed[0]?.reason).toMatch(/node_modules/);
    expect(failed[0]?.reason).toMatch(/never merged/);
    expect(mergeOf(result, "subtask-2")?.failed).toBeUndefined();
    expect(existsSync(join(task, "node_modules"))).toBe(false);
    // The member's other change is still merged; the run says what was not.
    expect(readFileSync(join(task, "subtask-1.txt"), "utf8")).toBe("x");
    expect(failed[0]).toMatchObject({ neverMerged: true });
    expect(result.status).toBe("completed");
    expect(finalAnswerOf(result)).toContain("node_modules");
  }, 60_000);

  it("a member that replaces its linked node_modules with a real directory: a failed path that is never merged, and the work directory's own is untouched", async () => {
    const task = tempDirectory("soc-wd-task-");
    const copies = tempDirectory("soc-wd-copies-");
    mkdirSync(join(task, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(task, "node_modules", "pkg", "index.js"), "module.exports = 1;");
    const gate = startGate(2);

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-replaced-skip" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        await gate.arrive();
        if (dir === undefined) return `no work directory for ${input.subtaskId}`;
        if (input.subtaskId === "subtask-2") {
          unlinkSync(join(dir, "node_modules"));
          mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
          writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "module.exports = 2;");
        }
        return `worked in ${input.subtaskId}`;
      },
    }));

    expect((mergeOf(result, "subtask-2")?.failed ?? []).map((failure) => failure.path)).toEqual(["node_modules"]);
    expect(readFileSync(join(task, "node_modules", "pkg", "index.js"), "utf8")).toBe("module.exports = 1;");
    expect(result.status).toBe("completed");
  }, 60_000);

  it("tool caches are never copied, compared or merged: two members write different bytes to __pycache__/m.pyc and the run stays completed", async () => {
    const task = tempDirectory("soc-wd-task-");
    const copies = tempDirectory("soc-wd-copies-");
    writeFileSync(join(task, "m.py"), "X = 1\n");
    mkdirSync(join(task, "__pycache__"));
    writeFileSync(join(task, "__pycache__", "old.pyc"), "the task's own cache");
    const gate = startGate(2);
    const cacheCopied = new Map<string, boolean>();

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-caches" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        await gate.arrive();
        if (dir === undefined) return `no work directory for ${input.subtaskId}`;
        cacheCopied.set(input.subtaskId, existsSync(join(dir, "__pycache__")));
        mkdirSync(join(dir, "__pycache__"), { recursive: true });
        writeFileSync(join(dir, "__pycache__", "m.pyc"), `bytecode compiled in ${input.subtaskId}`);
        mkdirSync(join(dir, ".pytest_cache"), { recursive: true });
        writeFileSync(join(dir, ".pytest_cache", "lastfailed"), input.subtaskId);
        writeFileSync(join(dir, `${input.subtaskId}.txt`), "x");
        return `ran the tests in ${input.subtaskId}`;
      },
    }));

    expect(Object.fromEntries(cacheCopied)).toEqual({ "subtask-1": false, "subtask-2": false });
    expect(reportOf(result)?.conflicts).toEqual([]);
    expect(existsSync(join(task, "__pycache__", "m.pyc"))).toBe(false);
    expect(existsSync(join(task, ".pytest_cache"))).toBe(false);
    expect(readFileSync(join(task, "__pycache__", "old.pyc"), "utf8")).toBe("the task's own cache");
    const merged = (reportOf(result)?.merges ?? []).flatMap((merge) => merge.merged.map((change) => change.path));
    expect(merged.sort()).toEqual(["subtask-1.txt", "subtask-2.txt"]);
    expect(result.status).toBe("completed");
  }, 60_000);

  it("a merged file that holds its copy's own path is a failed path named for its member, and the run is not completed", async () => {
    const task = tempDirectory("soc-wd-task-");
    const copies = tempDirectory("soc-wd-copies-");
    const gate = startGate(2);

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-own-path" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        await gate.arrive();
        if (dir === undefined) return `no work directory for ${input.subtaskId}`;
        if (input.subtaskId === "subtask-1") writeFileSync(join(dir, "venv.cfg"), `home = ${join(dir, "venv", "bin")}\n`);
        else writeFileSync(join(dir, "notes.txt"), "plain notes");
        return `worked in ${input.subtaskId}`;
      },
    }));

    const failed = mergeOf(result, "subtask-1")?.failed ?? [];
    expect(failed.map((failure) => failure.path)).toEqual(["venv.cfg"]);
    expect(failed[0]?.reason).toMatch(/path of the member's copy/);
    expect(existsSync(join(task, "venv.cfg"))).toBe(false);
    expect(readFileSync(join(task, "notes.txt"), "utf8")).toBe("plain notes");
    expect(result.status).not.toBe("completed");
    expect(finalAnswerOf(result)).toContain("venv.cfg");
  }, 60_000);

  it("a conflict on a path holds back the paths under it", async () => {
    const task = tempDirectory("soc-wd-task-");
    const copies = tempDirectory("soc-wd-copies-");
    const gate = startGate(2);

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-ancestor" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        await gate.arrive();
        if (dir === undefined) return `no work directory for ${input.subtaskId}`;
        if (input.subtaskId === "subtask-1") {
          writeFileSync(join(dir, "docs"), "docs as one file");
        } else {
          mkdirSync(join(dir, "docs"));
          writeFileSync(join(dir, "docs", "guide.md"), "# Guide");
        }
        return `worked in ${input.subtaskId}`;
      },
    }));

    // Neither member's docs reaches the work directory: not the file, and not the directory with the guide in it.
    expect(existsSync(join(task, "docs"))).toBe(false);
    const paths = (reportOf(result)?.conflicts ?? []).map((conflict) => conflict.path);
    expect(paths).toContain("docs");
    expect(paths).toContain("docs/guide.md");
    expect(result.status).not.toBe("completed");
  }, 60_000);
});

describe("copies in a git repository", () => {
  it("each member gets its own worktree at HEAD holding the task directory's files; a member's commit is named, not carried over", async () => {
    const task = tempDirectory("soc-wd-git-");
    const copies = tempDirectory("soc-wd-copies-");
    git(task, "init", "-q");
    writeFileSync(join(task, "a.txt"), "committed");
    git(task, "add", "a.txt");
    git(task, "commit", "-q", "-m", "first");
    const head = git(task, "rev-parse", "HEAD");
    // The task directory as the wave finds it: an edit not committed, and a file not added.
    writeFileSync(join(task, "a.txt"), "edited, not committed");
    writeFileSync(join(task, "untracked.txt"), "not added");
    const gate = startGate(2);
    const seen = new Map<string, { gitIsFile: boolean; top: string; dir: string; head: string; edited: string; status: string[] }>();

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-git" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        await gate.arrive();
        if (dir === undefined) return `no work directory for ${input.subtaskId}`;
        seen.set(input.subtaskId, {
          gitIsFile: lstatSync(join(dir, ".git")).isFile(),
          top: realpathSync(git(dir, "rev-parse", "--show-toplevel")),
          dir: realpathSync(dir),
          head: git(dir, "rev-parse", "HEAD"),
          edited: readFileSync(join(dir, "a.txt"), "utf8"),
          status: gitOutput(dir, "status", "--porcelain").split("\n").filter((line) => line.length > 0).sort(),
        });
        writeFileSync(join(dir, `${input.subtaskId}.txt`), input.subtaskId);
        if (input.subtaskId === "subtask-1") {
          git(dir, "add", "subtask-1.txt");
          git(dir, "commit", "-q", "-m", "a member's own commit");
        }
        return `wrote ${input.subtaskId}.txt`;
      },
    }));

    for (const subtaskId of ["subtask-1", "subtask-2"]) {
      const copy = seen.get(subtaskId);
      expect(copy?.gitIsFile).toBe(true);
      expect(copy?.top).toBe(copy?.dir);
      expect(copy?.head).toBe(head);
      expect(copy?.edited).toBe("edited, not committed");
      expect(copy?.status).toEqual([" M a.txt", "?? untracked.txt"]);
    }
    expect(seen.get("subtask-1")?.dir).not.toBe(seen.get("subtask-2")?.dir);
    // Only file changes are merged; the task directory's own edit, file and HEAD are as they were.
    expect(readFileSync(join(task, "subtask-1.txt"), "utf8")).toBe("subtask-1");
    expect(readFileSync(join(task, "subtask-2.txt"), "utf8")).toBe("subtask-2");
    expect(readFileSync(join(task, "a.txt"), "utf8")).toBe("edited, not committed");
    expect(readFileSync(join(task, "untracked.txt"), "utf8")).toBe("not added");
    expect(git(task, "rev-parse", "HEAD")).toBe(head);
    // The member's commit is named on its merge record and not carried over.
    expect(mergeOf(result, "subtask-1")?.commits).toHaveLength(1);
    expect(mergeOf(result, "subtask-1")?.commits?.[0]).toMatch(/^[0-9a-f]{40,64}$/);
    expect(mergeOf(result, "subtask-2")?.commits).toBeUndefined();
    // A commit on the detached HEAD the member was given makes or moves no shared ref.
    expect(mergeOf(result, "subtask-1")?.refs).toBeUndefined();
    expect(mergeOf(result, "subtask-2")?.refs).toBeUndefined();
    // The worktrees and the copies are gone.
    expect(worktreeCount(task)).toBe(1);
    expect(readdirSync(copies)).toEqual([]);
    expect(result.status).toBe("completed");
  }, 60_000);

  it("a branch a member makes in its worktree is made in the shared repository: its merge record names it", async () => {
    const task = tempDirectory("soc-wd-git-");
    const copies = tempDirectory("soc-wd-copies-");
    git(task, "init", "-q");
    writeFileSync(join(task, "a.txt"), "committed");
    git(task, "add", "a.txt");
    git(task, "commit", "-q", "-m", "first");
    const gate = startGate(2);

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-git-branch" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        await gate.arrive();
        if (dir === undefined) return `no work directory for ${input.subtaskId}`;
        writeFileSync(join(dir, `${input.subtaskId}.txt`), input.subtaskId);
        if (input.subtaskId === "subtask-1") {
          git(dir, "checkout", "-q", "-b", "member-fix");
          git(dir, "add", "subtask-1.txt");
          git(dir, "commit", "-q", "-m", "a member's commit on a branch of its own");
        }
        return `wrote ${input.subtaskId}.txt`;
      },
    }));

    // Worktrees share the repository's refs: the branch outlives the member's worktree.
    const branchHead = git(task, "rev-parse", "refs/heads/member-fix");
    expect(mergeOf(result, "subtask-1")?.commits).toEqual([branchHead]);
    // The member that made the branch has it named on its merge record and in its trace event; the other has none.
    expect(mergeOf(result, "subtask-1")?.refs).toEqual([
      { ref: "refs/heads/member-fix", change: "created", to: branchHead, attribution: "checked-out" },
    ]);
    expect(mergeOf(result, "subtask-2")?.refs).toBeUndefined();
    const mergeEvent = result.trace.events
      .filter((event) => event.kind === "agent.society.decision")
      .map((event) => (event.metadata ?? {}) as Record<string, unknown>)
      .find((metadata) => metadata["type"] === "society-work-directory-merge" && metadata["subtaskId"] === "subtask-1");
    expect(mergeEvent?.["refs"]).toEqual(["refs/heads/member-fix"]);
    // Naming the branch is a record, not a failure: both files are merged and the run is completed.
    expect(readFileSync(join(task, "subtask-1.txt"), "utf8")).toBe("subtask-1");
    expect(readFileSync(join(task, "subtask-2.txt"), "utf8")).toBe("subtask-2");
    expect(worktreeCount(task)).toBe(1);
    expect(readdirSync(copies)).toEqual([]);
    expect(result.status).toBe("completed");
  }, 60_000);

  it("a repository with no commit has no HEAD for a worktree: the wave runs one member at a time, and the result says why", async () => {
    const task = tempDirectory("soc-wd-git-");
    const copies = tempDirectory("soc-wd-copies-");
    git(task, "init", "-q");
    writeFileSync(join(task, "one.txt"), "1");
    const dirs: (string | undefined)[] = [];

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-git-unborn" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        dirs.push(workDirectoryOf(input.context));
        return `worked in ${input.subtaskId}`;
      },
    }));

    expect(dirs).toEqual([task, task]);
    const sequential = reportOf(result)?.sequentialWaves ?? [];
    expect(sequential).toHaveLength(1);
    expect(sequential[0]?.reason).toMatch(/worktree/);
    expect(readdirSync(copies)).toEqual([]);
    expect(worktreeCount(task)).toBe(1);
  }, 60_000);

  it("a directory that is not a repository: the copies hold no .git", async () => {
    const task = tempDirectory("soc-wd-task-");
    const copies = tempDirectory("soc-wd-copies-");
    writeFileSync(join(task, "one.txt"), "1");
    const gate = startGate(2);
    const hasGit = new Map<string, boolean>();

    await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-no-repo" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        await gate.arrive();
        if (dir !== undefined) hasGit.set(input.subtaskId, existsSync(join(dir, ".git")));
        return `worked in ${input.subtaskId}`;
      },
    }));

    expect(Object.fromEntries(hasGit)).toEqual({ "subtask-1": false, "subtask-2": false });
  }, 60_000);
});

describe("however the wave ends, nothing is lost and nothing is left behind", () => {
  it("the conflict record and the kept bytes are the same whichever member finishes first", async () => {
    const records: unknown[] = [];
    const finishOrders: string[][] = [];
    for (const order of [["subtask-1", "subtask-2"], ["subtask-2", "subtask-1"]]) {
      const task = tempDirectory("soc-wd-task-");
      const copies = tempDirectory("soc-wd-copies-");
      writeFileSync(join(task, "shared.txt"), "original");
      const release = new Map(order.map((subtaskId) => [subtaskId, deferred()]));
      let arrived = 0;
      const finished: string[] = [];

      const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: `wd-order-${order[0]}` }, options(TWO_PARTS, {
        maxConcurrentSubtasks: 2,
        workDirectory: task,
        memberWorkDirectories: { parentDirectory: copies },
        workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
          const dir = workDirectoryOf(input.context);
          if (dir !== undefined) writeFileSync(join(dir, "shared.txt"), `version of ${input.subtaskId}`);
          arrived += 1;
          // Once both are in flight, the first of `order` is let go; the second goes when the first has finished.
          if (arrived === 2) release.get(order[0]!)!.resolve();
          await release.get(input.subtaskId)!.promise;
          finished.push(input.subtaskId);
          if (input.subtaskId === order[0]) release.get(order[1]!)!.resolve();
          return `changed shared.txt in ${input.subtaskId}`;
        },
      }));

      finishOrders.push(finished);
      expect(readFileSync(join(task, "shared.txt"), "utf8")).toBe("original");
      records.push((reportOf(result)?.conflicts ?? []).map((conflict) => ({
        waveIndex: conflict.waveIndex,
        path: conflict.path,
        members: conflict.members.map((member) => [member.memberId, member.subtaskId, member.change]),
      })));
      // The members' copies are gone. Only the folder of saved versions stays: core keeps it for the host to read and remove.
      const kept = (result as unknown as { readonly workDirectory?: { readonly conflictsDirectory?: string } }).workDirectory?.conflictsDirectory;
      expect(kept).toBeDefined();
      expect(readdirSync(copies)).toEqual([basename(kept ?? "")]);
    }
    expect(finishOrders).toEqual([["subtask-1", "subtask-2"], ["subtask-2", "subtask-1"]]);
    expect(records[1]).toEqual(records[0]);
    expect((records[0] as readonly unknown[]).length).toBe(1);
  }, 60_000);

  it("an abort while both members hold copies: runSociety rejects, and the copies and worktrees are gone", async () => {
    const task = tempDirectory("soc-wd-git-");
    const copies = tempDirectory("soc-wd-copies-");
    git(task, "init", "-q");
    writeFileSync(join(task, "a.txt"), "committed");
    git(task, "add", "a.txt");
    git(task, "commit", "-q", "-m", "first");
    const controller = new AbortController();
    let arrived = 0;
    const dirs = new Map<string, string | undefined>();
    let copiesBeforeAbort: string[] = [];

    const error = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-abort" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      signal: controller.signal,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown; readonly signal?: AbortSignal }) => {
        const dir = workDirectoryOf(input.context);
        dirs.set(input.subtaskId, dir);
        if (dir !== undefined) writeFileSync(join(dir, `${input.subtaskId}.txt`), "partial");
        arrived += 1;
        if (arrived === 2) {
          // Both members are in flight: what the copies directory holds now.
          copiesBeforeAbort = readdirSync(copies).sort();
          controller.abort();
        }
        return new Promise<string>((_resolve, reject) => {
          if (input.signal?.aborted === true) reject(new Error("aborted"));
          input.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    })).then(() => undefined, (reason: unknown) => reason);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("AbortError");
    // The two members were in flight at the same time, each in its own copy, neither of them the task directory.
    const one = dirs.get("subtask-1");
    const two = dirs.get("subtask-2");
    expect([...dirs.keys()].sort()).toEqual(["subtask-1", "subtask-2"]);
    expect(one).toBeDefined();
    expect(two).toBeDefined();
    expect(one).not.toBe(two);
    expect(one).not.toBe(task);
    expect(two).not.toBe(task);
    // The copies directory held both copies before the abort, and holds nothing after it.
    expect(copiesBeforeAbort).toEqual([basename(one ?? ""), basename(two ?? "")].sort());
    expect(readdirSync(copies)).toEqual([]);
    expect(worktreeCount(task)).toBe(1);
    const report = getAbortedSocietyRunResult(error, "wd-abort")?.workDirectory;
    expect(report?.path).toBe(task);
    expect(report?.sequentialWaves).toEqual([]);
    // What each member wrote before the abort was merged, not lost.
    expect(report?.merges.map((merge) => [merge.subtaskId, merge.merged.map((change) => change.path)])).toEqual([
      ["subtask-1", ["subtask-1.txt"]],
      ["subtask-2", ["subtask-2.txt"]],
    ]);
  }, 60_000);

  it("a member executor that throws: its copy is removed, and the other member's work is merged", async () => {
    const task = tempDirectory("soc-wd-task-");
    const copies = tempDirectory("soc-wd-copies-");
    const gate = startGate(2);
    const dirs = new Map<string, string | undefined>();

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-throws" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        dirs.set(input.subtaskId, dir);
        await gate.arrive();
        if (dir === undefined) return `no work directory for ${input.subtaskId}`;
        if (input.subtaskId === "subtask-1") throw new Error("member crashed");
        writeFileSync(join(dir, "subtask-2.txt"), "the other member's work");
        return "wrote subtask-2.txt";
      },
    }));

    expect(readdirSync(copies)).toEqual([]);
    expect(readFileSync(join(task, "subtask-2.txt"), "utf8")).toBe("the other member's work");
    expect(result.subtaskExecution?.find((row) => row.subtaskId === "subtask-1")?.state).toBe("failed");
    expect(result.status).not.toBe("completed");
    // Both members worked in their own copies, neither of them the task directory.
    expect([...dirs.keys()].sort()).toEqual(["subtask-1", "subtask-2"]);
    expect(dirs.get("subtask-1")).toBeDefined();
    expect(dirs.get("subtask-2")).toBeDefined();
    expect(dirs.get("subtask-1")).not.toBe(dirs.get("subtask-2"));
    expect(dirs.get("subtask-1")).not.toBe(task);
    expect(dirs.get("subtask-2")).not.toBe(task);
    const report = reportOf(result);
    expect(report?.sequentialWaves).toEqual([]);
    // The member that threw wrote nothing; the other member's file was merged.
    expect(report?.merges.map((merge) => [merge.subtaskId, merge.merged.map((change) => change.path)])).toEqual([
      ["subtask-1", []],
      ["subtask-2", ["subtask-2.txt"]],
    ]);
  }, 60_000);
});

describe("what each member's copy cost", () => {
  /** Matches any of the three cost fields anywhere in a serialized report. */
  const COST_FIELD = /"(?:copyBytes|copyMs|mergeMs)"/;

  it("a wave of two members writing different files: each merge record has the bytes copied into its copy, and the time to make it and to merge it back", async () => {
    const task = tempDirectory("soc-wd-task-");
    const copies = tempDirectory("soc-wd-copies-");
    // What each copy is filled with: three regular files, one of them nested.
    const files: Readonly<Record<string, string>> = {
      "seed.txt": "seed",
      "src/lib/util.ts": "export const one = 1;\n",
      "data.bin": "x".repeat(4096),
    };
    mkdirSync(join(task, "src", "lib"), { recursive: true });
    for (const [path, text] of Object.entries(files)) writeFileSync(join(task, ...path.split("/")), text);
    const copiedBytes = Object.values(files).reduce((sum, text) => sum + Buffer.byteLength(text), 0);
    // Not counted: the skipped node_modules (linked into each copy), a tool cache (never copied), a symbolic link.
    mkdirSync(join(task, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(task, "node_modules", "pkg", "index.js"), "module.exports = 1;\n".repeat(50));
    mkdirSync(join(task, "__pycache__"));
    writeFileSync(join(task, "__pycache__", "util.cpython-311.pyc"), "bytecode".repeat(100));
    symlinkSync("seed.txt", join(task, "seed-link.txt"));
    const gate = startGate(2);
    // The run's clock moves 1 ms on every reading, so a span read from it is a whole number of at least 1.
    let tick = 1_700_000_000_000;

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-cost" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      clock: () => (tick += 1),
      workerExecutor: async (input: { readonly subtaskId: string; readonly assignee: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        await gate.arrive();
        if (dir === undefined) return `no work directory for ${input.subtaskId}`;
        writeFileSync(join(dir, `${input.subtaskId}.txt`), `by ${input.assignee}`);
        return `wrote ${input.subtaskId}.txt`;
      },
    }));

    // The wave used copies, and what was merged is as before.
    const report = reportOf(result);
    expect(report?.sequentialWaves).toEqual([]);
    expect(report?.merges.map((merge) => [merge.waveIndex, merge.subtaskId, merge.merged.map((change) => change.path)])).toEqual([
      [0, "subtask-1", ["subtask-1.txt"]],
      [0, "subtask-2", ["subtask-2.txt"]],
    ]);
    expect(readdirSync(copies)).toEqual([]);
    expect(result.status).toBe("completed");
    for (const subtaskId of ["subtask-1", "subtask-2"]) {
      const merge = mergeOf(result, subtaskId);
      // The bytes of the regular files copied into this member's copy, and nothing linked, skipped or ignored.
      expect(merge?.copyBytes).toBe(copiedBytes);
      expect(copiedBytes).toBeGreaterThan(0);
      // The time to make the copy and to merge it back, in milliseconds of the run's clock.
      for (const ms of [merge?.copyMs, merge?.mergeMs]) {
        expect(typeof ms).toBe("number");
        expect(Number.isInteger(ms)).toBe(true);
        expect(ms).toBeGreaterThanOrEqual(1);
      }
    }
  }, 60_000);

  it("a run at width 1 makes no copy: it has no merge record, so none of copyBytes, copyMs or mergeMs", async () => {
    const task = tempDirectory("soc-wd-task-");
    const copies = tempDirectory("soc-wd-copies-");
    writeFileSync(join(task, "seed.txt"), "seed");
    const dirs: (string | undefined)[] = [];

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-cost-width-1" }, options(TWO_PARTS, {
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        dirs.push(dir);
        if (dir !== undefined) writeFileSync(join(dir, `${input.subtaskId}.txt`), "x");
        return `wrote ${input.subtaskId}.txt`;
      },
    }));

    expect(dirs).toEqual([task, task]);
    expect(readFileSync(join(task, "subtask-1.txt"), "utf8")).toBe("x");
    const report = reportOf(result);
    expect(report).toBeDefined();
    expect(report?.merges).toEqual([]);
    expect(report?.sequentialWaves).toEqual([]);
    expect(JSON.stringify(report ?? {})).not.toMatch(COST_FIELD);
  }, 60_000);

  it("a wave over the copy limit runs one member at a time in the work directory: no copy, so none of the three", async () => {
    const task = tempDirectory("soc-wd-task-");
    const copies = tempDirectory("soc-wd-copies-");
    writeFileSync(join(task, "one.txt"), "1");
    writeFileSync(join(task, "two.txt"), "2");
    const dirs: (string | undefined)[] = [];

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-cost-limit" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies, maxFiles: 1 },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        dirs.push(workDirectoryOf(input.context));
        return `worked in ${input.subtaskId}`;
      },
    }));

    expect(dirs).toEqual([task, task]);
    const report = reportOf(result);
    expect(report).toBeDefined();
    expect(report?.sequentialWaves.map((wave) => wave.waveIndex)).toEqual([0]);
    expect(report?.merges).toEqual([]);
    expect(JSON.stringify(report ?? {})).not.toMatch(COST_FIELD);
    expect(readdirSync(copies)).toEqual([]);
  }, 60_000);

  it("a copy left unmerged because its member did not stop when its time ran out: its record has copyBytes and copyMs, and no mergeMs", async () => {
    const task = tempDirectory("soc-wd-task-");
    const copies = tempDirectory("soc-wd-copies-");
    writeFileSync(join(task, "seed.txt"), "seed");
    // subtask-1's member ignores its signal and returns only once the test lets it go, after the run: the run waits
    // perSubtaskMs, then its bounded drain, and leaves the member behind.
    const late = deferred();

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-cost-abandoned" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      termination: { maxRounds: 10, maxMessages: 200, maxWallClockMs: 60_000, maxStallRounds: 3, perSubtaskMs: 2_000 },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        if (input.subtaskId === "subtask-1") {
          await late.promise;
          return "returned after the run";
        }
        if (dir !== undefined) writeFileSync(join(dir, "subtask-2.txt"), "x");
        return "wrote subtask-2.txt";
      },
    }));
    late.resolve();

    const abandoned = mergeOf(result, "subtask-1");
    expect(abandoned?.notMerged).toBe("its member did not stop when its time ran out, so its copy was not merged");
    // The copy was made, so what it cost is recorded; the merge never read it, so there is no merge time.
    expect(abandoned?.copyBytes).toBe(Buffer.byteLength("seed"));
    expect(typeof abandoned?.copyMs).toBe("number");
    expect(Object.keys(abandoned ?? {})).not.toContain("mergeMs");
    // The other member's copy was merged, with its merge time.
    expect(readFileSync(join(task, "subtask-2.txt"), "utf8")).toBe("x");
    expect(typeof mergeOf(result, "subtask-2")?.mergeMs).toBe("number");
    expect(readdirSync(copies)).toEqual([]);
    expect(result.status).not.toBe("completed");
  }, 90_000);
});

describe("where the members' versions of a conflict are, as the answer says", () => {
  /** The line the final answer adds right after the conflicted paths when a member's version was saved in `folder`. */
  const savedVersionsLine = (folder: string, temporary: boolean): string =>
    `The members' versions of these paths are saved in ${folder}, by wave (wave-0 first) and then by part` +
    (temporary ? "; it is a temporary folder, which the system may remove (a reboot or a container's end clears it)." : ".");

  it("at the default location: right after the conflicted path, one line names the folder the versions are in and says it is temporary", async () => {
    const task = tempDirectory("soc-wd-task-");
    writeFileSync(join(task, "shared.txt"), "original");
    const gate = startGate(2);

    // No memberWorkDirectories: the copies, and the folder the versions are saved in, are made in the operating
    // system's temporary directory.
    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-saved-default" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        await gate.arrive();
        if (dir === undefined) return `no work directory for ${input.subtaskId}`;
        writeFileSync(join(dir, "shared.txt"), `version of ${input.subtaskId}`);
        return `changed shared.txt in ${input.subtaskId}`;
      },
    }));

    const report = reportOf(result);
    const folder = report?.conflictsDirectory;
    // The run never removes that folder; the test does.
    if (folder !== undefined) made.push(folder);
    expect(folder).toBeDefined();
    expect(dirname(folder!)).toBe(join(tmpdir()));
    // Each member's version is in it, under wave-0.
    expect(report?.conflicts.map((conflict) => conflict.path)).toEqual(["shared.txt"]);
    const members = report?.conflicts[0]?.members ?? [];
    expect(members).toHaveLength(2);
    for (const member of members) {
      expect(member.savedPath?.startsWith(join(folder!, "wave-0"))).toBe(true);
      expect(readFileSync(member.savedPath!, "utf8")).toBe(`version of ${member.subtaskId}`);
    }
    // The conflict's own line is as before; the next line says where the versions are, and no other line names the folder.
    const lines = finalAnswerOf(result).split("\n");
    const at = lines.findIndex((line) => line.startsWith("- shared.txt: "));
    expect(at).toBeGreaterThan(-1);
    expect(lines[at]).toMatch(/ changed it differently; it keeps the version from before their wave\.$/);
    expect(lines[at + 1]).toBe(savedVersionsLine(folder!, true));
    expect(lines.filter((line) => line.includes(folder!))).toEqual([savedVersionsLine(folder!, true)]);
    // Core says where the versions are and does not keep them: the run stays partial.
    expect(result.status).toBe("partial");
  }, 60_000);

  it("at a location the host set: the line names that folder and does not call it temporary", async () => {
    const task = tempDirectory("soc-wd-task-");
    const kept = tempDirectory("soc-wd-kept-");
    writeFileSync(join(task, "shared.txt"), "original");
    const gate = startGate(2);

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-saved-host" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: kept },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        await gate.arrive();
        if (dir === undefined) return `no work directory for ${input.subtaskId}`;
        writeFileSync(join(dir, "shared.txt"), `version of ${input.subtaskId}`);
        return `changed shared.txt in ${input.subtaskId}`;
      },
    }));

    const folder = reportOf(result)?.conflictsDirectory;
    expect(folder).toBeDefined();
    expect(dirname(folder!)).toBe(kept);
    // Each member's version is still there after the run, one folder per part under wave-0.
    expect(readdirSync(join(folder!, "wave-0")).sort()).toEqual(["subtask-1", "subtask-2"]);
    const lines = finalAnswerOf(result).split("\n");
    const at = lines.findIndex((line) => line.startsWith("- shared.txt: "));
    expect(at).toBeGreaterThan(-1);
    expect(lines[at + 1]).toBe(savedVersionsLine(folder!, false));
    // Only the host knows how long its folder lasts: the answer calls it neither temporary nor lasting.
    expect(finalAnswerOf(result)).not.toMatch(/temporary|lasting/);
    expect(result.status).toBe("partial");
  }, 60_000);

  it("with no conflict there is no such line, even when the answer lists a path that was not merged", async () => {
    const task = tempDirectory("soc-wd-task-");
    const gate = startGate(2);

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-saved-none" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        await gate.arrive();
        if (dir === undefined) return `no work directory for ${input.subtaskId}`;
        // A node_modules a member makes in its copy is a failed path, never merged: the answer lists it.
        if (input.subtaskId === "subtask-1") {
          mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
          writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "module.exports = 2;");
        }
        writeFileSync(join(dir, `${input.subtaskId}.txt`), "x");
        return `worked in ${input.subtaskId}`;
      },
    }));

    const report = reportOf(result);
    expect(report?.conflicts).toEqual([]);
    expect(report?.conflictsDirectory).toBeUndefined();
    const answer = finalAnswerOf(result);
    expect(answer).toContain("Not merged into the work directory:");
    expect(answer).toContain("- node_modules from ");
    expect(answer).not.toContain("versions of these paths");
    expect(answer).not.toMatch(/temporary/);
  }, 60_000);

  it("a conflict that saved no version (a deletion against an empty directory): the path is listed, and no line names a folder", async () => {
    const task = tempDirectory("soc-wd-task-");
    const copies = tempDirectory("soc-wd-copies-");
    writeFileSync(join(task, "thing"), "a file");
    const gate = startGate(2);

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-saved-nothing" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        await gate.arrive();
        if (dir === undefined) return `no work directory for ${input.subtaskId}`;
        // One member deletes the file; the other puts an empty directory in its place. Neither has a version to save.
        unlinkSync(join(dir, "thing"));
        if (input.subtaskId === "subtask-2") mkdirSync(join(dir, "thing"));
        return `changed thing in ${input.subtaskId}`;
      },
    }));

    const report = reportOf(result);
    expect(report?.conflicts.map((conflict) => [conflict.path, conflict.members.map((member) => [member.subtaskId, member.change, member.savedPath])]))
      .toEqual([["thing", [["subtask-1", "deleted", undefined], ["subtask-2", "changed", undefined]]]]);
    // The folder was made at the conflict, and holds nothing.
    const folder = report?.conflictsDirectory;
    expect(folder).toBeDefined();
    expect(readdirSync(folder!)).toEqual([]);
    expect(readFileSync(join(task, "thing"), "utf8")).toBe("a file");
    const answer = finalAnswerOf(result);
    expect(answer).toContain("- thing: ");
    expect(answer).not.toContain("versions of these paths");
    expect(answer).not.toContain(folder!);
    expect(result.status).toBe("partial");
  }, 60_000);
});

describe("what the completion check is given about the work directory's conflicts", () => {
  /** Two parts, then one package subtask that joins them: the plan's integrating subtask. */
  const TWO_PARTS_AND_PACKAGE = [
    ...TWO_PARTS,
    {
      id: "subtask-3",
      objective: "Join the notes file and the code file",
      role: "package",
      dependsOn: ["subtask-1", "subtask-2"],
      successCriterion: "the two files are joined",
    },
  ];

  /** One conflict as the completion check is given it, with the fields these tests read. */
  interface CheckedConflictView {
    readonly path: string;
    readonly members: readonly { readonly subtaskId: string }[];
    readonly underConflict?: string;
    readonly writtenByIntegratingStep?: unknown;
  }

  /** What a completion check's input holds as `workDirectoryConflicts`, or "absent" when it has no such field. */
  const conflictsGiven = (input: unknown): unknown =>
    (typeof input === "object" && input !== null && "workDirectoryConflicts" in input
      ? (input as { readonly workDirectoryConflicts?: unknown }).workDirectoryConflicts
      : "absent");

  /** Each conflict a check was given, as [path, the parts that changed it, the path it is held under, writtenByIntegratingStep]. */
  const summaryOf = (given: unknown): unknown => (Array.isArray(given)
    ? (given as readonly CheckedConflictView[]).map((conflict) =>
      [conflict.path, conflict.members.map((member) => member.subtaskId), conflict.underConflict, conflict.writtenByIntegratingStep])
    : given);

  /** Each conflict on the run's result, as [path, resolved]. */
  const resolvedOf = (result: SocietyRunResult): unknown =>
    (reportOf(result)?.conflicts as readonly { readonly path: string; readonly resolved?: true }[] | undefined)
      ?.map((conflict) => [conflict.path, conflict.resolved]);

  /**
   * Two parts run at the same time, each in its own copy; the package subtask, when the plan has one, runs after them
   * in the work directory itself. `work` is what each subtask does in the directory it was handed. The work directory
   * starts with shared.txt. The completion check passes and records what each call was given.
   */
  async function runChecked(
    societyId: string,
    plan: Parameters<typeof createMockDecompositionProvider>[0],
    work: (subtaskId: string, dir: string) => void,
    extra: (task: string) => Readonly<Record<string, unknown>> = () => ({}),
  ): Promise<{ readonly result: SocietyRunResult; readonly task: string; readonly checked: readonly unknown[] }> {
    const task = tempDirectory("soc-wd-task-");
    const copies = tempDirectory("soc-wd-copies-");
    writeFileSync(join(task, "shared.txt"), "original");
    const gate = startGate(2);
    const checked: unknown[] = [];
    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId }, options(plan, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      completionCheck: (input: unknown) => {
        checked.push(conflictsGiven(input));
        return { passed: true };
      },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        if (dir === undefined) return `no work directory for ${input.subtaskId}`;
        if (input.subtaskId !== "subtask-3") await gate.arrive();
        work(input.subtaskId, dir);
        return `wrote in ${input.subtaskId}`;
      },
      ...extra(task),
    }));
    return { result, task, checked };
  }

  /** Each part writes its own version of shared.txt. */
  const ownVersion = (subtaskId: string, dir: string): void => {
    writeFileSync(join(dir, "shared.txt"), `version of ${subtaskId}`);
  };

  it("an integrating step that rewrites the conflicted path: the check is given the conflict, written by that step", async () => {
    const { result, task, checked } = await runChecked("wd-check-integrate-writes", TWO_PARTS, ownVersion, (workDirectory) => ({
      integratorMode: "rewrite",
      integrate: async () => {
        writeFileSync(join(workDirectory, "shared.txt"), "joined by the integrating step");
        return "Integrated.";
      },
    }));

    expect(checked.map(summaryOf)).toEqual([[["shared.txt", ["subtask-1", "subtask-2"], undefined, true]]]);
    expect(readFileSync(join(task, "shared.txt"), "utf8")).toBe("joined by the integrating step");
    // The check passed and the integrating step wrote the path, so the run resolves the conflict.
    expect(resolvedOf(result)).toEqual([["shared.txt", true]]);
  }, 60_000);

  it("an integrating step that leaves the conflicted path alone: the check is given the conflict, not written by that step", async () => {
    const { result, task, checked } = await runChecked("wd-check-integrate-leaves", TWO_PARTS, ownVersion, () => ({
      integratorMode: "rewrite",
      integrate: async () => "Integrated.",
    }));

    expect(checked.map(summaryOf)).toEqual([[["shared.txt", ["subtask-1", "subtask-2"], undefined, false]]]);
    expect(readFileSync(join(task, "shared.txt"), "utf8")).toBe("original");
    expect(resolvedOf(result)).toEqual([["shared.txt", undefined]]);
  }, 60_000);

  it("the plan's integrating subtask rewrites the conflicted path: the check is given the conflict, written by that step", async () => {
    const { result, task, checked } = await runChecked("wd-check-package-writes", TWO_PARTS_AND_PACKAGE, (subtaskId, dir) => {
      writeFileSync(join(dir, "shared.txt"), subtaskId === "subtask-3" ? "joined by the integrating step" : `version of ${subtaskId}`);
    });

    expect(checked.map(summaryOf)).toEqual([[["shared.txt", ["subtask-1", "subtask-2"], undefined, true]]]);
    expect(readFileSync(join(task, "shared.txt"), "utf8")).toBe("joined by the integrating step");
    expect(resolvedOf(result)).toEqual([["shared.txt", true]]);
  }, 60_000);

  it("with no integrating step, the check is still given the conflict, written by no integrating step", async () => {
    const { result, checked } = await runChecked("wd-check-no-integrating-step", TWO_PARTS, ownVersion);

    expect(checked.map(summaryOf)).toEqual([[["shared.txt", ["subtask-1", "subtask-2"], undefined, false]]]);
    expect(resolvedOf(result)).toEqual([["shared.txt", undefined]]);
  }, 60_000);

  it("a path held back under a conflicted path says whether the integrating step wrote that path itself: docs yes, docs/guide.md no", async () => {
    const { result, checked } = await runChecked("wd-check-held-under", TWO_PARTS_AND_PACKAGE, (subtaskId, dir) => {
      if (subtaskId === "subtask-3") {
        writeFileSync(join(dir, "docs"), "the joined docs, as one file");
      } else if (subtaskId === "subtask-1") {
        writeFileSync(join(dir, "docs"), "docs as one file");
      } else {
        mkdirSync(join(dir, "docs"));
        writeFileSync(join(dir, "docs", "guide.md"), "# Guide");
      }
    });

    // docs is a conflict (a file and a directory); docs/guide.md, which one part made, was held back under it. The
    // integrating subtask wrote docs as one file, so docs/guide.md is still absent: it did not write that path.
    expect(checked.map(summaryOf)).toEqual([[
      ["docs", ["subtask-1", "subtask-2"], undefined, true],
      ["docs/guide.md", ["subtask-2"], "docs", false],
    ]]);
    // The run resolves the held-back path with the path above it all the same.
    expect(resolvedOf(result)).toEqual([["docs", true], ["docs/guide.md", true]]);
  }, 60_000);

  it("with no conflict, the check is given no conflicts: the field is absent", async () => {
    const { result, checked } = await runChecked("wd-check-no-conflict", TWO_PARTS_AND_PACKAGE, (subtaskId, dir) => {
      writeFileSync(join(dir, `${subtaskId}.txt`), `by ${subtaskId}`);
    });

    expect(reportOf(result)?.conflicts).toEqual([]);
    expect(checked).toEqual(["absent"]);
  }, 60_000);

  it("a run at width 1 makes no copies: the check is given no conflicts though both members wrote one path", async () => {
    const task = tempDirectory("soc-wd-task-");
    writeFileSync(join(task, "shared.txt"), "original");
    const checked: unknown[] = [];

    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-check-width-1" }, options(TWO_PARTS, {
      workDirectory: task,
      completionCheck: (input: unknown) => {
        checked.push(conflictsGiven(input));
        return { passed: true };
      },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        const dir = workDirectoryOf(input.context);
        if (dir !== undefined) writeFileSync(join(dir, "shared.txt"), `version of ${input.subtaskId}`);
        return `wrote in ${input.subtaskId}`;
      },
    }));

    expect(reportOf(result)?.merges).toEqual([]);
    expect(reportOf(result)?.conflicts).toEqual([]);
    expect(checked).toEqual(["absent"]);
  }, 60_000);
});

describe("a run never removes a copy whose work was not merged", () => {
  it("keeps the copy of a member that did not stop when its time ran out, and the answer names it", async () => {
    const task = tempDirectory("soc-wd-task-");
    const copies = tempDirectory("soc-wd-copies-");
    writeFileSync(join(task, "seed.txt"), "seed");
    const late = deferred();
    const result = await runSociety("Write a notes file and a code file", CANDIDATES, { societyId: "wd-kept-copy" }, options(TWO_PARTS, {
      maxConcurrentSubtasks: 2,
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      termination: { maxRounds: 10, maxMessages: 200, maxWallClockMs: 60_000, maxStallRounds: 3, perSubtaskMs: 2_000 },
      workerExecutor: async (input: { readonly subtaskId: string; readonly context: unknown }) => {
        writeFileSync(join(workDirectoryOf(input.context)!, `${input.subtaskId}.txt`), "written");
        if (input.subtaskId === "subtask-1") await late.promise;
        return `wrote ${input.subtaskId}.txt`;
      },
    }));
    late.resolve();

    const kept = mergeOf(result, "subtask-1")?.keptCopy;
    expect(kept).toBeDefined();
    expect(readdirSync(copies)).toEqual([basename(kept!)]);
    expect(readFileSync(join(kept!, "subtask-1.txt"), "utf8")).toBe("written");
    expect(finalAnswerOf(result)).toContain(`worked in is kept at ${kept!}`);
    expect(existsSync(join(task, "subtask-1.txt"))).toBe(false);
    expect(readFileSync(join(task, "subtask-2.txt"), "utf8")).toBe("written");
    expect(result.status).not.toBe("completed");
  }, 90_000);
});
