import {
  createSwarmDispatchExecutor,
  createSwarmHubDispatchClient,
  type SocietyWorkerExecutorContext,
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { createSwarmHub, type SwarmHub, type SwarmLease } from "./swarm.js";

const hubs: SwarmHub[] = [];
afterEach(() => {
  for (const hub of hubs.splice(0)) hub.close();
});

function context(
  id: string,
  role: string,
  extra: Partial<SocietyWorkerExecutorContext> = {},
): SocietyWorkerExecutorContext {
  return {
    subtask: { id, role, successCriterion: "done", dependsOn: [] },
    meshInbox: "",
    dependencyHandoffs: [],
    dependencyContext: "",
    recalledMemory: "",
    adoptedCapabilities: "",
    ...extra,
  };
}

async function leaseNext(
  hub: SwarmHub,
  swarmId: string,
  labels?: Record<string, string>,
): Promise<SwarmLease> {
  for (;;) {
    const lease = await hub.lease({
      swarmId,
      workerId: "worker-1",
      waitMs: 20,
      ...(labels === undefined ? {} : { labels }),
    });
    if (lease !== undefined) return lease;
  }
}

describe("remote society members on the swarm hub", () => {
  it("runs each subtask once per idempotency key and returns its result to the society", async () => {
    const hub = createSwarmHub();
    hubs.push(hub);
    const client = createSwarmHubDispatchClient(hub, { pollMs: 5 });
    const execute = createSwarmDispatchExecutor(client, { swarmId: "swarm-a" });
    const run = (subtaskId: string) =>
      execute({
        societyId: "society",
        nodeId: "root",
        subtaskId,
        objective: `objective ${subtaskId}`,
        assignee: "member",
        meshInbox: "",
        context: context(subtaskId, "implement", {
          askMember: async (memberId, question) => ({ memberId, reply: `answer to ${question}` }),
        }),
      });
    const runs = [run("a"), run("b"), run("a"), run("c")];

    const worked: string[] = [];
    while (worked.length < 3) {
      const lease = await leaseNext(hub, "swarm-a", { role: "implement" });
      expect(lease.item.kind).toBe("society.subtask");
      expect(lease.item.maxAttempts).toBe(2); // retries: three runs at most
      const asked =
        lease.item.subtaskId === "b"
          ? await client.relay(lease.item.idempotencyKey, {
              kind: "ask",
              memberId: "critic",
              question: "why",
            })
          : undefined;
      hub.complete({
        swarmId: "swarm-a",
        leaseId: lease.leaseId,
        fence: lease.fence,
        result: {
          artifact: `${String(lease.item.payload.objective)}${asked === undefined ? "" : ` / ${asked.reply}`}`,
        },
      });
      worked.push(lease.item.idempotencyKey);
    }

    await expect(Promise.all(runs)).resolves.toEqual([
      "objective a",
      "objective b / answer to why",
      "objective a",
      "objective c",
    ]);
    expect(worked.sort()).toEqual(["swarm-a/root/a", "swarm-a/root/b", "swarm-a/root/c"]);
    expect(hub.results("swarm-a").map((result) => result.status)).toEqual(["done", "done", "done"]);
    expect(
      await hub.lease({ swarmId: "swarm-a", workerId: "worker-1", waitMs: 0 }),
    ).toBeUndefined();
  });

  it("runs parts whose ids are too long for the hub, each as its own member", async () => {
    const hub = createSwarmHub();
    hubs.push(hub);
    const execute = createSwarmDispatchExecutor(createSwarmHubDispatchClient(hub, { pollMs: 5 }), {
      swarmId: "swarm-long",
    });
    const long = "compare-the-limiters-".repeat(20);
    const ids = [`${long}1`, `${long}2`, "two\nlines"];
    const runs = ids.map((id) =>
      execute({
        societyId: "society",
        subtaskId: id,
        objective: `objective ${ids.indexOf(id)}`,
        assignee: "member",
        meshInbox: "",
        context: context(id, "implement"),
      }),
    );
    for (const _ of ids) {
      const { leaseId, fence, item } = await leaseNext(hub, "swarm-long");
      const artifact = String(item.payload.objective);
      hub.complete({ swarmId: "swarm-long", leaseId, fence, result: { artifact } });
    }
    expect(await Promise.all(runs)).toEqual(["objective 0", "objective 1", "objective 2"]);
  });

  it("keeps a finished answer for the member that waits to join it, whatever the operator retries", async () => {
    const hub = createSwarmHub();
    hubs.push(hub);
    const swarmId = "swarm-join";
    const add = (subtaskId: string, payload: Parameters<SwarmHub["enqueue"]>[0]["payload"]) =>
      hub.enqueue({ swarmId, nodeId: "root", subtaskId, kind: "society.subtask", payload });
    add("a", { objective: "a" });
    const { leaseId, fence } = await leaseNext(hub, swarmId);
    hub.complete({ swarmId, leaseId, fence, result: { artifact: "answer a" } });
    const [{ sequence }] = hub.results(swarmId) as [{ sequence: number }];
    add("join", { objective: "join", meshInbox: [{ answer: sequence, from: 0, to: 8 }] });

    const retry = {
      swarmId,
      scope: "member",
      targetId: "a",
      action: "retry",
      actor: "op",
    } as const;
    expect(hub.control({ ...retry, reason: "look again" })).toMatchObject({
      status: "not_running",
    });
    add("a", { objective: "a" }); // the planner names it again: the same key never runs twice
    const join = await leaseNext(hub, swarmId);
    expect(join.item.subtaskId).toBe("join");
    expect(
      hub.answers({ swarmId, workerId: "worker-1", leaseId: join.leaseId, fence: join.fence }),
    ).toEqual(["answer a"]);
  });

  it("retries a lost worker's subtask and still settles the member once", async () => {
    const hub = createSwarmHub();
    hubs.push(hub);
    const execute = createSwarmDispatchExecutor(createSwarmHubDispatchClient(hub, { pollMs: 5 }), {
      swarmId: "swarm-b",
    });
    const result = execute({
      societyId: "society",
      subtaskId: "a",
      objective: "objective a",
      assignee: "member",
      meshInbox: "",
      context: context("a", "review"),
    });

    expect(
      await hub.lease({
        swarmId: "swarm-b",
        workerId: "worker-1",
        waitMs: 50,
        labels: { role: "implement" },
      }),
    ).toBeUndefined();
    const first = await leaseNext(hub, "swarm-b", { role: "review" });
    hub.fail({
      swarmId: "swarm-b",
      leaseId: first.leaseId,
      fence: first.fence,
      error: "worker_lost",
      retryable: true,
    });
    const second = await leaseNext(hub, "swarm-b");
    expect(second.item.idempotencyKey).toBe(first.item.idempotencyKey);
    expect(second.item.attempts).toBe(1);
    hub.complete({
      swarmId: "swarm-b",
      leaseId: second.leaseId,
      fence: second.fence,
      result: { artifact: "second worker" },
    });

    await expect(result).resolves.toBe("second worker");
  });

  it("offers a member given back unrun to another worker first, and counts no run", async () => {
    const hub = createSwarmHub();
    hubs.push(hub);
    const swarmId = "swarm-back";
    const add = (subtaskId: string) =>
      hub.enqueue({
        swarmId,
        nodeId: "root",
        subtaskId,
        kind: "society.subtask",
        payload: { objective: subtaskId },
      });
    const next = async (workerId: string) => (await hub.lease({ swarmId, workerId, waitMs: 0 }))!;
    add("a");
    add("b");
    const first = await next("away");
    const { leaseId, fence } = first;
    hub.fail({ swarmId, leaseId, fence, error: "connection refused", notRun: true });
    expect(hub.results(swarmId)).toEqual([]);

    const second = await next("away");
    expect(second.item.id).not.toBe(first.item.id); // another member while there is one
    hub.fail({
      swarmId,
      leaseId: second.leaseId,
      fence: second.fence,
      error: "connection refused",
      notRun: true,
    });
    const taken = [await next("away"), await next("healthy")];
    expect(taken.map(({ item }) => item.id).sort()).toEqual([first.item.id, second.item.id].sort());
    expect(taken.map(({ item }) => item.attempts)).toEqual([0, 0]);
  });

  it("fails a member that only another worker could run when no such worker is there", async () => {
    let at = 1_000;
    const hub = createSwarmHub({ now: () => at });
    hubs.push(hub);
    const swarmId = "swarm-lone";
    for (const [subtaskId, labels] of [["a"], ["b"], ["c", { gpu: "yes" }]] as const)
      hub.enqueue({
        swarmId,
        nodeId: "root",
        subtaskId,
        kind: "society.subtask",
        payload: { objective: subtaskId },
        ...(labels === undefined ? {} : { labels }),
      });
    const labels = { gpu: "yes" };
    const next = async (workerId: string, offered?: Record<string, string>) =>
      (await hub.lease({ swarmId, workerId, waitMs: 0, ...(offered && { labels: offered }) }))!;
    const refuse = ({ leaseId, fence }: SwarmLease): string =>
      hub.fail({ swarmId, leaseId, fence, error: "401", notRun: true, otherWorker: true }).state;

    expect(refuse(await next("refused", labels))).toBe("queued"); // another worker may still come
    const busy = await next("healthy");
    at += 25_000;
    hub.heartbeat({ swarmId, workerId: "healthy", leases: [busy] });
    at += 25_000;
    const left = [await next("refused", labels), await next("refused", labels)];
    const [forAny, forGpu] =
      left[0]!.item.subtaskId === "c" ? [left[1]!, left[0]!] : [left[0]!, left[1]!];
    expect(refuse(forAny)).toBe("queued"); // the other worker is busy, and takes it later
    expect(refuse(forGpu)).toBe("failed"); // nobody else has what it needs
    expect(hub.results(swarmId)).toMatchObject([{ status: "failed", error: "401" }]);

    refuse(busy); // the other worker is refused too
    at += 30_000;
    expect(refuse(await next("refused"))).toBe("failed");
  });

  it("does not retry a failure the member declared", async () => {
    const hub = createSwarmHub();
    hubs.push(hub);
    const execute = createSwarmDispatchExecutor(createSwarmHubDispatchClient(hub, { pollMs: 5 }), {
      swarmId: "swarm-c",
    });
    const result = execute({
      societyId: "society",
      subtaskId: "a",
      objective: "objective a",
      assignee: "member",
      meshInbox: "",
      context: context("a", "review"),
    });
    const lease = await leaseNext(hub, "swarm-c");
    hub.fail({
      swarmId: "swarm-c",
      leaseId: lease.leaseId,
      fence: lease.fence,
      error: "the member could not finish",
      retryable: true,
    });

    await expect(result).rejects.toThrow("The swarm subtask failed: the member could not finish.");
    expect(
      await hub.lease({ swarmId: "swarm-c", workerId: "worker-1", waitMs: 0 }),
    ).toBeUndefined();
  });
});
