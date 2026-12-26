// Three replies in a row that the output limit cut before a tool call was complete end the run with their own error.
//
// None of a cut reply's tool calls runs and the model is asked again, so a model that writes one long file used to send
// the same long call until the turns or the budget were gone. Every provider here is scripted: no model is called.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createAgentLoopExecutor } from "./harness-os/managed/agent-loop/executor.js";
import { createManagedAgentSpec } from "./harness-os/managed/spec.js";
import type { ManagedTaskExecutionContext } from "./harness-os/managed/types.js";
import { ProviderRegistry } from "./models.js";
import {
  DurableRunController,
  InMemoryDurableRunLeaseStore,
  InMemoryDurableRunStore,
  Retryable,
} from "./runs.js";
import {
  MAX_CUT_TOOL_TURNS,
  OmegaOutputLimitRepeatedError,
  cutToolTurnsAtEnd,
  notRunToolMessage,
  notRunToolTurn,
} from "./runtime-not-run-tool-turn.js";
import { OmegaRuntime, type OmegaRuntimeOptions } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import type { AgentSpec, Message, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

const REQUEST_CAP = 48;
const agent: AgentSpec = {
  id: "writer",
  name: "Writer",
  instructions: "Write.",
  model: "scripted",
  tools: ["write", "look"],
  sandbox: { mode: "none" },
};

type Reply =
  "cut" | "whole" | "again" | "look" | "new look" | "answer" | "cut thoughts" | "cut words";
const replyOf = (reply: Reply, id: string): ModelResponse => {
  if (reply === "answer") return { content: "Done." };
  const raw = {
    finishReason: ["whole", "again", "look", "new look"].includes(reply) ? "tool_calls" : "length",
  };
  if (reply === "cut thoughts") return { content: "", metadata: { thinkingOnly: true }, raw };
  if (reply === "cut words") return { content: "The report", raw };
  const name = reply === "look" || reply === "new look" ? "look" : "write";
  const text = reply === "look" || reply === "again" ? "the same" : id;
  return { content: "", toolCalls: [{ id, name, arguments: { text } }], raw };
};

/** Plays `replies` in order, then keeps repeating the last one, or the whole play with `again`. */
function scripted(
  replies: readonly Reply[],
  options: Partial<OmegaRuntimeOptions> = {},
  again = false,
) {
  const requests: ModelRequest[] = [];
  let written = 0;
  const provider: ModelProvider = {
    id: "scripted",
    supports: ["text"],
    async generate(request) {
      requests.push(request);
      if (requests.length > REQUEST_CAP) throw new Error("scripted provider: too many requests");
      if (request.toolChoice === "none") return { content: "Final." };
      return replyOf(
        replies[
          again
            ? (requests.length - 1) % replies.length
            : Math.min(requests.length, replies.length) - 1
        ]!,
        `c${requests.length}`,
      );
    },
  };
  const tools = new ToolRegistry().register(
    defineTool({
      name: "write",
      description: "Write.",
      inputSchema: { type: "object", properties: { text: { type: "string" } } },
      execute: () => {
        written += 1;
        return { ok: true };
      },
    }),
  );
  tools.register(
    defineTool({
      name: "look",
      description: "Look.",
      inputSchema: { type: "object", properties: { text: { type: "string" } } },
      annotations: { readOnly: true },
      execute: ({ text }) => ({ ok: true, text }),
    }),
  );
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools,
    unboundedTurns: true,
    ...options,
  });
  return { runtime, requests, written: () => written };
}
const cutTurn = (id: string): Message[] => {
  const response = replyOf("cut", id);
  return [
    { role: "assistant", content: "", toolCalls: response.toolCalls! },
    notRunToolMessage(response.toolCalls![0]!, notRunToolTurn(response)!),
  ];
};

/** One managed task whose workspace, and so its saved transcript, is `rootDir`. */
function managedTask(rootDir: string): ManagedTaskExecutionContext {
  const agentId = "managed-writer";
  const at = "2026-07-23T00:00:00.000Z";
  return {
    task: {
      protocol: "omega-agent-task/v0",
      id: "task-write",
      agentId,
      title: "Write",
      status: "running",
      input: { kind: "agent-goal", goal: "Write the report." },
      cursor: 0,
      approvedStepIndexes: [],
      stepResults: [],
      approvals: [],
      spend: { costUsd: 0, tokens: 0 },
      createdAt: at,
      updatedAt: at,
    },
    spec: createManagedAgentSpec({
      id: agentId,
      name: "Writer",
      purpose: "Write.",
      accountId: "account",
      memoryScope: {
        protocol: "omega-memory-scope-ref/v0",
        id: "scope",
        scope: "process",
        agentId,
      },
      sandboxPolicy: { kind: "local" },
      approvalPolicy: { riskyActions: "deny" },
    }),
    workspace: { id: "workspace", rootDir, providerId: "local", createdAt: at },
    sandbox: { kind: "local", supportsHostWorkspaceFilesystem: true },
    appendMemory: () => ({ id: "memory" }),
    recallMemory: async () => ({
      protocol: "omega-memory-pack/v0",
      packedAt: at,
      tokenBudget: 1_024,
      tokensUsed: 0,
      items: [],
      dropped: [],
    }),
    requestApproval: async () => ({ status: "approved" }),
    commitStep: async () => {},
    recordModelAttempt: async () => "created",
    recordModelUsage: async () => "created",
  } as unknown as ManagedTaskExecutionContext;
}

describe("three replies in a row cut at the output limit", () => {
  it("end the run after the third, with a closed code and a sentence that says what to do", async () => {
    const { runtime, requests, written } = scripted(["cut"]);
    const error = await runtime
      .run(agent, { input: "Write the report." })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OmegaOutputLimitRepeatedError);
    expect(error).toMatchObject({
      name: "OmegaOutputLimitRepeatedError",
      code: "OMEGA_OUTPUT_LIMIT_REPEATED",
      limit: 3,
      turn: 2,
    });
    expect(String((error as Error).message)).toBe(
      "The run stopped: the model's reply reached its output limit 3 times in a row in the middle of a tool call. " +
        "Ask for smaller parts, raise the output limit (maxOutputTokens), or choose another model.",
    );
    expect([requests.length, written()]).toEqual([MAX_CUT_TOOL_TURNS, 0]);
  });

  it("start the count again after a step that ran", async () => {
    const { runtime, requests, written } = scripted([
      "cut",
      "cut",
      "whole",
      "cut",
      "cut",
      "whole",
      "answer",
    ]);
    expect((await runtime.run(agent, { input: "Write." })).content).toBe("Done.");
    expect([requests.length, written()]).toEqual([7, 2]);
  });

  it("are counted over a cut reply between them that has no tool call", async () => {
    const plays: [Reply[], Partial<OmegaRuntimeOptions>, { continueOnOutputTruncation?: true }][] =
      [
        [["cut", "cut", "cut thoughts"], {}, {}],
        [
          ["cut", "cut", "cut words"],
          { unboundedTurns: false, maxTurns: REQUEST_CAP },
          { continueOnOutputTruncation: true },
        ],
      ];
    for (const [replies, options, run] of plays) {
      const { runtime, requests, written } = scripted(replies, options, true);
      await expect(
        runtime.run(agent, { input: "Write.", ...run }),
        replies.join(),
      ).rejects.toBeInstanceOf(OmegaOutputLimitRepeatedError);
      expect([requests.length, written()], replies.join()).toEqual([4, 0]);
    }
  });

  it.each<[Reply[], number]>([
    // The first look is a step, so the ten count from the cut reply after it.
    [["cut", "look"], 21],
    [["cut", "cut", "look"], 17],
    [["cut", "look", "look"], 31],
    [["cut", "again"], 21], // the same call of a tool that may change something, such as a shell command that prints a file
  ])(
    "end the run after ten when nothing new stands between them: %j",
    async (replies, requests) => {
      const play = scripted(replies, {}, true);
      await expect(play.runtime.run(agent, { input: "Write." })).rejects.toMatchObject({
        code: "OMEGA_OUTPUT_LIMIT_REPEATED",
        limit: 10,
        message: expect.stringContaining(
          "reached its output limit 10 times in the middle of a tool call",
        ),
      });
      expect(play.requests).toHaveLength(requests);
    },
  );

  it.each<[Reply[]]>([
    [["cut", "whole"]],
    [["cut", "cut", "whole"]],
    [["cut", "look", "whole"]],
    [["cut", "new look"]],
    [["cut", "look", "look", "look"]],
  ])(
    "do not end a run whose steps get something done, or in which few are cut: %j",
    async (replies) => {
      const play = scripted(replies, {}, true);
      const end = await play.runtime
        .run(agent, { input: "Write." })
        .catch((error: unknown) => error);
      expect(String(end)).toContain("too many requests");
      expect(play.requests.length).toBeGreaterThan(REQUEST_CAP);
    },
  );

  it("two cut replies change nothing", async () => {
    const { runtime, requests } = scripted(["cut", "cut", "answer"]);
    expect((await runtime.run(agent, { input: "Write." })).content).toBe("Done.");
    expect(requests).toHaveLength(3);
  });

  it("keep the final answer of a run whose turns end with the third", async () => {
    const { runtime, requests } = scripted(["cut"], { unboundedTurns: false, maxTurns: 3 });
    const result = await runtime.run(agent, { input: "Write." });
    expect([result.content, result.stopReason, requests.length]).toEqual([
      "Final.",
      "turn_limit",
      4,
    ]);
  });

  it("start the count again when a conversation goes on with a new message", async () => {
    const { runtime, requests } = scripted(["cut", "cut", "answer"]);
    const history: Message[] = [
      { role: "user", content: "Go on." },
      ...cutTurn("a"),
      ...cutTurn("b"),
      ...cutTurn("c"),
    ];
    expect((await runtime.run(agent, { input: "Go on.", history })).content).toBe("Done.");
    expect(requests).toHaveLength(3);
  });

  it("are counted over the transcript that a resumed run starts with", () => {
    const go: Message = { role: "user", content: "Write." };
    const nudge: Message = {
      role: "user",
      content: "Continue.",
      metadata: { runtimeContinuation: "output_truncation" },
    };
    const ran: Message[] = [
      { role: "assistant", content: "", toolCalls: [{ id: "ok", name: "write", arguments: {} }] },
      { role: "tool", name: "write", toolCallId: "ok", content: '{"ok":true}' },
    ];
    const cases: [string, number, Message[]][] = [
      ["two cut replies", 2, [go, ...cutTurn("a"), ...cutTurn("b"), go]],
      ["a run that was resumed before", 2, [go, ...cutTurn("a"), go, ...cutTurn("b"), go]],
      ["a step that ran between them", 1, [go, ...cutTurn("a"), ...ran, ...cutTurn("b"), go]],
      ["a reminder of the runtime", 1, [go, ...cutTurn("a"), nudge, ...cutTurn("b"), go]],
      [
        "a new input",
        0,
        [go, ...ran, ...cutTurn("a"), ...cutTurn("b"), { role: "user", content: "In parts." }],
      ],
      ["a plain answer at the end", 0, [go, { role: "assistant", content: "hello" }, go]],
      ["a first run", 0, [go]],
      ["nothing", 0, []],
    ];
    for (const [name, count, messages] of cases)
      expect(cutToolTurnsAtEnd(messages), name).toBe(count);
  });

  it("read the transcript that 1.9.0 saved", () => {
    const [call, answer] = cutTurn("a");
    expect(answer!.content).toBe(
      '{"ok":false,"error":"not run: the provider stopped this turn at its output limit (length), so its tool calls may be cut short; send them again, fewer or smaller"}',
    );
    const go: Message = { role: "user", content: "Write." };
    expect(cutToolTurnsAtEnd([go, call!, answer!, go])).toBe(1);
  });
});

describe("a run that is taken up again after two cut replies", () => {
  it("ends after one more when another worker takes over a durable run", async () => {
    const store = new InMemoryDurableRunStore();
    const leaseStore = new InMemoryDurableRunLeaseStore();
    const worker = (runtime: OmegaRuntime) =>
      new DurableRunController({ runtime, store, leaseStore, heartbeatIntervalMs: 10 });
    const first = scripted(["cut"]);
    const run = first.runtime.run.bind(first.runtime);
    let died!: () => void;
    const death = new Promise<void>((resolve) => (died = resolve));
    // The worker dies once the second cut turn is saved.
    first.runtime.run = (spec, input, options = {}) =>
      run(spec, input, {
        ...options,
        onTurnCommitted: async (turn, context) => {
          await options.onTurnCommitted?.(turn, context);
          if (turn.index < 1) return;
          died();
          await new Promise<never>((_, reject) =>
            input.signal!.addEventListener("abort", () => reject(input.signal!.reason), {
              once: true,
            }),
          );
        },
      });
    const queued = await worker(first.runtime).submit(agent, { input: "Write." });
    const dispatch = worker(first.runtime).dispatch(queued.id);
    await death;
    await leaseStore.releaseLease(queued.id);
    await dispatch;
    expect(first.requests).toHaveLength(2);

    const second = scripted(["cut"]);
    const ended = await worker(second.runtime).dispatchNext({ recoverStaleAfterMs: 0 });
    expect(second.requests).toHaveLength(1);
    expect(ended).toMatchObject({ id: queued.id, status: "failed" });
    expect(ended?.error).toContain("reached its output limit 3 times in a row");
  });

  it("is not retried by a durable run, also when the host calls every error retryable", async () => {
    const { runtime, requests } = scripted(["cut"]);
    const run = runtime.run.bind(runtime);
    runtime.run = (spec, input, options) =>
      run(spec, input, options).catch((error: unknown) => {
        throw new Retryable("try again", { cause: error });
      });
    const runs = new DurableRunController({
      runtime,
      store: new InMemoryDurableRunStore(),
      retry: { maxAttempts: 3, backoffMs: 0, backoffFactor: 1, maxBackoffMs: 0 },
    });
    const { id } = await runs.submit(agent, { input: "Write." });
    expect((await runs.dispatch(id)).status).toBe("failed");
    expect(requests).toHaveLength(MAX_CUT_TOOL_TURNS);
  });

  it("ends after one more when a managed task is driven again", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-cut-managed-"));
    try {
      const drive = async (cutReplies: number): Promise<number> => {
        let requests = 0;
        const executor = createAgentLoopExecutor({
          provider: {
            id: "scripted",
            supports: ["text"],
            async generate() {
              requests += 1;
              if (requests > cutReplies) throw new Error("the connection was lost");
              return {
                ...replyOf("cut", `c${requests}`),
                usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
              };
            },
          },
          buildTools: () => [],
        });
        await executor.executeTask(managedTask(root));
        return requests;
      };
      expect(await drive(2)).toBe(3);
      expect(await drive(REQUEST_CAP)).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
