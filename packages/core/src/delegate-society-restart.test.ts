/**
 * A server is stopped while the helpers of a hand-off work, and starts again. Their records are open, and the same call comes once
 * more: the records are ended, and no helper is started a second time.
 */
import { describe, expect, it } from "vitest";
import {
  createDelegateSocietyTool,
  type DelegateSocietyEarlierRecord,
  type DelegateSocietyOptions,
} from "./delegate-society-tool.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

type Status = "running" | "completed" | "failed" | "canceled";
interface Saved {
  readonly record: DelegateSocietyEarlierRecord;
  status: Status;
  evidence?: string;
}

/** What outlives the process: the durable task tree of a host, as a managed server keeps it. */
class Store {
  readonly saved = new Map<string, Saved>();
  readonly ends: string[] = [];
  delegation: string | undefined;

  hooks(): Pick<
    DelegateSocietyOptions,
    "beforeNode" | "afterNode" | "beforeMemberTask" | "afterMemberTask"
  > {
    const start = (id: string, record: DelegateSocietyEarlierRecord): void => {
      const known = this.saved.get(id);
      if (known !== undefined && known.status !== "running")
        throw new Error(`${id} cannot start from ${known.status}`);
      this.saved.set(id, known ?? { record, status: "running" });
    };
    const end = (id: string, outcome: string, evidence: string): void => {
      this.ends.push(id);
      Object.assign(this.saved.get(id)!, {
        status: outcome === "succeeded" ? "completed" : outcome,
        evidence,
      });
    };
    return {
      beforeNode: ({ nodeId, parentId, goal }) => {
        start(nodeId, {
          kind: "node",
          nodeId,
          goal,
          ...(parentId !== undefined ? { parentId } : {}),
        });
      },
      afterNode: ({ nodeId, outcome, evidenceSummary }) => {
        end(nodeId, outcome, evidenceSummary);
      },
      beforeMemberTask: ({ nodeId, taskId, subtaskId, objective }) => {
        start(taskId, { kind: "member", nodeId, taskId, subtaskId, objective });
      },
      afterMemberTask: ({ taskId, outcome, evidenceSummary }) => {
        end(taskId, outcome, evidenceSummary);
      },
    };
  }

  /** The gate of a host that knows what an earlier process left. */
  gate(): NonNullable<DelegateSocietyOptions["fanOutAdmissionGate"]> {
    return async (id) => {
      this.delegation ??= id;
      const earlier = [...this.saved.values()].map(
        ({ record, status, evidence }) =>
          ({
            ...record,
            ...(status === "running"
              ? {}
              : {
                  outcome: status,
                  ...(evidence !== undefined ? { evidenceSummary: evidence } : {}),
                }),
          }) as DelegateSocietyEarlierRecord,
      );
      return { admitted: this.delegation === id, earlier };
    };
  }

  statuses(): Status[] {
    return [...this.saved.values()].map(({ status }) => status);
  }
}

const child = (id: string) => ({
  id,
  goal: `Read the file ${id}.txt and report it.`,
  role: "explore",
  independent: true,
  scope: [`${id}.txt`],
  successCriterion: `exactly "answer of ${id}"`,
});
const call = (callId: string): JsonObject =>
  ({
    task: "Read two files.",
    children: [child("a"), child("b")],
    callId,
  }) as unknown as JsonObject;

function life(
  store: Store,
  started: string[],
  more: Partial<DelegateSocietyOptions> = {},
  hangs: (id: string) => boolean = () => false,
) {
  return createDelegateSocietyTool({
    workerProvider: {
      id: "nobody",
      supports: ["text"],
      billing: "free",
      generate: async () => ({ content: "x" }),
    },
    maxConcurrentSubtasks: 2,
    memberWorkspaceIsolation: "read-only-lanes",
    fanOutAdmission: true,
    ...store.hooks(),
    fanOutAdmissionGate: store.gate(),
    workerExecutor: async ({ subtaskId }) => {
      started.push(subtaskId);
      if (hangs(subtaskId)) await new Promise(() => undefined);
      return `answer of ${subtaskId}`;
    },
    ...more,
  });
}
const run = async (tool: ReturnType<typeof life>, input: JsonObject) =>
  (await tool.execute(input, {} as ToolExecutionContext)) as JsonObject;

/** A first process that is stopped once `ready` says so: its call never returns. */
async function stopped(
  store: Store,
  hangs: (id: string) => boolean,
  ready: () => boolean,
): Promise<string[]> {
  const started: string[] = [];
  void run(life(store, started, {}, hangs), call("call-1"));
  for (let tries = 0; tries < 200 && !(started.length === 2 && ready()); tries += 1)
    await new Promise((resolve) => setTimeout(resolve, 10));
  expect(started.sort()).toEqual(["a", "b"]);
  return started;
}

describe("a hand-off that a restart interrupted", () => {
  it("ends every open record, members first, and starts no helper a second time", async () => {
    const store = new Store(),
      again: string[] = [];
    await stopped(
      store,
      () => true,
      () => true,
    );
    expect(store.statuses()).toEqual(["running", "running", "running"]);
    const result = await run(life(store, again), call("call-1"));
    expect(again).toEqual([]);
    expect(store.statuses()).toEqual(["failed", "failed", "failed"]);
    expect(store.saved.get(store.ends.at(-1)!)!.record.kind).toBe("node");
    expect(result).toMatchObject({
      ok: false,
      executionSucceeded: false,
      control: "return_to_root",
      admission: { decision: "rejected", reason: "interrupted-delegation", admittedChildCount: 0 },
      earlierHelpers: [
        { id: "a", status: "interrupted" },
        { id: "b", status: "interrupted" },
      ],
    });
    expect(result["message"]).toMatch(
      /helpers were NOT started again: 0 had finished and 2 had not/u,
    );
    expect(result).not.toHaveProperty("unsettledRecords");
  });

  it("keeps what a finished helper left, and ends only the other", async () => {
    const store = new Store(),
      again: string[] = [];
    await stopped(
      store,
      (id) => id === "b",
      () => store.statuses().includes("completed"),
    );
    const result = await run(life(store, again), call("call-1"));
    expect(again).toEqual([]);
    expect(store.statuses().sort()).toEqual(["completed", "failed", "failed"]);
    expect(result["earlierHelpers"]).toEqual([
      { id: "a", status: "completed", evidence: expect.stringContaining("answer of a") },
      {
        id: "b",
        status: "interrupted",
        evidence: expect.stringContaining("was not started again"),
      },
    ]);
    // Once more, as after a second restart: nothing is open, nothing ends twice, and still nobody starts.
    const ends = store.ends.length;
    expect(await run(life(store, again), call("call-1"))).toMatchObject({
      admission: { reason: "interrupted-delegation" },
      earlierHelpers: [{ status: "completed" }, { status: "failed" }],
    });
    expect([again, store.ends.length]).toEqual([[], ends]);
  });

  it("ends them too when the agent hands off anew after the restart, by another call", async () => {
    const store = new Store(),
      again: string[] = [];
    await stopped(
      store,
      () => true,
      () => true,
    );
    expect(await run(life(store, again), call("call-2"))).toMatchObject({
      admission: { reason: "interrupted-delegation" },
    });
    expect([again, store.statuses()]).toEqual([[], ["failed", "failed", "failed"]]);
    // From now on it is only a second delegation, which the task may not have.
    expect(await run(life(store, again), call("call-3"))).toMatchObject({
      admission: { reason: "delegation-limit" },
    });
    expect(again).toEqual([]);
  });

  it("ends nodes before their parents, with the depth of each", async () => {
    const ended: [string, number][] = [];
    const node = (nodeId: string, parentId?: string): DelegateSocietyEarlierRecord => ({
      kind: "node",
      nodeId,
      goal: nodeId,
      ...(parentId !== undefined ? { parentId } : {}),
    });
    const tool = life(new Store(), [], {
      fanOutAdmissionGate: async () => ({
        admitted: true,
        earlier: [
          node("root", "the-host-task"),
          node("leaf", "middle"),
          node("middle", "root"),
          { kind: "member", nodeId: "leaf", taskId: "t", subtaskId: "s", objective: "o" },
        ],
      }),
      afterNode: ({ nodeId, depth }) => {
        ended.push([nodeId, depth]);
      },
      afterMemberTask: ({ taskId, depth }) => {
        ended.push([taskId, depth]);
      },
    });
    await run(tool, call("call-1"));
    expect(ended).toEqual([
      ["t", 2],
      ["leaf", 2],
      ["middle", 1],
      ["root", 0],
    ]);
  });

  it("ends the others when the host cannot end one, says which, and starts nobody", async () => {
    const store = new Store(),
      again: string[] = [];
    await stopped(
      store,
      () => true,
      () => true,
    );
    const { afterMemberTask } = store.hooks();
    const result = await run(
      life(store, again, {
        afterMemberTask: async (input) => {
          if (input.subtaskId === "a") throw new Error("disk full");
          await afterMemberTask!(input);
        },
      }),
      call("call-1"),
    );
    expect([again, store.statuses().filter((status) => status === "running")]).toEqual([
      [],
      ["running"],
    ]);
    expect(result["unsettledRecords"]).toHaveLength(1);
    expect(result["message"]).toMatch(/could not end 1 of their open records/u);
  });

  it.each([
    ["a plain yes", async () => true],
    ["a yes without records", async () => ({ admitted: true, earlier: [] })],
  ] as const)("runs the hand-off after %s", async (_name, gate) => {
    const started: string[] = [];
    const result = await run(
      life(new Store(), started, { fanOutAdmissionGate: gate }),
      call("call-1"),
    );
    expect(started.sort()).toEqual(["a", "b"]);
    expect(result["completedMemberCount"]).toBe(2);
  });

  it("starts nobody when the gate's answer cannot be read", async () => {
    const started: string[] = [];
    for (const answer of [
      undefined,
      {},
      { admitted: "yes" },
      { admitted: true, earlier: "none" },
    ]) {
      expect(
        await run(
          life(new Store(), started, { fanOutAdmissionGate: async () => answer as never }),
          call("call-1"),
        ),
      ).toMatchObject({ admission: { reason: "admission-gate-failed" } });
    }
    expect(started).toEqual([]);
  });
});
