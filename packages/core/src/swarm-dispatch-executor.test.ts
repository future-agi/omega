import { describe, expect, it } from "vitest";
import type { SocietyWorkerExecutorContext } from "./society-runtime.js";
import type { JsonObject } from "./types.js";
import {
  createSwarmDispatchExecutor,
  createSwarmHubDispatchClient,
  createSwarmRelayExchange,
  createSwarmRelayPort,
  parseSwarmRelayAnswer,
  parseSwarmRelayAsk,
  type SwarmDispatchExecutorInput,
  type SwarmDispatchHubClient,
  type SwarmDispatchRequest,
  type SwarmHubPort,
  type SwarmHubResult,
  type SwarmMemberRelay,
  type SwarmRelayAnswer,
} from "./swarm-dispatch-executor.js";

function contextFor(
  id: string,
  extra: Partial<SocietyWorkerExecutorContext> = {},
): SocietyWorkerExecutorContext {
  return {
    subtask: { id, role: "implement", successCriterion: "done", dependsOn: [] },
    meshInbox: "",
    dependencyHandoffs: [],
    dependencyContext: "",
    recalledMemory: "",
    adoptedCapabilities: "",
    ...extra,
  };
}

function inputFor(
  subtaskId: string,
  extra: Partial<SwarmDispatchExecutorInput> = {},
): SwarmDispatchExecutorInput {
  return {
    societyId: "society",
    nodeId: "node",
    subtaskId,
    objective: `do ${subtaskId}`,
    assignee: "worker",
    meshInbox: "",
    context: contextFor(subtaskId),
    ...extra,
  };
}

/** A hub that answers every item at once. */
function instantHub(requests: SwarmDispatchRequest[]): SwarmDispatchHubClient {
  return {
    enqueue: (request) => void requests.push(request),
    waitForResult: async (request) => ({ artifact: `artifact of ${request.idempotencyKey}` }),
  };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("createSwarmDispatchExecutor", () => {
  it("enqueues a society.subtask under the swarm/node/subtask key with role labels and JSON-only input", async () => {
    const requests: SwarmDispatchRequest[] = [];
    const execute = createSwarmDispatchExecutor(instantHub(requests), { swarmId: "swarm-1" });
    const input = inputFor("task-7", {
      context: contextFor("task-7", { askMember: async (memberId) => ({ memberId, reply: "hi" }) }),
      signal: new AbortController().signal,
    });

    await expect(execute(input)).resolves.toBe("artifact of swarm-1/node/task-7");
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request).toMatchObject({
      kind: "society.subtask",
      swarmId: "swarm-1",
      nodeId: "node",
      subtaskId: "task-7",
      idempotencyKey: "swarm-1/node/task-7",
      requires: { role: "implement" },
      maxAttempts: 2, // two more runs after the first
    });
    expect(request!.payload).toMatchObject({
      objective: "do task-7",
      subtask: { id: "task-7", role: "implement" },
      relay: { ask: true, delegate: false },
    });
    // No closure or signal reaches the hub: the payload survives a JSON round trip unchanged.
    expect(JSON.parse(JSON.stringify(request!.payload))).toEqual(request!.payload);
  });

  it("dispatches each key exactly once, even when the runtime calls it again", async () => {
    const requests: SwarmDispatchRequest[] = [];
    const execute = createSwarmDispatchExecutor(instantHub(requests), { swarmId: "s" });
    const results = await Promise.all([
      execute(inputFor("a")),
      execute(inputFor("a")),
      execute(inputFor("b")),
    ]);
    await execute(inputFor("a"));

    expect(results).toEqual([
      "artifact of s/node/a",
      "artifact of s/node/a",
      "artifact of s/node/b",
    ]);
    expect(requests.map((request) => request.idempotencyKey)).toEqual(["s/node/a", "s/node/b"]);
  });

  it("gives a fix round, a peer-review round and each debater its own key", async () => {
    const requests: SwarmDispatchRequest[] = [];
    const execute = createSwarmDispatchExecutor(instantHub(requests), { swarmId: "s" });
    await execute(inputFor("a"));
    await execute(inputFor("a", { context: contextFor("a", { fixRound: { reason: "failed" } }) }));
    await execute(
      inputFor("a", {
        context: contextFor("a", { peerReview: { round: 1, peerId: "p", draft: "d", reply: "r" } }),
      }),
    );
    const debate = { round: 1, rounds: 2, debaters: ["x", "y"], peerAnswers: [] };
    await execute(inputFor("a", { assignee: "x", context: contextFor("a", { debate }) }));
    await execute(inputFor("a", { assignee: "y", context: contextFor("a", { debate }) }));

    expect(requests.map((request) => request.subtaskId)).toEqual([
      "a",
      "a~fix",
      "a~review-1",
      "a~debate-1~x",
      "a~debate-1~y",
    ]);
  });

  it("queues work above the remote width instead of throwing", async () => {
    const requests: SwarmDispatchRequest[] = [];
    const release: (() => void)[] = [];
    const client: SwarmDispatchHubClient = {
      enqueue: (request) => void requests.push(request),
      waitForResult: () =>
        new Promise((resolve) => release.push(() => resolve({ artifact: "done" }))),
    };
    const execute = createSwarmDispatchExecutor(client, { maxInFlight: 2 });
    const all = ["a", "b", "c", "d"].map((id) => execute(inputFor(id)));
    await tick();
    expect(requests).toHaveLength(2);

    release.shift()!();
    await tick();
    expect(requests).toHaveLength(3);
    while (release.length > 0) {
      release.shift()!();
      await tick();
    }
    await expect(Promise.all(all)).resolves.toEqual(["done", "done", "done", "done"]);
    expect(requests).toHaveLength(4);
  });

  it("holds a width above the hard maximum at 10,000 rather than refusing it", () => {
    expect(() =>
      createSwarmDispatchExecutor(instantHub([]), { maxInFlight: 50_000 }),
    ).not.toThrow();
  });

  it("lets a failed key run again", async () => {
    let calls = 0;
    const client: SwarmDispatchHubClient = {
      enqueue: () => undefined,
      waitForResult: async () => {
        calls += 1;
        if (calls === 1) throw new Error("The swarm subtask failed: member gave up.");
        return "second try";
      },
    };
    const execute = createSwarmDispatchExecutor(client);
    await expect(execute(inputFor("a"))).rejects.toThrow("member gave up");
    await expect(execute(inputFor("a"))).resolves.toBe("second try");
  });
});

/** A hub with the real dedupe and result-stream shape: one item per key, terminal results in sequence. */
function fakeHub() {
  const items = new Map<string, { payload: unknown; state: string; result?: SwarmHubResult }>();
  const enqueued: string[] = [];
  let sequence = 0;
  const port: SwarmHubPort = {
    enqueue: (input) => {
      const key = `${input.swarmId}/${input.nodeId}/${input.subtaskId}`;
      enqueued.push(key);
      const existing = items.get(key);
      if (existing !== undefined) return { deduped: true, item: { state: existing.state } };
      items.set(key, { payload: input.payload, state: "queued" });
      return { deduped: false, item: { state: "queued" } };
    },
    results: (_swarmId, after = -1) =>
      [...items.values()]
        .flatMap((item) => (item.result === undefined ? [] : [item.result]))
        .filter((result) => result.sequence > after)
        .sort((a, b) => a.sequence - b.sequence),
  };
  const settle = (
    key: string,
    status: SwarmHubResult["status"],
    artifact?: string,
    usage?: JsonObject,
  ): void => {
    const item = items.get(key)!;
    item.state = status;
    item.result = {
      sequence: sequence++,
      taskId: key,
      status,
      ...(artifact === undefined
        ? { error: "member said no" }
        : { result: { artifact, ...(usage === undefined ? {} : { usage }) } }),
    };
  };
  return { port, items, enqueued, settle };
}

describe("createSwarmHubDispatchClient", () => {
  it("awaits each member's result on the hub result stream", async () => {
    const hub = fakeHub();
    const client = createSwarmHubDispatchClient(hub.port, { pollMs: 1 });
    const execute = createSwarmDispatchExecutor(client, { swarmId: "s" });
    const a = execute(inputFor("a"));
    const b = execute(inputFor("b"));
    await tick();
    hub.settle("s/node/b", "done", "B");
    hub.settle("s/node/a", "done", "A");

    await expect(Promise.all([a, b])).resolves.toEqual(["A", "B"]);
    expect(hub.enqueued).toEqual(["s/node/a", "s/node/b"]);
  });

  it("keeps a result that settles and is read before the hub's answer to the enqueue is back", async () => {
    const hub = fakeHub();
    let answerB!: () => void;
    const port: SwarmHubPort = {
      ...hub.port,
      enqueue: async (input) => {
        const queued = hub.port.enqueue(input);
        if (input.subtaskId === "b") await new Promise<void>((resolve) => (answerB = resolve));
        return queued;
      },
      results: async (swarmId, after) => hub.port.results(swarmId, after),
    };
    const execute = createSwarmDispatchExecutor(createSwarmHubDispatchClient(port, { pollMs: 1 }), {
      swarmId: "s",
    });
    const a = execute(inputFor("a"));
    const b = execute(inputFor("b"));
    await tick();
    hub.settle("s/node/b", "done", "B");
    hub.settle("s/node/a", "done", "A");
    await expect(a).resolves.toBe("A"); // the reader is past b's result now
    answerB();
    await expect(b).resolves.toBe("B");
  });

  it("reports what each member used, and stops every member when its signal aborts", async () => {
    const hub = fakeHub();
    const cancelled: string[] = [];
    const port: SwarmHubPort = {
      ...hub.port,
      cancel: (_swarmId, key) => void cancelled.push(key),
    };
    const used: unknown[] = [];
    const budget = new AbortController();
    const execute = createSwarmDispatchExecutor(createSwarmHubDispatchClient(port, { pollMs: 1 }), {
      swarmId: "s",
      onUsage: (usage) => used.push(usage),
      signal: budget.signal,
    });
    const a = execute(inputFor("a"));
    const b = execute(inputFor("b"));
    await tick();
    hub.settle("s/node/a", "done", "A", { inputTokens: 7, outputTokens: 3 });
    await expect(a).resolves.toBe("A");
    expect(used).toEqual([{ inputTokens: 7, outputTokens: 3 }]);
    budget.abort(new Error("budget spent"));
    await expect(b).rejects.toThrow("budget spent");
    await tick();
    expect(cancelled).toEqual(["s/node/b"]);
  });

  it("rejects when the hub reports the item failed for good", async () => {
    const hub = fakeHub();
    const execute = createSwarmDispatchExecutor(
      createSwarmHubDispatchClient(hub.port, { pollMs: 1 }),
      {
        swarmId: "s",
      },
    );
    const a = execute(inputFor("a"));
    await tick();
    hub.settle("s/node/a", "failed");
    await expect(a).rejects.toThrow("The swarm subtask failed: member said no.");
  });

  it("stops waiting when the member is stopped", async () => {
    const hub = fakeHub();
    const execute = createSwarmDispatchExecutor(
      createSwarmHubDispatchClient(hub.port, { pollMs: 1 }),
      {
        swarmId: "s",
      },
    );
    const stop = new AbortController();
    const a = execute(inputFor("a", { signal: stop.signal }));
    await tick();
    stop.abort(new Error("stopped by the user"));
    await expect(a).rejects.toThrow("stopped by the user");
  });

  it("finds a result that settled before this client read the stream", async () => {
    const hub = fakeHub();
    hub.port.enqueue({
      swarmId: "s",
      nodeId: "node",
      subtaskId: "a",
      kind: "society.subtask",
      payload: {},
    });
    hub.settle("s/node/a", "done", "from an earlier run");
    const execute = createSwarmDispatchExecutor(
      createSwarmHubDispatchClient(hub.port, { pollMs: 1 }),
      {
        swarmId: "s",
      },
    );
    await expect(execute(inputFor("a"))).resolves.toBe("from an earlier run");
  });

  it("relays a remote member's ask and delegation to the planner's runtime while the subtask runs", async () => {
    const hub = fakeHub();
    const client = createSwarmHubDispatchClient(hub.port, { pollMs: 1 });
    const asked: string[] = [];
    const execute = createSwarmDispatchExecutor(client, { swarmId: "s" });
    const a = execute(
      inputFor("a", {
        context: contextFor("a", {
          askMember: async (memberId, question) => (
            asked.push(`ask ${memberId}: ${question}`), { memberId, reply: "42" }
          ),
          delegateToMember: async (memberId, question) => (
            asked.push(`delegate ${memberId}: ${question}`), { memberId, reply: "ok" }
          ),
        }),
      }),
    );
    await tick();

    await expect(
      client.relay("s/node/a", { kind: "ask", memberId: "critic", question: "why?" }),
    ).resolves.toEqual({
      memberId: "critic",
      reply: "42",
    });
    await expect(
      client.relay("s/node/a", { kind: "delegate", memberId: "tester", question: "test it" }),
    ).resolves.toEqual({
      memberId: "tester",
      reply: "ok",
    });
    hub.settle("s/node/a", "done", "A");
    await expect(a).resolves.toBe("A");
    expect(asked).toEqual(["ask critic: why?", "delegate tester: test it"]);
    await expect(
      client.relay("s/node/a", { kind: "ask", memberId: "critic", question: "late" }),
    ).rejects.toThrow("No running swarm subtask has this key.");
  });
});

const askOf = (extra: Partial<SwarmMemberRelay> = {}): SwarmMemberRelay => ({
  taskId: "s/node/a",
  relayId: "ask-1",
  kind: "ask",
  memberId: "critic",
  question: "why?",
  ...extra,
});

describe("asks of remote members over the hub", () => {
  /** The fake hub with the real exchange behind its relay calls. */
  function relayHub() {
    const hub = fakeHub();
    const exchange = createSwarmRelayExchange();
    let reads = 0;
    const port: SwarmHubPort = {
      ...hub.port,
      relays: (swarmId) => {
        reads += 1;
        return exchange.open(swarmId);
      },
      answerRelay: (swarmId, relay, answer) => exchange.answer(swarmId, relay, answer),
    };
    return { ...hub, port, exchange, reads: () => reads };
  }
  const asking = (asked: string[]) =>
    contextFor("a", {
      askMember: async (memberId, question, context) => {
        asked.push(`ask ${memberId}: ${question} (${context ?? ""})`);
        if (asked.length > 2) throw new Error("Ask limit reached: 2 per subtask.");
        return { memberId, reply: "because" };
      },
      delegateToMember: async (memberId, question) => {
        asked.push(`delegate ${memberId}: ${question}`);
        return { memberId, reply: "done it" };
      },
    });

  it("answers an ask and a delegation from the planner's runtime, and hands a refusal back as one", async () => {
    const hub = relayHub();
    const asked: string[] = [];
    const execute = createSwarmDispatchExecutor(
      createSwarmHubDispatchClient(hub.port, { pollMs: 1 }),
      { swarmId: "s" },
    );
    const a = execute(inputFor("a", { context: asking(asked) }));
    await tick();
    expect(hub.items.get("s/node/a")?.payload).toMatchObject({
      relay: { ask: true, delegate: true, hub: true },
    });
    const wait = { waitMs: 5_000 };

    await expect(hub.exchange.ask("s", askOf({ context: "stuck" }), wait)).resolves.toEqual({
      ok: true,
      memberId: "critic",
      reply: "because",
    });
    await expect(
      hub.exchange.ask("s", askOf({ relayId: "ask-2", kind: "delegate", question: "test" }), wait),
    ).resolves.toEqual({ ok: true, memberId: "critic", reply: "done it" });
    await expect(hub.exchange.ask("s", askOf({ relayId: "ask-3" }), wait)).resolves.toEqual({
      ok: false,
      error: "Ask limit reached: 2 per subtask.",
    });
    expect(asked).toEqual([
      "ask critic: why? (stuck)",
      "delegate critic: test",
      "ask critic: why? ()",
    ]);
    hub.settle("s/node/a", "done", "A");
    await expect(a).resolves.toBe("A");
  });

  it("asks once when the hub loses the first answer, and sends the same answer again", async () => {
    const hub = relayHub();
    const asked: string[] = [];
    let sent = 0;
    const port: SwarmHubPort = {
      ...hub.port,
      answerRelay: async (swarmId, relay, answer) => {
        sent += 1;
        if (sent === 1) throw new Error("the hub restarts");
        return hub.port.answerRelay!(swarmId, relay, answer);
      },
    };
    const execute = createSwarmDispatchExecutor(createSwarmHubDispatchClient(port, { pollMs: 1 }), {
      swarmId: "s",
    });
    const a = execute(inputFor("a", { context: asking(asked) }));
    await tick();
    await expect(hub.exchange.ask("s", askOf(), { waitMs: 5_000 })).resolves.toMatchObject({
      reply: "because",
    });
    // Its worker did not get that answer, so it repeats the ask, which the hub no longer has.
    await expect(hub.exchange.ask("s", askOf(), { waitMs: 5_000 })).resolves.toMatchObject({
      reply: "because",
    });
    expect(asked).toHaveLength(1);
    expect(sent).toBe(3);
    hub.settle("s/node/a", "done", "A");
    await a;
  });

  it("reads asks only while a member that may ask is out, and goes on after a failed read", async () => {
    const hub = relayHub();
    let failures = 2;
    const port: SwarmHubPort = {
      ...hub.port,
      relays: async (swarmId) => {
        if (failures-- > 0) throw new Error("away");
        return hub.port.relays!(swarmId);
      },
    };
    const execute = createSwarmDispatchExecutor(createSwarmHubDispatchClient(port, { pollMs: 1 }), {
      swarmId: "s",
    });
    const silent = execute(inputFor("b"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(failures).toBe(2);
    const a = execute(inputFor("a", { context: asking([]) }));
    await expect(hub.exchange.ask("s", askOf(), { waitMs: 5_000 })).resolves.toMatchObject({
      ok: true,
    });
    hub.settle("s/node/a", "done", "A");
    await a;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const reads = hub.reads();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(hub.reads()).toBe(reads);
    hub.settle("s/node/b", "done", "B");
    await silent;
  });

  it("leaves the asks of another planner's members alone", async () => {
    const hub = relayHub();
    const asked: string[] = [];
    const execute = createSwarmDispatchExecutor(
      createSwarmHubDispatchClient(hub.port, { pollMs: 1 }),
      { swarmId: "s" },
    );
    const a = execute(inputFor("a", { context: asking(asked) }));
    await expect(
      hub.exchange.ask("s", askOf({ taskId: "s/node/other" }), { waitMs: 30 }),
    ).resolves.toBeUndefined();
    expect(asked).toEqual([]);
    hub.settle("s/node/a", "done", "A");
    await a;
  });

  it("does not tell members they can ask when the hub carries no asks", async () => {
    const hub = fakeHub();
    const execute = createSwarmDispatchExecutor(
      createSwarmHubDispatchClient(hub.port, { pollMs: 1 }),
      { swarmId: "s" },
    );
    const a = execute(inputFor("a", { context: asking([]) }));
    await tick();
    expect(hub.items.get("s/node/a")).toMatchObject({ payload: { relay: { ask: true } } });
    expect(hub.items.get("s/node/a")).not.toHaveProperty("payload.relay.hub");
    hub.settle("s/node/a", "done", "A");
    await a;
  });
});

describe("createSwarmRelayExchange", () => {
  const answer: SwarmRelayAnswer = { ok: true, memberId: "critic", reply: "yes" };

  it("lets a worker wait again for the same ask, which the planner sees once", async () => {
    const exchange = createSwarmRelayExchange();
    await expect(exchange.ask("s", askOf(), { waitMs: 0 })).resolves.toBeUndefined();
    const again = exchange.ask("s", askOf(), { waitMs: 5_000 });
    expect(exchange.open("s")).toEqual([askOf()]);
    expect(exchange.open("other")).toEqual([]);
    expect(exchange.answer("other", askOf(), answer)).toBe(false);
    expect(exchange.answer("s", askOf(), answer)).toBe(true);
    await expect(again).resolves.toEqual(answer);
    expect(exchange.open("s")).toEqual([]);
    expect(exchange.answer("s", askOf(), answer)).toBe(false);
  });

  it("keeps an answer whose worker hung up for that worker's next request", async () => {
    const exchange = createSwarmRelayExchange();
    const gone = new AbortController();
    const first = exchange.ask("s", askOf(), { waitMs: 5_000, signal: gone.signal });
    gone.abort();
    await expect(first).resolves.toBeUndefined();
    exchange.answer("s", askOf(), answer);
    await expect(exchange.ask("s", askOf(), { waitMs: 0 })).resolves.toEqual(answer);
  });

  it("drops an ask nobody waits for after a minute, and bounds the open asks of one member", async () => {
    let now = 0;
    const exchange = createSwarmRelayExchange({ now: () => now });
    for (let index = 0; index < 16; index += 1)
      await exchange.ask("s", askOf({ relayId: `ask-${index}` }), { waitMs: 0 });
    await expect(exchange.ask("s", askOf({ relayId: "one more" }), { waitMs: 0 })).resolves.toEqual(
      { ok: false, error: "This member has 16 open asks already." },
    );
    await expect(
      exchange.ask("s", askOf({ taskId: "s/node/b" }), { waitMs: 0 }),
    ).resolves.toBeUndefined();
    now = 60_000;
    expect(exchange.open("s")).toEqual([]);
  });
});

describe("the relay's wire format", () => {
  it("reads the open asks and posts an answer below the swarm's path", async () => {
    const sent: unknown[] = [];
    const port = createSwarmRelayPort(async (...call) => {
      sent.push(call);
      return { relays: [askOf(), { ...askOf(), kind: "order" }, { relayId: "x" }, null] };
    });
    await expect(port.relays("s")).resolves.toEqual([askOf()]);
    await port.answerRelay("s", askOf(), { ok: false, error: "no" });
    expect(sent).toEqual([
      ["s", "/relays"],
      [
        "s",
        "/relays",
        { taskId: "s/node/a", relayId: "ask-1", answer: { ok: false, error: "no" } },
      ],
    ]);
    await expect(createSwarmRelayPort(async () => ({})).relays("s")).rejects.toThrow("no list");
  });

  it("takes only whole asks and answers", () => {
    const { taskId: _taskId, ...ask } = askOf({ context: "c" });
    expect(parseSwarmRelayAsk({ ...ask, leaseId: "l" })).toEqual(ask);
    for (const wrong of [
      null,
      [],
      { ...ask, kind: "order" },
      { ...ask, question: " " },
      { ...ask, memberId: 7 },
      { ...ask, relayId: "x".repeat(257) },
      { ...ask, context: {} },
    ])
      expect(parseSwarmRelayAsk(wrong)).toBeUndefined();
    expect(parseSwarmRelayAnswer({ ok: true, memberId: "m", reply: "", more: 1 })).toEqual({
      ok: true,
      memberId: "m",
      reply: "",
    });
    expect(parseSwarmRelayAnswer({ ok: false, error: "no" })).toEqual({ ok: false, error: "no" });
    for (const wrong of [undefined, { ok: true, memberId: "m" }, { ok: false }, { reply: "r" }])
      expect(parseSwarmRelayAnswer(wrong)).toBeUndefined();
  });
});
