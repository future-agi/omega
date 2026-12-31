// What a finished task's frame says its member's model calls cost, and which paused task a Resume reaches, against
// core's real society tree. Members are scripted; nothing is sent anywhere.
import {
  createMockDecompositionProvider,
  knownModelPrice,
  type ModelProvider,
  type ModelUsage,
  type RunSocietyTreeOptions,
} from "@omega/core";
import type {
  StudioSocietyControlAction,
  StudioSocietyEventFrame,
  StudioSocietyFrame,
} from "@omega/studio-protocol";
import { describe, expect, it, vi } from "vitest";
import { StudioSocietyWatch, controlStudioSociety } from "./watch.js";

const PRICED = "openai:gpt-6.3-astra";
const WAIT = { timeout: 15_000, interval: 10 };
const CANDIDATES = [
  { id: "researcher", name: "Researcher", capabilities: "research inspect" },
  { id: "implementer", name: "Implementer", capabilities: "implement" },
];
const charter = (goal: string) => ({
  goal,
  successCriteria: ["done"],
  budget: { steps: 3, depthRemaining: 0 },
  authorityScope: ["inspect"],
});
const part = (id: string, role: string, dependsOn: string[] = []) => ({
  id,
  objective: `Do ${id}`,
  role,
  dependsOn,
  successCriterion: `${id} is done`,
});
type Part = ReturnType<typeof part>;

function watched(runId: string) {
  const frames: StudioSocietyFrame[] = [];
  const watch = new StudioSocietyWatch({
    prefix: runId,
    runId,
    emit: (frame) => frames.push(frame),
  });
  const events = (kind: string) =>
    frames.filter(
      (frame): frame is StudioSocietyEventFrame => frame.type === "event" && frame.kind === kind,
    );
  return { watch, events };
}

/** A model that streams its answer and reports `usage` for every call, the society's own planning calls included. */
function streaming(id: string, usage?: ModelUsage): ModelProvider {
  const response = () => ({ content: "ANSWER", ...(usage === undefined ? {} : { usage }) });
  return {
    id,
    supports: ["text"],
    generate: async () => response(),
    async *stream() {
      yield { kind: "model.stream.delta", content: "ANSWER" };
      yield { kind: "model.stream.completed", response: response() };
    },
  } as ModelProvider;
}

describe("what a finished task's frame says it cost", () => {
  async function spentBy(
    worker: Pick<
      NonNullable<RunSocietyTreeOptions["runtimeOptions"]>,
      "workerProvider" | "workerExecutor" | "maxConcurrentSubtasks"
    >,
    parts: Part[] = [part("first", "researcher")],
    candidates = CANDIDATES,
  ): Promise<Array<Record<string, unknown>>> {
    const { watch, events } = watched("spend-run");
    await watch.run(
      charter("Count"),
      candidates,
      { societyId: "count" },
      {
        maxWallClockMs: 20_000,
        runtimeOptions: {
          roleSource: "fixed",
          ...worker,
          decompositionProvider: createMockDecompositionProvider(parts),
        },
      },
    );
    if (candidates.length === 1)
      expect(events("agent.task.delegated").map((frame) => frame.metadata?.memberId)).toEqual(
        parts.map(() => candidates[0]!.id),
      );
    return events("agent.task.completed").map(({ metadata }) => {
      const { tokens, costUsd } = metadata ?? {};
      return {
        ...(tokens === undefined ? {} : { tokens }),
        ...(costUsd === undefined ? {} : { costUsd }),
      };
    });
  }

  it("carries the reported tokens, and their cost at the model's list price", async () => {
    const price = knownModelPrice(PRICED)!;
    const usage = { inputTokens: 1_000, outputTokens: 200, totalTokens: 1_200 };
    const [spent] = await spentBy({ workerProvider: streaming(PRICED, usage) });
    expect(spent!.tokens).toBe(1_200);
    expect(spent!.costUsd).toBeCloseTo(
      (1_000 * price.inputPerMillionUsd + 200 * price.outputPerMillionUsd) / 1_000_000,
      12,
    );
  }, 30_000);

  it("takes the cost the provider reported before any list price", async () => {
    const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0.25 };
    expect(await spentBy({ workerProvider: streaming(PRICED, usage) })).toEqual([
      { tokens: 15, costUsd: 0.25 },
    ]);
  }, 30_000);

  it("carries tokens and no cost for a model without a price, and nothing for a call without usage", async () => {
    const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
    expect(await spentBy({ workerProvider: streaming("house-model", usage) })).toEqual([
      { tokens: 15 },
    ]);
    expect(await spentBy({ workerProvider: streaming(PRICED) })).toEqual([{}]);
  }, 30_000);

  it("carries nothing for a model that does not stream, whose calls the watch cannot see", async () => {
    const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0.25 };
    const { stream: _stream, ...plain } = streaming(PRICED, usage);
    expect(await spentBy({ workerProvider: plain as ModelProvider })).toEqual([{}]);
  }, 30_000);

  it("puts the calls of two tasks one member does at once on the last of them, all or none", async () => {
    const both = async (costs: Readonly<Record<string, number | undefined>>) => {
      let arrived = 0;
      let meet!: () => void;
      const together = new Promise<void>((resolve) => {
        meet = resolve;
      });
      return spentBy(
        {
          maxConcurrentSubtasks: 2,
          workerExecutor: async ({ subtaskId, onModelStreamEvent }) => {
            arrived += 1;
            if (arrived === 2) meet();
            await together;
            const costUsd = costs[subtaskId];
            await onModelStreamEvent?.(
              {
                kind: "model.stream.completed",
                response: {
                  content: "ANSWER",
                  usage: { totalTokens: 15, ...(costUsd === undefined ? {} : { costUsd }) },
                },
              },
              { model: "house-model", turn: 0 } as Parameters<typeof onModelStreamEvent>[1],
            );
            return "ANSWER";
          },
        },
        [part("left", "researcher"), part("right", "researcher")],
        CANDIDATES.slice(0, 1),
      );
    };
    expect(await both({ left: 0.25, right: 0.5 })).toEqual([{}, { tokens: 30, costUsd: 0.75 }]);
    expect(await both({ left: 0.25 })).toEqual([{}, { tokens: 30 }]);
  }, 30_000);

  it("adds up the calls of one task, and leaves the cost out when one of them has none", async () => {
    const calling = (costs: ReadonlyArray<number | undefined>) =>
      spentBy({
        workerExecutor: async ({ onModelStreamEvent }) => {
          for (const [turn, costUsd] of costs.entries())
            await onModelStreamEvent?.(
              {
                kind: "model.stream.completed",
                response: {
                  content: "ANSWER",
                  usage: { totalTokens: 15, ...(costUsd === undefined ? {} : { costUsd }) },
                },
              },
              { model: "house-model", turn } as Parameters<typeof onModelStreamEvent>[1],
            );
          return "ANSWER";
        },
      });
    expect(await calling([0.25, 0.5])).toEqual([{ tokens: 30, costUsd: 0.75 }]);
    expect(await calling([0.25, undefined])).toEqual([{ tokens: 30 }]);
  }, 30_000);
});

describe("Resume", () => {
  /** Members that work until the test lets them end. */
  function gated(parts: Part[], width = 1) {
    const started: string[] = [];
    const wake = new Map<string, () => void>();
    const options: RunSocietyTreeOptions = {
      maxWallClockMs: 60_000,
      runtimeOptions: {
        roleSource: "fixed",
        maxConcurrentSubtasks: width,
        decompositionProvider: createMockDecompositionProvider(parts),
        workerExecutor: ({ subtaskId }) =>
          new Promise<string>((resolve) => {
            started.push(subtaskId);
            wake.set(subtaskId, () => resolve(`${subtaskId} done`));
          }),
      },
    };
    return { started, options, finish: (id: string) => wake.get(id)!() };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

  it("answers not_running for a task that is not paused, and resumes the one that is", async () => {
    const runId = "resume-run";
    const { watch, events } = watched(runId);
    const members = gated(
      [
        part("first", "researcher"),
        part("second", "researcher", ["first"]),
        part("other", "implementer"),
      ],
      2,
    );
    const running = watch.run(
      charter("Resume"),
      CANDIDATES,
      { societyId: "resume" },
      members.options,
    );
    await vi.waitFor(() => expect([...members.started].sort()).toEqual(["first", "other"]), WAIT);
    const taskOf = (id: string) =>
      events("agent.task.delegated").find((frame) => frame.metadata?.subtaskId === id)!.metadata!
        .taskId as string;
    const send = async (action: StudioSocietyControlAction, id: string) =>
      (await controlStudioSociety({ runId, scope: "member", action, taskId: taskOf(id) })).status;

    expect(await send("resume", "first")).toBe("not_running");
    expect(await send("pause", "first")).toBe("delivered");
    members.finish("first");
    members.finish("other");
    await vi.waitFor(() => expect(events("agent.task.completed")).toHaveLength(2), WAIT);
    await settle();
    expect(members.started).not.toContain("second");
    expect(await send("resume", "other")).toBe("not_running");
    await settle();
    expect(members.started).not.toContain("second");
    expect(events("agent.control").map((frame) => frame.metadata?.action)).toEqual(["paused"]);

    expect(await send("resume", "first")).toBe("delivered");
    await vi.waitFor(() => expect(members.started).toContain("second"), WAIT);
    expect(await send("resume", "first")).toBe("not_running");
    members.finish("second");
    await running;
    expect(await send("resume", "first")).toBe("not_running");
  }, 60_000);

  it("is queued while the swarm is held, and the task goes on after the release", async () => {
    const runId = "held-run";
    const { watch, events } = watched(runId);
    const members = gated([part("first", "researcher"), part("second", "researcher", ["first"])]);
    const running = watch.run(charter("Hold"), CANDIDATES, { societyId: "hold" }, members.options);
    await vi.waitFor(() => expect(members.started).toEqual(["first"]), WAIT);
    const taskId = events("agent.task.delegated").find((frame) => frame.metadata?.taskId)!.metadata!
      .taskId as string;
    const member = { runId, scope: "member", taskId } as const;
    const swarm = { runId, scope: "swarm" } as const;
    await controlStudioSociety({ ...member, action: "pause" });
    await controlStudioSociety({ ...swarm, action: "hold" });
    members.finish("first");
    expect(await controlStudioSociety({ ...member, action: "resume" })).toMatchObject({
      status: "queued",
      taskId,
    });
    await settle();
    expect(members.started).toEqual(["first"]);
    await controlStudioSociety({ ...swarm, action: "release" });
    await vi.waitFor(() => expect(members.started).toEqual(["first", "second"]), WAIT);
    members.finish("second");
    await running;
  }, 60_000);
});
