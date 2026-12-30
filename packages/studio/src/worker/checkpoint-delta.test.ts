// A run's checkpoints cross from the worker as differences and reach the parent whole: both halves over a channel that carries
// JSON text, as the real one does. A result small enough is returned whole, so it says what each checkpoint must be.
import {
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent,
  defineTool,
  EchoModelProvider,
  type JsonObject,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
} from "@omega/core";
import { describe, expect, it } from "vitest";
import { checkpointTexts } from "../runs/checkpoint-rows.js";
import type { StudioWorkflowFixture } from "../server.js";
import {
  StudioRemoteAttempts,
  type StudioParentIpc,
  type StudioRemoteAttempt,
} from "./attempts.js";
import { withWholeCheckpoint, WorkerCheckpointSender } from "./checkpoint-delta.js";
import { executeWorkerAttempt } from "./exec.js";
import type {
  StudioWorkerEventAck,
  StudioWorkerEventMessage,
  StudioWorkerRunRequest,
} from "./messages.js";

const KiB = 1024;

function loop(passes: number): StudioWorkflowFixture {
  const page = defineTool({
    name: "page",
    description: "Reads one page.",
    inputSchema: { type: "object", properties: { id: { type: "string" } } },
    execute: (input) => ({ id: String(input.id), text: "t".repeat(200), stop: false }),
  });
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(new EchoModelProvider()),
    tools: new ToolRegistry().register(page),
  });
  const step = (id: string) => ({
    id,
    kind: "tool" as const,
    config: { tool: "page", arguments: { id } },
  });
  const workflow: AgentWorkflow = {
    id: "pages",
    name: "Pages",
    entryNodeIds: ["a"],
    outputNodeId: "out",
    nodes: [step("a"), step("b"), { id: "out", kind: "output" }],
    edges: [
      { id: "a-b", source: "a", target: "b" },
      {
        id: "again",
        source: "b",
        target: "a",
        loop: { until: { path: "output.content.stop", equals: true }, maxPasses: passes },
      },
      { id: "done", source: "b", target: "out", kind: "fallback" },
    ],
  };
  return { workflow, runnerOptions: { runtime, maxSupersteps: 2 * passes + 10 } };
}

interface Channel {
  readonly budget?: number;
  /** What the worker is asked, before it is. */
  readonly ask?: (request: StudioWorkerRunRequest) => StudioWorkerRunRequest;
}

/** Runs one attempt through the parent's half and the worker's half. */
async function run(
  fixture: StudioWorkflowFixture,
  { budget, ask = (request) => request }: Channel = {},
  attempt: Partial<StudioRemoteAttempt> = {},
) {
  const messages: StudioWorkerEventMessage[] = [];
  const received: AgentWorkflowCheckpoint[] = [];
  const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  let take: ((message: StudioWorkerEventMessage) => Promise<StudioWorkerEventAck>) | undefined;
  const ipc = {
    handle: (method: string, handler: typeof take) => {
      if (method === "event") take = handler;
    },
    notify: () => undefined,
    call: async (_method: string, request: StudioWorkerRunRequest) =>
      copy(
        await executeWorkerAttempt(
          {
            fixtures: new Map([["pages", fixture]]),
            askTool: async () => ({ approved: false }),
            sendEvent: async (message) => {
              const sent = copy(message);
              messages.push(sent);
              return copy(await take!(sent));
            },
            ...(budget === undefined ? {} : { runResultMaxBytes: budget }),
          },
          copy(ask(request)),
        ),
      ),
  } as unknown as StudioParentIpc;
  const attempts = new StudioRemoteAttempts(() => undefined);
  attempts.bind(ipc);
  const onEvent = (event: AgentWorkflowStreamEvent) => {
    if (event.checkpoint !== undefined) received.push(event.checkpoint);
  };
  const { options, ...rest } = attempt;
  const result = await attempts.run(ipc, 1, {
    entryId: "pages",
    input: "go",
    options: { ...options, onEvent },
    ...rest,
  });
  const differences = messages.filter((message) => message.checkpointDelta !== undefined).length;
  return { result, received, messages, differences, sent: JSON.stringify(messages).length };
}

const texts = (checkpoints: readonly AgentWorkflowCheckpoint[]) =>
  checkpoints.map((checkpoint) => JSON.stringify(checkpoint));
const whole = ({ checkpointDeltas: _none, ...request }: StudioWorkerRunRequest) => request;

describe("a run's checkpoints from the worker", () => {
  it("are sent as differences and reach the parent as the run has them", async () => {
    const { result, received, differences, sent } = await run(loop(30));
    expect(result.status).toBe("succeeded");
    expect(received).toHaveLength(62);
    expect(differences).toBeGreaterThan(55);
    expect(texts(received)).toEqual(texts(result.checkpoints));
    expect(received.at(-1)!.state.steps).toHaveLength(61);
    const before = await run(loop(30), { ask: whole });
    expect(before.differences).toBe(0);
    expect(texts(before.received)).toEqual(texts(before.result.checkpoints));
    expect(sent).toBeLessThan(before.sent / 5);
  });

  it("let a run end that was too large when each was sent whole", async () => {
    const budget = 4 * 1024 * KiB;
    const stopped = await run(loop(100), { budget, ask: whole });
    expect(stopped.result).toMatchObject({ status: "failed", steps: [], checkpoints: [] });
    const ended = await run(loop(100), { budget });
    expect(ended.result.status).toBe("succeeded");
    expect(ended.result.steps).toHaveLength(201);
    // The result named them only by id: the parent put back the ones it has.
    expect(texts(ended.result.checkpoints)).toEqual(texts(ended.received));
    expect(ended.received.at(-1)!.state.steps).toHaveLength(201);
  });

  it.each([
    ["whole", (request: StudioWorkerRunRequest) => request],
    [
      "as texts",
      (request: StudioWorkerRunRequest): StudioWorkerRunRequest => ({
        ...request,
        from: {
          ...request.from!,
          previousCheckpoints: [],
          previousCheckpointTexts: checkpointTexts(request.from!.previousCheckpoints),
        },
      }),
    ],
  ])("go on from those a resumed attempt was given (%s)", async (_name, ask) => {
    const paused = await run(loop(20), {}, { options: { breakpoints: { after: ["b"] } } });
    expect(paused.result.status).toBe("waiting");
    const { steps, checkpoints } = paused.result;
    const from = {
      checkpoint: checkpoints.at(-1)!,
      previousSteps: steps,
      previousCheckpoints: checkpoints,
    };
    const { result, received, messages } = await run(loop(20), { ask }, { from });
    expect(result.status).toBe("succeeded");
    const first = messages.find((message) => message.event.checkpoint !== undefined)!;
    expect(first.checkpointDelta?.baseId).toBe(checkpoints.at(-1)!.id);
    expect(texts(received)).toEqual(texts(result.checkpoints.slice(-received.length)));
    const small = await run(loop(20), { ask, budget: 300 * KiB }, { from });
    expect(small.result.status).toBe("succeeded");
    expect(texts(small.result.checkpoints)).toEqual(texts([...checkpoints, ...small.received]));
  });

  it("fail the attempt when a difference is to a checkpoint the parent does not have", () => {
    const event = { kind: "workflow.checkpointed", checkpoint: { id: "c2" } } as never;
    const delta = { baseId: "c1", difference: { o: { id: { v: "c3" } } } };
    expect(() => withWholeCheckpoint(event, delta, undefined)).toThrow("does not have");
    expect(() => withWholeCheckpoint(event, delta, { id: "c0" } as never)).toThrow("does not have");
    expect(() => withWholeCheckpoint(event, delta, { id: "c1" } as never)).toThrow("not make");
  });
});

describe("the worker's side of them", () => {
  const checkpoint = (id: string, state: object) =>
    ({ id, state: { filler: "f".repeat(500), ...state } }) as unknown as AgentWorkflowCheckpoint;
  const event = (of: AgentWorkflowCheckpoint, more: object = {}) =>
    ({ kind: "workflow.checkpointed", checkpoint: of, ...more }) as unknown as JsonObject;

  it("sends whole what a difference does not carry, and after an event that may be lost", () => {
    const sender = new WorkerCheckpointSender([], true);
    const isDifference = (id: string, state: object) =>
      sender.take(event(checkpoint(id, state))).checkpointDelta !== undefined;
    expect(isDifference("c1", { n: 1 })).toBe(false);
    expect(isDifference("c2", { n: 2 })).toBe(true);
    expect(isDifference("c3", { n: undefined })).toBe(false);
    expect(isDifference("c4", { n: 4 })).toBe(true);
    // The same checkpoint in a second event.
    expect(isDifference("c4", { n: 4 })).toBe(true);
    sender.lost();
    expect(isDifference("c5", { n: 5 })).toBe(false);
  });

  it("leaves the checkpoint of a run inside the run as it is", () => {
    const sender = new WorkerCheckpointSender([], true);
    sender.take(event(checkpoint("c1", { n: 1 })));
    const nested = event(checkpoint("n1", { n: 1 }), { path: ["child"] });
    const sent = sender.take(nested);
    expect(sent.event).toBe(nested);
    expect(sent.checkpointDelta).toBeUndefined();
    expect(sender.take(event(checkpoint("c2", { n: 2 }))).checkpointDelta?.baseId).toBe("c1");
  });

  it("names only checkpoints that are still what was sent", () => {
    const sender = new WorkerCheckpointSender([], true);
    const all = [1, 2, 3, 4].map((n) => checkpoint(`c${n}`, { n }));
    for (const one of all) sender.take(event(one), one);
    const named = (checkpoints: readonly AgentWorkflowCheckpoint[]) =>
      sender
        .named({ checkpoints } as unknown as AgentWorkflowRunOutput)
        .checkpoints.map((one) => (Object.hasOwn(one, "state") ? "whole" : one.id));
    expect(named(all)).toEqual(["c1", "c2", "c3", "c4"]);
    expect(named(JSON.parse(JSON.stringify(all)))).toEqual(["c1", "c2", "c3", "c4"]);
    // One that was changed goes whole, and so does each after it: they were sent as differences to it.
    expect(named(all.with(1, checkpoint("c2", { n: "other" })))).toEqual([
      "c1",
      "whole",
      "whole",
      "whole",
    ]);
  });
});
