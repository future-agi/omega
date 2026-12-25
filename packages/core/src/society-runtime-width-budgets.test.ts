/**
 * `termination.maxMessages` above `maxConcurrentSubtasks` 1. A pooled wave used to start every member before any had
 * posted its delegation message, so a wave ran past the budget with no `terminatedBy`. A dispatch whose delegation is
 * not posted yet now counts against the budget until it is posted, or until it settles without posting one.
 *
 * No model calls: members are plain executors and the planner is the mock.
 */

import { describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  runSociety,
  type SocietyCandidate,
  type SocietyRuntimeOptions,
} from "./society-runtime.js";
import { runNamedTeam } from "./named-team.js";
import type { ModelProvider } from "./types.js";

const MEMBERS: readonly SocietyCandidate[] = [
  { id: "researcher-1", name: "Researcher", capabilities: "research explore evidence" },
  { id: "implementer-1", name: "Implementer", capabilities: "implement write build" },
  { id: "critic-1", name: "Critic", capabilities: "review critique risks" },
  { id: "tester-1", name: "Tester", capabilities: "verify test check" },
];
const ROLES = ["explore", "implement", "review", "verify"];

interface Part {
  readonly id: string;
  readonly objective: string;
  readonly role: string;
  readonly dependsOn: string[];
  readonly successCriterion: string;
}
const parts = (count: number): Part[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `subtask-${index + 1}`,
    objective: `Part ${index + 1}`,
    role: ROLES[index % ROLES.length]!,
    dependsOn: [],
    successCriterion: `part ${index + 1} supplied`,
  }));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Outcome {
  readonly started: number;
  readonly peak: number;
  readonly status: string;
  readonly terminatedBy: string | undefined;
}

async function run(
  plan: Part[],
  width: number | undefined,
  termination: NonNullable<SocietyRuntimeOptions["termination"]>,
  fail: ReadonlySet<string> = new Set(),
): Promise<Outcome & { readonly ran: string[] }> {
  let started = 0;
  let running = 0;
  let peak = 0;
  const ran: string[] = [];
  const result = await runSociety(
    "Answer the question",
    MEMBERS,
    {},
    {
      decompositionProvider: createMockDecompositionProvider(plan),
      workerExecutor: async ({ subtaskId }) => {
        started += 1;
        running += 1;
        peak = Math.max(peak, running);
        ran.push(subtaskId);
        try {
          await sleep(5);
          if (fail.has(subtaskId)) throw new Error(`${subtaskId} failed`);
          return `artifact-${subtaskId}`;
        } finally {
          running -= 1;
        }
      },
      termination: { maxWallClockMs: 30_000, perSubtaskMs: 5_000, ...termination },
      ...(width !== undefined ? { maxConcurrentSubtasks: width } : {}),
    },
  );
  return {
    started,
    peak,
    status: result.status,
    terminatedBy: result.terminatedBy,
    ran: ran.sort(),
  };
}

describe("runSociety: maxMessages above maxConcurrentSubtasks 1", () => {
  it("starts the same members at width 2 and 4 as at width 1, and names the budget", async () => {
    for (const maxMessages of [1, 2, 3]) {
      const sequential = await run(parts(4), undefined, { maxMessages });
      expect(sequential).toMatchObject({
        started: maxMessages,
        status: "partial",
        terminatedBy: `maxMessages:${maxMessages}`,
      });
      for (const width of [2, 4]) {
        const pooled = await run(parts(4), width, { maxMessages });
        expect({ width, ...pooled, peak: undefined }).toEqual({
          width,
          ...sequential,
          peak: undefined,
        });
        expect(pooled.peak).toBeLessThanOrEqual(Math.min(width, maxMessages));
      }
    }
  });

  it("still runs a whole wave at once when the budget has room", async () => {
    expect(await run(parts(4), 4, { maxMessages: 1000 })).toEqual({
      started: 4,
      peak: 4,
      status: "completed",
      terminatedBy: undefined,
      ran: ["subtask-1", "subtask-2", "subtask-3", "subtask-4"],
    });
  });

  it("counts a posted delegation once: 8 parts with a budget of 10 all run at width 4", async () => {
    const pooled = await run(parts(8), 4, { maxMessages: 10 });
    expect(pooled).toMatchObject({
      started: 8,
      peak: 4,
      status: "completed",
      terminatedBy: undefined,
    });
    // A budget of 6 stops 8 parts after 6 at either width.
    expect(await run(parts(8), 4, { maxMessages: 6 })).toMatchObject({
      started: 6,
      status: "partial",
      terminatedBy: "maxMessages:6",
    });
    expect(await run(parts(8), undefined, { maxMessages: 6 })).toMatchObject({
      started: 6,
      status: "partial",
      terminatedBy: "maxMessages:6",
    });
  });

  it("releases the reservation of a dispatch that never posts (a failed dependency), as width 1 would", async () => {
    // Wave 1: subtask-1 fails, subtask-2 is done (2 messages). Wave 2: subtask-3 needs subtask-1, so it fails at
    // dispatch without a message; subtask-4 and subtask-5 need subtask-2 and post the 3rd and 4th of 4.
    const plan: Part[] = [
      ...parts(2),
      {
        id: "subtask-3",
        objective: "Part 3",
        role: "review",
        dependsOn: ["subtask-1"],
        successCriterion: "part 3 supplied",
      },
      {
        id: "subtask-4",
        objective: "Part 4",
        role: "verify",
        dependsOn: ["subtask-2"],
        successCriterion: "part 4 supplied",
      },
      {
        id: "subtask-5",
        objective: "Part 5",
        role: "explore",
        dependsOn: ["subtask-2"],
        successCriterion: "part 5 supplied",
      },
    ];
    const fail = new Set(["subtask-1"]);
    const sequential = await run(plan, undefined, { maxMessages: 4 }, fail);
    expect(sequential.ran).toEqual(["subtask-1", "subtask-2", "subtask-4", "subtask-5"]);
    for (const width of [2, 3]) {
      const pooled = await run(plan, width, { maxMessages: 4 }, fail);
      expect(pooled.ran).toEqual(sequential.ran);
      expect({ status: pooled.status, terminatedBy: pooled.terminatedBy }).toEqual({
        status: sequential.status,
        terminatedBy: sequential.terminatedBy,
      });
    }
  });

  it("names maxMessages in terminatedBy when members' own asks took a wave past the budget, even if every part completed", async () => {
    // Three parts, maxMessages 4. Part 2 asks a peer (2 messages) once part 1 has returned. At width 1, part 3 is refused
    // at its dispatch (4 of 4 used). At width 2, part 3 was admitted while part 2 was still working, so the wave ends
    // with 5 messages: every part completed and the run says the budget was passed. Above width 1 the answer waits until
    // part 3 has started, so part 3 is always admitted before the reply is counted, however slow the machine.
    const outcome = async (width: number | undefined) => {
      let partOneReturned: () => void = () => {};
      const partOneDone = new Promise<void>((resolve) => {
        partOneReturned = resolve;
      });
      let partThreeStarted: () => void = () => {};
      const partThreeRunning = new Promise<void>((resolve) => {
        partThreeStarted = resolve;
      });
      const ran: string[] = [];
      const answers: ModelProvider = {
        id: "answers",
        supports: ["text"],
        billing: "free",
        async generate() {
          await (width === undefined ? sleep(20) : partThreeRunning);
          return { content: "the answer" };
        },
      };
      const result = await runSociety(
        "Answer the question",
        MEMBERS.slice(0, 3),
        {},
        {
          decompositionProvider: createMockDecompositionProvider(parts(3)),
          askMember: true,
          workerProvider: answers,
          workerExecutor: async ({ subtaskId, context }) => {
            ran.push(subtaskId);
            if (subtaskId === "subtask-3") partThreeStarted();
            if (subtaskId === "subtask-1") {
              partOneReturned();
              return "part 1";
            }
            if (subtaskId === "subtask-2") {
              await partOneDone;
              await context.askMember?.(context.askMemberPeers![0]!.id, "What did you find?");
            }
            return subtaskId;
          },
          termination: { maxWallClockMs: 30_000, perSubtaskMs: 5_000, maxMessages: 4 },
          ...(width !== undefined ? { maxConcurrentSubtasks: width } : {}),
        },
      );
      return { ran: ran.sort(), status: result.status, terminatedBy: result.terminatedBy };
    };
    expect(await outcome(undefined)).toEqual({
      ran: ["subtask-1", "subtask-2"],
      status: "partial",
      terminatedBy: "maxMessages:4",
    });
    expect(await outcome(2)).toEqual({
      ran: ["subtask-1", "subtask-2", "subtask-3"],
      status: "completed",
      terminatedBy: "maxMessages:4",
    });
  });
});

describe("runNamedTeam: limits.maxMessages above maxConcurrentSubtasks 1", () => {
  it("runs the same members at width 4 as at width 1", async () => {
    const outcome = async (width: number | undefined, maxMessages: number) => {
      let started = 0;
      const result = await runNamedTeam("team-1", "Answer the question", {
        loadTeam: async () => ({ id: "team-1", name: "Team", members: MEMBERS }),
        executeMember: async (_memberId, input) => {
          if (input.kind === "integration") return "integrated";
          started += 1;
          await sleep(5);
          return `artifact-${input.subtaskId}`;
        },
        planner: { decompositionProvider: createMockDecompositionProvider(parts(4)) },
        limits: { maxWallClockMs: 30_000, perSubtaskMs: 5_000, maxMessages },
        ...(width !== undefined ? { maxConcurrentSubtasks: width } : {}),
      });
      return { started, status: result.status };
    };
    for (const maxMessages of [1, 2]) {
      const sequential = await outcome(undefined, maxMessages);
      expect(sequential).toEqual({ started: maxMessages, status: "partial" });
      expect(await outcome(4, maxMessages)).toEqual(sequential);
    }
  });
});
