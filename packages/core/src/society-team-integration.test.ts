/**
 * A team's parts are joined and checked by a member that made none of them, and the check is honest.
 *
 * The plan's integrating subtask (a package subtask after every part) goes to a member that wrote no part, where the
 * width allows; when every member wrote a part, the record says the check was not independent. The runtime's own
 * integrating step (`integrate`) runs as such a member too. Two parts that changed one path give a named conflict,
 * in the final answer and in the integrator's input; the run is not completed unless the integrating step itself
 * changed the path (a path held back under a conflicted path goes with it) and the completion check passed. A later
 * write by any other step does not resolve it. A completion check that fails and names the failing part gets
 * exactly one fix round, on that part's owner, inside the run's budget and the host's dispatch admission; if the
 * check still fails the run is not completed and the part is named. There is never a second round.
 *
 * Zero spend: scripted planners, fake executors and real temporary directories; bounded event-loop turns, no sleeps.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  createMockDecompositionProvider,
  runSociety,
  type SocietyCandidate,
  type SocietyRunResult,
  type SocietyRuntimeOptions,
} from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { ModelProvider, ModelRequest } from "./types.js";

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

const MEMBER_IDS = CANDIDATES.map((candidate) => candidate.id);

const FILE_OF: Readonly<Record<string, string>> = { "subtask-1": "parse.ts", "subtask-2": "format.ts", "subtask-3": "cli.ts" };

/** Three parts, each writing its own file, and one package subtask after all three. */
const THREE_PARTS_AND_PACKAGE = [
  { id: "subtask-1", objective: "Write the CSV parser in parse.ts", role: "implement", dependsOn: [], successCriterion: "parse.ts exists" },
  { id: "subtask-2", objective: "Write the table formatter in format.ts", role: "implement", dependsOn: [], successCriterion: "format.ts exists" },
  { id: "subtask-3", objective: "Write the command line entry point in cli.ts", role: "implement", dependsOn: [], successCriterion: "cli.ts exists" },
  {
    id: "subtask-4",
    objective: "Join parse.ts, format.ts and cli.ts into one tool and run its check",
    role: "package",
    dependsOn: ["subtask-1", "subtask-2", "subtask-3"],
    successCriterion: "the tool runs",
  },
];

/** Two parts and one package subtask after both. */
const TWO_PARTS_AND_PACKAGE = [
  { id: "subtask-1", objective: "Write the CSV parser in parse.ts", role: "implement", dependsOn: [], successCriterion: "parse.ts exists" },
  { id: "subtask-2", objective: "Write the table formatter in format.ts", role: "implement", dependsOn: [], successCriterion: "format.ts exists" },
  {
    id: "subtask-3",
    objective: "Join parse.ts and format.ts into one tool and run its check",
    role: "package",
    dependsOn: ["subtask-1", "subtask-2"],
    successCriterion: "the tool runs",
  },
];

/** Three parts with no package subtask. */
const THREE_PARTS = [
  { id: "subtask-1", objective: "Write the notes on the parser", role: "explore", dependsOn: [], successCriterion: "notes exist" },
  { id: "subtask-2", objective: "Write the parser", role: "implement", dependsOn: [], successCriterion: "the parser exists" },
  { id: "subtask-3", objective: "Review the parser", role: "review", dependsOn: [], successCriterion: "a review exists" },
];

const TEXT: Readonly<Record<string, string>> = {
  "subtask-1": "Notes: the parser reads CSV.",
  "subtask-2": "Parser: written in parse.ts.",
  "subtask-3": "Review: the parser handles quoted fields.",
};

/** The result fields these tests read, as they read them. */
interface TeamView {
  readonly finalAnswer?: string;
  readonly unfinishedSubtasks?: readonly { readonly subtaskId: string; readonly state: string }[];
  readonly integrator?: { readonly memberId: string; readonly subtaskId?: string; readonly independent: boolean; readonly reason?: string };
  readonly completionCheck?: { readonly passed: boolean; readonly reason?: string; readonly failedSubtaskIds?: readonly string[] };
  readonly fixRound?: {
    readonly outcome: string;
    readonly parts: readonly { readonly subtaskId: string; readonly memberId: string; readonly fixed: boolean; readonly reason?: string }[];
    readonly reason?: string;
    readonly checkPassed?: boolean;
  };
  readonly workDirectory?: {
    readonly conflicts: readonly { readonly path: string; readonly members: readonly { readonly subtaskId: string }[]; readonly resolved?: true }[];
    readonly merges: readonly { readonly subtaskId: string; readonly merged: readonly { readonly path: string }[] }[];
    readonly sequentialWaves: readonly { readonly waveIndex: number; readonly reason: string }[];
  };
}
const view = (result: SocietyRunResult): TeamView => result as unknown as TeamView;

const decisions = (result: SocietyRunResult, type: string): Record<string, unknown>[] => result.trace.events
  .filter((event) => event.kind === "agent.society.decision")
  .map((event) => (event.metadata ?? {}) as Record<string, unknown>)
  .filter((metadata) => metadata["type"] === type);

const ownersOf = (result: SocietyRunResult): Record<string, string> =>
  Object.fromEntries((result.subtaskExecution ?? []).map((row) => [row.subtaskId, row.assignee]));

/** The directory a member's executor was handed (`context.workDirectory`), if any. */
const workDirectoryOf = (context: unknown): string | undefined => {
  const value = (context as { readonly workDirectory?: unknown }).workDirectory;
  return typeof value === "string" ? value : undefined;
};

/** The fix-round context a member's fix call carries, if any. */
const fixRoundOf = (context: unknown): { readonly reason?: string; readonly previousArtifact?: string } | undefined =>
  (context as { readonly fixRound?: { readonly reason?: string; readonly previousArtifact?: string } }).fixRound;

/** A planner model that answers every planning request with `answer`. */
function scriptedPlanner(answer: unknown): ModelProvider {
  return {
    id: "scripted-team-planner",
    supports: ["text"],
    billing: "free",
    async generate(_request: ModelRequest) {
      return { content: JSON.stringify(answer) };
    },
  };
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function turns(count: number): Promise<void> {
  for (let index = 0; index < count; index++) await new Promise<void>((done) => setImmediate(done));
}

/** Opens once `count` members have arrived, or after a bounded number of event-loop turns. */
function boundedStartGate(count: number): { readonly arrive: () => Promise<void> } {
  let arrived = 0;
  const open = deferred();
  return {
    arrive: () => {
      arrived += 1;
      if (arrived >= count) open.resolve();
      return Promise.race([open.promise, turns(200)]);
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

function options(extra: Partial<SocietyRuntimeOptions>): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    checkQuotedCriteria: false,
    termination: { maxRounds: 10, maxMessages: 200, maxWallClockMs: 60_000, maxStallRounds: 3, perSubtaskMs: 15_000 },
    ...extra,
  };
}

describe("three parts and a package subtask, end to end", () => {
  it("the merged directory holds the three files, the package step sees them, and the run is completed; every member wrote a part, so the check was not independent", async () => {
    const task = tempDirectory("soc-team-task-");
    const copies = tempDirectory("soc-team-copies-");
    const gate = boundedStartGate(3);
    let packageSaw: string[] | undefined;
    const dirs = new Map<string, string | undefined>();

    const result = await runSociety("Write a CSV tool in three files and join them", CANDIDATES, { societyId: "team-e2e" }, options({
      maxConcurrentSubtasks: 3,
      decompositionProvider: createMockDecompositionProvider(THREE_PARTS_AND_PACKAGE),
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      workerExecutor: async (input) => {
        const dir = workDirectoryOf(input.context);
        dirs.set(input.subtaskId, dir);
        if (input.subtaskId === "subtask-4") {
          packageSaw = dir === undefined ? [] : readdirSync(dir).sort();
          return `joined ${packageSaw.join(", ")}`;
        }
        await gate.arrive();
        if (dir !== undefined) writeFileSync(join(dir, FILE_OF[input.subtaskId]!), `// ${input.subtaskId}`);
        return `wrote ${FILE_OF[input.subtaskId]}`;
      },
    }));

    expect(readdirSync(task).sort()).toEqual(["cli.ts", "format.ts", "parse.ts"]);
    expect(packageSaw).toEqual(["cli.ts", "format.ts", "parse.ts"]);
    expect(result.status).toBe("completed");
    // Each part was made in its own copy, none of them the task directory; the package step worked in the task
    // directory itself, where the three copies had been merged.
    const partDirs = ["subtask-1", "subtask-2", "subtask-3"].map((subtaskId) => dirs.get(subtaskId));
    for (const dir of partDirs) {
      expect(dir).toBeDefined();
      expect(dir).not.toBe(task);
    }
    expect(new Set(partDirs).size).toBe(3);
    expect(dirs.get("subtask-4")).toBe(task);
    const report = view(result).workDirectory;
    expect(report?.sequentialWaves).toEqual([]);
    expect(report?.merges.map((merge) => [merge.subtaskId, merge.merged.map((change) => change.path)])).toEqual([
      ["subtask-1", ["parse.ts"]],
      ["subtask-2", ["format.ts"]],
      ["subtask-3", ["cli.ts"]],
    ]);
    // Three members wrote the three parts, so whoever joins and checks them also wrote one.
    const owners = ownersOf(result);
    expect(new Set([owners["subtask-1"], owners["subtask-2"], owners["subtask-3"]]).size).toBe(3);
    const integrator = view(result).integrator;
    expect(integrator?.memberId).toBe(owners["subtask-4"]);
    expect(integrator?.subtaskId).toBe("subtask-4");
    expect(integrator?.independent).toBe(false);
    expect(integrator?.reason).toMatch(/every member wrote a part/);
    expect(decisions(result, "society-integrator").map((event) => event["independent"])).toEqual([false]);
  }, 60_000);

  it("the second part returns nothing: the run is not completed, and the part is named", async () => {
    const task = tempDirectory("soc-team-task-");
    const copies = tempDirectory("soc-team-copies-");
    const gate = boundedStartGate(3);

    const result = await runSociety("Write a CSV tool in three files and join them", CANDIDATES, { societyId: "team-e2e-missing" }, options({
      maxConcurrentSubtasks: 3,
      decompositionProvider: createMockDecompositionProvider(THREE_PARTS_AND_PACKAGE),
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      workerExecutor: async (input) => {
        if (input.subtaskId === "subtask-4") return "joined";
        await gate.arrive();
        if (input.subtaskId === "subtask-2") return `worker-error:${input.subtaskId}:${input.assignee}:member ended failed`;
        const dir = workDirectoryOf(input.context);
        if (dir !== undefined) writeFileSync(join(dir, FILE_OF[input.subtaskId]!), `// ${input.subtaskId}`);
        return `wrote ${FILE_OF[input.subtaskId]}`;
      },
    }));

    expect(result.status).not.toBe("completed");
    expect((view(result).unfinishedSubtasks ?? []).map((part) => part.subtaskId)).toContain("subtask-2");
    expect(view(result).finalAnswer).toContain("subtask-2");
  }, 60_000);
});

describe("the checker is not the maker", () => {
  it("a package subtask the planner gave to a member that wrote a part goes to the member that wrote none", async () => {
    const plan = {
      mode: "society",
      rationale: "two parts, then join them",
      subtasks: TWO_PARTS_AND_PACKAGE.map((subtask) => (subtask.id === "subtask-3" ? { ...subtask, owner: "agent-beta" } : subtask)),
    };
    const result = await runSociety("Write a parser and a formatter and join them", CANDIDATES, { societyId: "team-checker" }, options({
      maxConcurrentSubtasks: 3,
      decompositionProvider: scriptedPlanner(plan),
      workerExecutor: async (input) => `done ${input.subtaskId}`,
    }));

    const owners = ownersOf(result);
    const writers = new Set([owners["subtask-1"], owners["subtask-2"]]);
    expect(writers.size).toBe(2);
    expect(writers.has("agent-beta")).toBe(true);
    const checker = MEMBER_IDS.find((memberId) => !writers.has(memberId));
    expect(owners["subtask-3"]).toBe(checker);
    expect(view(result).integrator).toEqual({ memberId: checker, subtaskId: "subtask-3", independent: true });
    expect(result.status).toBe("completed");
  }, 60_000);

  it("the integrating step runs as a member that wrote no part; with every member writing one, the record says the check was not independent", async () => {
    const twoParts = THREE_PARTS.slice(0, 2);
    const members: unknown[] = [];
    const independent = await runSociety("Write notes and a parser", CANDIDATES, { societyId: "team-integrate-free" }, options({
      maxConcurrentSubtasks: 3,
      decompositionProvider: createMockDecompositionProvider(twoParts),
      workerExecutor: async (input) => TEXT[input.subtaskId] ?? "",
      integratorMode: "rewrite",
      integrate: async (input) => {
        members.push((input as unknown as { readonly memberId?: unknown }).memberId);
        return "Integrated.";
      },
    }));
    const owners = ownersOf(independent);
    const free = MEMBER_IDS.find((memberId) => memberId !== owners["subtask-1"] && memberId !== owners["subtask-2"]);
    expect(members).toEqual([free]);
    expect(view(independent).integrator).toEqual({ memberId: free, independent: true });

    const notIndependent = await runSociety("Write notes, a parser and a review", CANDIDATES, { societyId: "team-integrate-busy" }, options({
      maxConcurrentSubtasks: 3,
      decompositionProvider: createMockDecompositionProvider(THREE_PARTS),
      workerExecutor: async (input) => TEXT[input.subtaskId] ?? "",
      integrate: async () => "Integrated.",
    }));
    expect(view(notIndependent).integrator?.independent).toBe(false);
    expect(view(notIndependent).integrator?.reason).toMatch(/every member wrote a part/);
    // Not independent is recorded, not a failure.
    expect(notIndependent.status).toBe("completed");
  }, 60_000);
});

describe("two parts that changed one path", () => {
  /** Two parts write shared.txt differently; the package subtask may resolve it; the check passes or not. */
  async function runConflict(societyId: string, resolve: boolean, checkPasses: boolean): Promise<{
    readonly result: SocietyRunResult;
    readonly task: string;
    readonly packageConflicts: readonly string[];
    readonly packageInbox: string;
  }> {
    const task = tempDirectory("soc-team-task-");
    const copies = tempDirectory("soc-team-copies-");
    writeFileSync(join(task, "shared.txt"), "original");
    const gate = boundedStartGate(2);
    let packageConflicts: readonly string[] = [];
    let packageInbox = "";
    const result = await runSociety("Write a parser and a formatter and join them", CANDIDATES, { societyId }, options({
      maxConcurrentSubtasks: 3,
      decompositionProvider: createMockDecompositionProvider(TWO_PARTS_AND_PACKAGE),
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      completionCheck: () => (checkPasses ? { passed: true } : { passed: false, reason: "the tool does not run" }),
      workerExecutor: async (input) => {
        const dir = workDirectoryOf(input.context);
        if (input.subtaskId === "subtask-3") {
          packageConflicts = ((input.context as { readonly workDirectoryConflicts?: readonly { readonly path: string }[] }).workDirectoryConflicts ?? [])
            .map((conflict) => conflict.path);
          packageInbox = input.meshInbox;
          if (resolve && dir !== undefined) writeFileSync(join(dir, "shared.txt"), "joined by the package step");
          return "joined the parts";
        }
        await gate.arrive();
        if (dir !== undefined) {
          writeFileSync(join(dir, "shared.txt"), `version of ${input.subtaskId}`);
          writeFileSync(join(dir, FILE_OF[input.subtaskId]!), `// ${input.subtaskId}`);
        }
        return `wrote ${FILE_OF[input.subtaskId]}`;
      },
    }));
    return { result, task, packageConflicts, packageInbox };
  }

  it("the conflict is named in the integrator's input and in the answer; left unresolved, the run is not completed even when the check passes", async () => {
    const { result, task, packageConflicts, packageInbox } = await runConflict("team-conflict-open", false, true);
    expect(packageConflicts).toEqual(["shared.txt"]);
    expect(packageInbox).toContain("FILES NOT MERGED");
    expect(packageInbox).toContain("shared.txt");
    expect(readFileSync(join(task, "shared.txt"), "utf8")).toBe("original");
    expect(view(result).finalAnswer).toContain("shared.txt");
    expect(view(result).workDirectory?.conflicts.map((conflict) => [conflict.path, conflict.resolved])).toEqual([["shared.txt", undefined]]);
    expect(result.status).not.toBe("completed");
  }, 60_000);

  it("the integrating subtask writes the path and the check passes: the conflict is resolved and the run is completed", async () => {
    const { result, task } = await runConflict("team-conflict-resolved", true, true);
    expect(readFileSync(join(task, "shared.txt"), "utf8")).toBe("joined by the package step");
    expect(view(result).workDirectory?.conflicts.map((conflict) => [conflict.path, conflict.resolved])).toEqual([["shared.txt", true]]);
    expect(view(result).finalAnswer).not.toContain("Not merged into the work directory");
    expect(result.status).toBe("completed");
  }, 60_000);

  it("the integrating subtask writes the path but the check fails: the run is not completed", async () => {
    const { result } = await runConflict("team-conflict-check-fails", true, false);
    expect(view(result).workDirectory?.conflicts.map((conflict) => conflict.resolved)).toEqual([undefined]);
    expect(result.status).not.toBe("completed");
  }, 60_000);

  it("a later part that is not the integrating step writes the path: the conflict is not resolved, and the run is not completed", async () => {
    const task = tempDirectory("soc-team-task-");
    const copies = tempDirectory("soc-team-copies-");
    writeFileSync(join(task, "shared.txt"), "original");
    const gate = boundedStartGate(2);
    const settled = "settled by a part that is not the integrating step";
    // Two parts, then a fix subtask that writes shared.txt, then the package subtask that joins everything.
    const plan = [
      ...TWO_PARTS_AND_PACKAGE.slice(0, 2),
      {
        id: "subtask-3",
        objective: "Settle shared.txt after the parser and the formatter changed it",
        role: "fix",
        dependsOn: ["subtask-1", "subtask-2"],
        successCriterion: "shared.txt holds one version",
      },
      {
        id: "subtask-4",
        objective: "Join parse.ts and format.ts into one tool and run its check",
        role: "package",
        dependsOn: ["subtask-3"],
        successCriterion: "the tool runs",
      },
    ];
    let packageSaw = "";
    const result = await runSociety("Write a parser and a formatter, settle the shared file and join them", CANDIDATES,
      { societyId: "team-conflict-later-write" }, options({
        maxConcurrentSubtasks: 3,
        decompositionProvider: createMockDecompositionProvider(plan),
        workDirectory: task,
        memberWorkDirectories: { parentDirectory: copies },
        completionCheck: () => ({ passed: true }),
        workerExecutor: async (input) => {
          const dir = workDirectoryOf(input.context);
          if (input.subtaskId === "subtask-3") {
            if (dir !== undefined) writeFileSync(join(dir, "shared.txt"), settled);
            return "settled shared.txt";
          }
          if (input.subtaskId === "subtask-4") {
            packageSaw = dir === undefined ? "" : readFileSync(join(dir, "shared.txt"), "utf8");
            return "joined the parts";
          }
          await gate.arrive();
          if (dir !== undefined) {
            writeFileSync(join(dir, "shared.txt"), `version of ${input.subtaskId}`);
            writeFileSync(join(dir, FILE_OF[input.subtaskId]!), `// ${input.subtaskId}`);
          }
          return `wrote ${FILE_OF[input.subtaskId]}`;
        },
      }));

    // The integrating step ran and saw the later part's version, but did not change the path itself.
    expect(view(result).integrator?.subtaskId).toBe("subtask-4");
    expect(result.subtaskExecution?.map((row) => row.state)).toEqual(["done", "done", "done", "done"]);
    expect(packageSaw).toBe(settled);
    expect(readFileSync(join(task, "shared.txt"), "utf8")).toBe(settled);
    // So the conflict stays open, and the run is not completed although the check passed.
    expect(view(result).workDirectory?.conflicts.map((conflict) => [conflict.path, conflict.resolved])).toEqual([["shared.txt", undefined]]);
    expect(view(result).finalAnswer).toContain("shared.txt");
    expect(result.status).not.toBe("completed");
  }, 60_000);

  it("a path held back under a conflicted path is resolved with it: the integrating step writes docs as one file", async () => {
    const task = tempDirectory("soc-team-task-");
    const copies = tempDirectory("soc-team-copies-");
    const gate = boundedStartGate(2);
    const result = await runSociety("Write a parser and a formatter and join them", CANDIDATES, { societyId: "team-conflict-ancestor" }, options({
      maxConcurrentSubtasks: 3,
      decompositionProvider: createMockDecompositionProvider(TWO_PARTS_AND_PACKAGE),
      workDirectory: task,
      memberWorkDirectories: { parentDirectory: copies },
      completionCheck: () => ({ passed: true }),
      workerExecutor: async (input) => {
        const dir = workDirectoryOf(input.context);
        if (input.subtaskId === "subtask-3") {
          if (dir !== undefined) writeFileSync(join(dir, "docs"), "the joined docs, as one file");
          return "joined the parts";
        }
        await gate.arrive();
        if (dir !== undefined) {
          if (input.subtaskId === "subtask-1") {
            writeFileSync(join(dir, "docs"), "docs as one file");
          } else {
            mkdirSync(join(dir, "docs"));
            writeFileSync(join(dir, "docs", "guide.md"), "# Guide");
          }
          writeFileSync(join(dir, FILE_OF[input.subtaskId]!), `// ${input.subtaskId}`);
        }
        return `wrote ${FILE_OF[input.subtaskId]}`;
      },
    }));

    // docs is a conflict (a file and a directory); docs/guide.md was held back under it. The integrating step wrote
    // docs as one file, so docs/guide.md stays absent, and it is resolved with docs.
    expect(readFileSync(join(task, "docs"), "utf8")).toBe("the joined docs, as one file");
    expect(view(result).workDirectory?.conflicts.map((conflict) => [conflict.path, conflict.resolved])).toEqual([
      ["docs", true],
      ["docs/guide.md", true],
    ]);
    expect(view(result).finalAnswer).not.toContain("Not merged into the work directory");
    expect(result.status).toBe("completed");
  }, 60_000);
});

describe("one fix round after a failed check", () => {
  /** Runs the three-part plan at width 1; the parser part answers "broken" until its fix round. */
  async function runWithCheck(societyId: string, decide: (call: number) => unknown, extra: Partial<SocietyRuntimeOptions> = {}): Promise<{
    readonly result: SocietyRunResult;
    readonly calls: Record<string, number>;
    readonly checkCalls: number;
    readonly fixes: { readonly assignee: string; readonly reason?: string; readonly previous?: string; readonly inbox: string }[];
  }> {
    const calls: Record<string, number> = {};
    const fixes: { assignee: string; reason?: string; previous?: string; inbox: string }[] = [];
    let checkCalls = 0;
    const result = await runSociety("Write notes, a parser and a review", CANDIDATES, { societyId }, options({
      decompositionProvider: createMockDecompositionProvider(THREE_PARTS),
      workerExecutor: async (input) => {
        calls[input.subtaskId] = (calls[input.subtaskId] ?? 0) + 1;
        const fix = fixRoundOf(input.context);
        if (fix !== undefined) {
          fixes.push({
            assignee: input.assignee,
            ...(fix.reason !== undefined ? { reason: fix.reason } : {}),
            ...(fix.previousArtifact !== undefined ? { previous: fix.previousArtifact } : {}),
            inbox: input.meshInbox,
          });
          return "Parser: fixed, it reads quoted fields.";
        }
        return input.subtaskId === "subtask-2" ? "Parser: broken." : TEXT[input.subtaskId] ?? "";
      },
      completionCheck: () => {
        checkCalls += 1;
        return decide(checkCalls) as { readonly passed: boolean };
      },
      ...extra,
    }));
    return { result, calls, checkCalls, fixes };
  }

  it("a failed check that names a part: one fix round on that part's owner, then the check passes and the run is completed", async () => {
    const { result, calls, checkCalls, fixes } = await runWithCheck("fix-passes", (call) => call === 1
      ? { passed: false, reason: "the parser does not read quoted fields", failedSubtaskIds: ["subtask-2"] }
      : { passed: true });
    const owner = ownersOf(result)["subtask-2"];
    expect(checkCalls).toBe(2);
    expect(calls).toEqual({ "subtask-1": 1, "subtask-2": 2, "subtask-3": 1 });
    expect(fixes).toHaveLength(1);
    expect(fixes[0]?.assignee).toBe(owner);
    expect(fixes[0]?.reason).toBe("the parser does not read quoted fields");
    expect(fixes[0]?.previous).toBe("Parser: broken.");
    expect(fixes[0]?.inbox).toContain("the parser does not read quoted fields");
    expect(view(result).fixRound).toEqual({
      outcome: "ran",
      parts: [{ subtaskId: "subtask-2", memberId: owner, fixed: true }],
      checkPassed: true,
    });
    expect(view(result).completionCheck?.passed).toBe(true);
    expect(decisions(result, "society-fix-round")).toHaveLength(1);
    expect(view(result).finalAnswer).toContain("Parser: fixed");
    expect(view(result).finalAnswer).not.toContain("Parser: broken.");
    expect(result.status).toBe("completed");
  }, 60_000);

  it("the check still fails after the fix round: the run is not completed, the part is named, and there is no second round", async () => {
    const { result, calls, checkCalls } = await runWithCheck("fix-still-fails", () => ({
      passed: false, reason: "the parser still drops quoted fields", failedSubtaskIds: ["subtask-2"],
    }));
    expect(checkCalls).toBe(2);
    expect(calls["subtask-2"]).toBe(2);
    expect(view(result).fixRound?.outcome).toBe("ran");
    expect(view(result).fixRound?.checkPassed).toBe(false);
    expect(view(result).completionCheck?.failedSubtaskIds).toEqual(["subtask-2"]);
    expect(view(result).finalAnswer).toContain("after one fix round on subtask-2");
    expect(view(result).finalAnswer).toContain("the parser still drops quoted fields");
    expect(decisions(result, "society-fix-round")).toHaveLength(1);
    expect(result.status).not.toBe("completed");
  }, 60_000);

  it("a failed check that names no part gets no fix round, and the record says why", async () => {
    const { result, calls, checkCalls } = await runWithCheck("fix-no-part", () => ({ passed: false, reason: "2 of 5 tests fail" }));
    expect(checkCalls).toBe(1);
    expect(calls["subtask-2"]).toBe(1);
    expect(view(result).fixRound?.outcome).toBe("not-run");
    expect(view(result).fixRound?.parts).toEqual([]);
    expect(view(result).fixRound?.reason).toMatch(/named no failing part/);
    expect(result.status).not.toBe("completed");
  }, 60_000);

  it("the fix round stays inside the run's budget: with maxSubtaskRuns used up it does not run, and the record says why", async () => {
    const { result, calls, checkCalls } = await runWithCheck("fix-no-budget", () => ({
      passed: false, reason: "the parser does not read quoted fields", failedSubtaskIds: ["subtask-2"],
    }), { termination: { maxRounds: 10, maxMessages: 200, maxWallClockMs: 60_000, maxStallRounds: 3, perSubtaskMs: 15_000, maxSubtaskRuns: 3 } });
    expect(checkCalls).toBe(1);
    expect(calls["subtask-2"]).toBe(1);
    expect(view(result).fixRound?.outcome).toBe("not-run");
    expect(view(result).fixRound?.reason).toMatch(/maxSubtaskRuns/);
    expect(view(result).fixRound?.parts.map((part) => [part.subtaskId, part.fixed])).toEqual([["subtask-2", false]]);
    expect(result.status).not.toBe("completed");
  }, 60_000);

  it("the fix round asks the host's dispatch admission first: with it closed no fix runs, and the record gives the host's reason", async () => {
    // The host's admission is open while the parts run and closes once they are done (a shared work ledger used up).
    let admissionClosed = false;
    const { result, calls, checkCalls } = await runWithCheck("fix-admission-closed", () => {
      admissionClosed = true;
      return { passed: false, reason: "the parser does not read quoted fields", failedSubtaskIds: ["subtask-2"] };
    }, { getWorkBlockReason: () => (admissionClosed ? "the shared work ledger is used up" : undefined) });
    expect(checkCalls).toBe(1);
    expect(calls).toEqual({ "subtask-1": 1, "subtask-2": 1, "subtask-3": 1 });
    expect(view(result).fixRound?.outcome).toBe("not-run");
    expect(view(result).fixRound?.reason).toContain("the shared work ledger is used up");
    expect(view(result).fixRound?.parts.map((part) => [part.subtaskId, part.fixed])).toEqual([["subtask-2", false]]);
    expect(view(result).finalAnswer).toContain("the shared work ledger is used up");
    expect(result.status).not.toBe("completed");
  }, 60_000);
});
