import { expect, it, vi } from "vitest";
import {
  createAgentTool,
  createOmega,
  runAgent,
  tool,
  type CreateAgentToolOptions,
  type ModelProvider,
} from "./index.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { ToolExecutionContext } from "./types.js";

type OnError = NonNullable<CreateAgentToolOptions["onError"]>;
const withGenerate = (generate: () => Promise<never>): ModelProvider =>
  Object.assign(scriptedModel({ id: "pricing-model", turns: ["unused"] }), { generate });
const failing = (message: string) =>
  withGenerate(async () => {
    throw new Error(message);
  });
const pricing = (
  onError: OnError | undefined,
  changes: Partial<CreateAgentToolOptions> = {},
  model: ModelProvider = scriptedModel({ id: "pricing-model", turns: ["One answer."] }),
) =>
  createAgentTool({
    name: "pricing",
    description: "Knows the prices.",
    inputSchema: { question: "string" },
    agent: { name: "Pricing", model: model.id, instructions: "Answer.", memory: false },
    options: { providers: [model], autoTracing: false },
    mapInput: (input) => String(input.question),
    selectOutput: (output) => String(output.content),
    ...(onError === undefined ? {} : { onError }),
    ...changes,
  } as CreateAgentToolOptions);
const ask = { question: "How much?" };
const direct = { runId: "run-1" } as ToolExecutionContext;

it("tells the host why the agent failed and the model only that it did", async () => {
  const seen: unknown[][] = [];
  const lead = scriptedModel({
    id: "lead-model",
    turns: [{ toolCalls: [{ id: "c1", name: "pricing", arguments: ask }] }, "done"],
  });
  const output = await runAgent(
    {
      name: "Lead",
      model: lead.id,
      tools: [
        pricing(
          (...args) => {
            seen.push(args);
          },
          {},
          failing("the price list is offline"),
        ),
      ],
    },
    "Ask.",
    { providers: [lead], autoTracing: false },
  );
  expect(seen).toHaveLength(1);
  expect(String((seen[0]![0] as Error).message)).toContain("the price list is offline");
  expect(seen[0]![1]).toEqual({ toolName: "pricing", runId: output.id, toolCallId: "c1" });
  expect(output.toolResults).toMatchObject([{ ok: false }]);
  expect(JSON.stringify(output.toolResults)).toContain("Agent tool failed.");
  expect(JSON.stringify([output, lead.requests])).not.toContain("the price list is offline");
});

it.each<[string, Partial<CreateAgentToolOptions>, string]>([
  [
    "mapInput returned nothing",
    { mapInput: (() => undefined) as never },
    'mapInput of agent tool "pricing" returned undefined',
  ],
  [
    "mapInput threw",
    {
      mapInput: () => {
        throw new Error("no such field");
      },
    },
    "no such field",
  ],
  [
    "selectOutput threw",
    {
      selectOutput: () => {
        throw new Error("no content");
      },
    },
    "no content",
  ],
  ["the output does not match", { outputSchema: { type: "number" } }, "output_schema_mismatch"],
])("names the reason when %s", async (_name, changes, reason) => {
  const onError = vi.fn();
  const raised = await pricing(onError, changes)
    .execute(ask, direct)
    .then(
      () => undefined,
      (error: Error) => error,
    );
  expect(raised?.message).toMatch(
    /^Agent tool (failed\.|output is invalid \(output_schema_mismatch\)\.)$/u,
  );
  expect(raised?.cause).toBeUndefined();
  expect(onError.mock.calls).toEqual([
    [
      expect.objectContaining({ message: expect.stringContaining(reason) }),
      { toolName: "pricing", runId: "run-1" },
    ],
  ]);
});

it("names the time limit and an answer that was cut off", async () => {
  const onError = vi.fn();
  await expect(
    pricing(
      onError,
      {},
      withGenerate(() => new Promise(() => undefined)),
    ).execute(ask, { ...direct, deadlineAtMs: Date.now() + 30 }),
  ).rejects.toThrow("Agent tool failed.");
  const app = createOmega({
    agents: [{ id: "pricing", name: "Pricing", model: "m", instructions: "Answer." }],
    providers: [scriptedModel({ id: "m", turns: ["x"] })],
  });
  const cutOff = {
    ...app,
    run: async () => ({ id: "child", content: "One ans", outputTruncation: { reason: "length" } }),
  } as never;
  await expect(
    pricing(onError, {
      agent: undefined,
      options: undefined,
      app: cutOff,
      agentId: "pricing",
    } as never).execute(ask, direct),
  ).rejects.toThrow("Agent tool failed.");
  expect(onError.mock.calls.map(([error]) => (error as Error).message)).toEqual([
    "The run reached its time limit before the agent answered.",
    'The agent of tool "pricing" gave no complete answer: the answer was cut off.',
  ]);
});

it("is not called for an answer, and cannot change a failed call", async () => {
  const quiet = vi.fn();
  expect(await pricing(quiet).execute(ask, direct)).toBe("One answer.");
  expect(quiet).not.toHaveBeenCalled();
  for (const onError of [
    () => {
      throw new Error("logger is down");
    },
    async () => {
      throw new Error("logger is down");
    },
  ]) {
    await expect(pricing(onError, {}, failing("offline")).execute(ask, direct)).rejects.toThrow(
      /^Agent tool failed\.$/u,
    );
  }
  expect(() => pricing("log" as never)).toThrow(
    "createAgentTool pricing: onError must be a function.",
  );
});

it("is not called for a wait that suspends the parent run", async () => {
  const onError = vi.fn();
  const order = tool({
    name: "order",
    description: "Orders.",
    inputSchema: { id: "string" },
    annotations: { readOnly: false, destructive: true },
    execute: () => "ordered",
  });
  const model = () =>
    scriptedModel({
      id: "pricing-model",
      turns: [{ toolCalls: [{ id: "o1", name: "order", arguments: { id: "1" } }] }, "ordered"],
    });
  const waiting = () =>
    pricing(onError, {
      agent: {
        name: "Pricing",
        model: "pricing-model",
        instructions: "Answer.",
        memory: false,
        tools: [order],
      },
      options: {
        providers: [model()],
        autoTracing: false,
        approveTool: () => {
          throw new Error("waiting for a person");
        },
      },
    } as never);
  const journaled = {
    ...direct,
    [Symbol.for("omega.tool.suspension-journaled")]: true,
  } as unknown as ToolExecutionContext;
  await expect(waiting().execute(ask, journaled)).rejects.toMatchObject({ name: "ToolSuspension" });
  expect(onError).not.toHaveBeenCalled();
  await expect(waiting().execute(ask, direct)).rejects.toThrow("Agent tool failed.");
  expect(onError).toHaveBeenCalledTimes(1);
});
