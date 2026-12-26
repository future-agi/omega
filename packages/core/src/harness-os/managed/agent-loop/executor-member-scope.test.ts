/** Whose call is it: the task's own or its member's? Real managed loop, scripted providers, several tasks in one process. */
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LocalSandboxProvider } from "../../sandbox/local-provider.js";
import { scriptedModel } from "../../../testing.js";
import { createManagedAgentSpec } from "../spec.js";
import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  type ManagedTaskExecutionContext,
} from "../types.js";
import { createAgentLoopExecutor } from "./executor.js";

const scratch: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const usage = { inputTokens: 4, outputTokens: 2, totalTokens: 6 };

/**
 * One task whose own model calls `research` once; the tool asks a member that runs on another model.
 * With `oneModel`, the member shares the task's model. With "alone", the task answers without a member.
 */
async function task(
  id: string,
  inMember: () => Promise<void> = async () => {},
  oneModel?: "with member" | "alone",
) {
  const baseDir = await mkdtemp(path.join(tmpdir(), "omega-member-scope-"));
  scratch.push(baseDir);
  const ask = { toolCalls: [{ id: "call-1", name: "research", arguments: {} }], usage };
  const memberTurns = [
    { toolCalls: [{ id: "call-2", name: "look", arguments: {} }], usage },
    { content: `member ${id}`, usage },
  ];
  const answer = { content: `own ${id}`, usage };
  const own = scriptedModel({
    id: `own-${id}`,
    turns:
      oneModel === "alone"
        ? [answer]
        : oneModel === undefined
          ? [ask, answer]
          : [ask, ...memberTurns, answer],
  });
  const member = scriptedModel({ id: `member-${id}`, turns: memberTurns });
  const servedMembers: unknown[] = [];
  const spec = createManagedAgentSpec({
    id: `agent-${id}`,
    name: id,
    purpose: "Fixture.",
    accountId: "account",
    memoryScope: {
      protocol: "omega-memory-scope-ref/v0",
      id: "scope",
      scope: "process",
      agentId: `agent-${id}`,
    },
    sandboxPolicy: { kind: "local" },
    approvalPolicy: { riskyActions: "deny" },
  });
  const sandbox = new LocalSandboxProvider({ baseDir });
  const workspace = await sandbox.createWorkspace();
  const createdAt = workspace.createdAt;
  const context = {
    task: {
      protocol: OMEGA_AGENT_TASK_PROTOCOL,
      id: `task-${id}`,
      agentId: spec.id,
      ownerAccountId: "account",
      title: id,
      status: "running",
      input: {
        kind: "agent-goal",
        goal: "Ask.",
        ...(oneModel === undefined
          ? {
              subagentModelPolicy: { mode: "allowed-list", modelIds: ["scripted/helper"] },
              subagentModelId: "scripted/helper",
            }
          : { subagentModelPolicy: { mode: "inherit" } }),
      },
      lineage: {
        protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
        treeId: `tree-${id}`,
        rootTaskId: `task-${id}`,
        nodeId: "root",
        kind: "root",
        depth: 0,
        dependencies: [],
      },
      createdAt,
      updatedAt: createdAt,
      cursor: 0,
      approvedStepIndexes: [],
      approvals: [],
      stepResults: [],
      spend: { costUsd: 0, tokens: 0 },
    },
    spec,
    workspace,
    sandbox,
    artifacts: undefined,
    memoryEnabled: false,
    appendMemory: () => {
      throw new Error("unexpected memory");
    },
    recallMemory: async () => ({
      protocol: "omega-memory-pack/v0",
      packedAt: createdAt,
      tokenBudget: 0,
      tokensUsed: 0,
      items: [],
      dropped: [],
    }),
    verify: async () => {
      throw new Error("unexpected verification");
    },
    requestApproval: async () => ({ status: "denied", reason: "fixture" }),
    commitStep: async () => {},
    recordModelAttempt: async () => "created",
    recordModelUsage: async () => "created",
  } as unknown as ManagedTaskExecutionContext;
  const empty = { type: "object" as const, properties: {}, additionalProperties: false };
  const executor = createAgentLoopExecutor({
    provider: own,
    resolveModelProvider: () => member,
    trace: {
      record: (event) => {
        if (event.kind === "model.subagent.served") servedMembers.push(event);
      },
    },
    buildTools: (_provider, _spec, _context, members) => [
      {
        name: "look",
        description: "Look.",
        inputSchema: empty,
        annotations: { readOnly: true, approval: { mode: "never" } },
        execute: async () => {
          await inMember();
          return { seen: true };
        },
      },
      {
        name: "research",
        description: "Ask a member.",
        inputSchema: empty,
        annotations: { readOnly: true },
        execute: async () => {
          const run = await members.run({
            agentId: "helper",
            name: "Helper",
            instructions: "Answer.",
            input: "Fact?",
            toolNames: ["look"],
            sessionId: "helper-1",
          });
          return { answer: String(run.content) };
        },
      },
    ],
  });
  return { own, member, servedMembers, run: () => executor.executeTask(context) };
}

/** Every task got both its own turns from its own model and both member turns from its member's model. */
async function expectOwnRoutes(
  one: Awaited<ReturnType<typeof task>>,
  outcome: Awaited<ReturnType<Awaited<ReturnType<typeof task>>["run"]>>,
  id: string,
) {
  expect(outcome.kind).toBe("completed");
  expect([one.own.requests.length, one.member.requests.length]).toEqual([2, 2]);
  expect(JSON.stringify(outcome)).toContain(`own ${id}`);
  expect(JSON.stringify(one.own.requests[1])).toContain(`member ${id}`);
}

describe("managed executor: the member scope of a task", () => {
  it("sends the calls of parallel tasks to their own models", async () => {
    let waiting = 0;
    let open!: () => void;
    const all = new Promise<void>((resolve) => {
      open = resolve;
    });
    // Every member stands in its tool until the members of all tasks do.
    const meet = async () => {
      waiting += 1;
      if (waiting === 4) open();
      await all;
    };
    const tasks = await Promise.all(["a", "b", "c", "d"].map((id) => task(id, meet)));
    const outcomes = await Promise.all(tasks.map((one) => one.run()));
    expect(waiting).toBe(4);
    for (const [index, id] of ["a", "b", "c", "d"].entries())
      await expectOwnRoutes(tasks[index]!, outcomes[index]!, id);
  });

  it("does not take a whole task that a member starts for that member, nor lose the member after it", async () => {
    const inner = await task("inner");
    let innerOutcome: Awaited<ReturnType<typeof inner.run>> | undefined;
    const outer = await task("outer", async () => {
      innerOutcome = await inner.run();
    });
    const outcome = await outer.run();
    await expectOwnRoutes(inner, innerOutcome!, "inner");
    await expectOwnRoutes(outer, outcome, "outer");
  });

  it("does not count the calls of a task as calls of the member that started it", async () => {
    const inner = await task("inner", undefined, "alone");
    let innerOutcome: Awaited<ReturnType<typeof inner.run>> | undefined;
    const outer = await task(
      "outer",
      async () => {
        innerOutcome = await inner.run();
      },
      "with member",
    );
    expect((await outer.run()).kind).toBe("completed");
    expect(innerOutcome?.kind).toBe("completed");
    expect([inner.own.requests.length, outer.own.requests.length]).toEqual([1, 4]);
    expect(inner.servedMembers).toEqual([]);
    // One call of the member before the inner task, and one after it.
    expect(outer.servedMembers).toHaveLength(2);
  });

  it("switches on no further AsyncLocalStorage for a further task", async () => {
    await (await task("warm")).run();
    const storages = new Set<unknown>();
    const run = AsyncLocalStorage.prototype.run;
    vi.spyOn(AsyncLocalStorage.prototype, "run").mockImplementation(function (
      this: AsyncLocalStorage<unknown>,
      ...args
    ) {
      storages.add(this);
      return Reflect.apply(run, this, args);
    });
    await (await task("first")).run();
    const afterOne = storages.size;
    for (let index = 0; index < 5; index += 1) await (await task(`more-${index}`)).run();
    expect(afterOne).toBeGreaterThan(0);
    expect(storages.size).toBe(afterOne);
  });
});
