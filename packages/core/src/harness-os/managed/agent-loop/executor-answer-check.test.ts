import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  type ManagedTaskExecutionContext,
} from "../types.js";
import { createManagedAgentSpec } from "../spec.js";
import { createAgentLoopExecutor } from "./executor.js";
import type {
  ModelProvider,
  RunOutput,
  RuntimeAdversarialVerifyOptions,
  ToolDefinition,
  TraceEvent,
} from "../../../index.js";

// What a managed task does with a finished answer when its executed check cannot be done, or fails.

const scratchDirs: string[] = [];
afterEach(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const ANSWER = "The shop opens at 10:00 on Sunday.";
const CHECK = "test -s /workspace/hour.txt";
const NO_CONTRACT = {
  deliverables: [],
  statedCheck: null,
  properties: [],
  sizeLimits: [],
  requiredMechanisms: [],
  mechanismGroundings: [],
  examples: [],
};
const FAILING_CHECK = JSON.stringify({
  ...NO_CONTRACT,
  statedCheck: { command: CHECK, expected: { kind: "exit_zero" } },
});
/** The same check, and a required phrase nothing can check: the checking model is asked again in each round. */
const FAILING_CHECK_AND_PHRASE = JSON.stringify({
  ...JSON.parse(FAILING_CHECK),
  requiredMechanisms: ["the posted timetable"],
});
/** A program's own settings that name no `exhaustion`: the task fails when its check fails, or cannot be written or run. */
const GATE = {
  mode: "executed_spec",
  maxRetries: 3,
  onError: "block",
  isolationUnavailable: "abstain",
} as const;
const HARD_GATES = [
  GATE,
  { ...GATE, exhaustion: "fail_closed" },
  { ...GATE, isolationUnavailable: "block" },
] as const;
/** The settings of a server that says it delivers. */
const SERVER = { ...GATE, exhaustion: "deliver_refuted" } as const;

interface Task {
  /** The hard token budget of the task; none when left out. Each model call of the stub uses 5. */
  readonly maxTokens?: number;
  readonly verify: RuntimeAdversarialVerifyOptions;
  /** The checking model's reply to one of its calls; a thrown error is its failed call. */
  readonly extract: (call: number) => string;
  /** Called before a copy for the checks is opened; a thrown error is a copy that does not open. */
  readonly openCopy?: (call: number) => void;
  readonly tools?: Parameters<typeof createAgentLoopExecutor>[0]["buildTools"];
  /** The agent's reply to one of its own calls; the plain answer when left out. */
  readonly answer?: (call: number) => Awaited<ReturnType<ModelProvider["generate"]>>;
}

async function runTask({ verify, extract, tools, answer, maxTokens, openCopy }: Task) {
  const calls = { agent: 0, check: 0 };
  const events: TraceEvent[] = [];
  const usage = { inputTokens: 3, outputTokens: 2, totalTokens: 5 };
  const provider: ModelProvider = {
    id: "stub-model",
    supports: ["text"],
    billing: "free",
    honorsMaxOutputTokens: true,
    hardBudget: { estimateInputTokens: () => 3 },
    async generate(request) {
      if (JSON.stringify(request.messages).includes("verification-contract extractor")) {
        calls.check += 1;
        return { content: extract(calls.check), usage };
      }
      calls.agent += 1;
      return { ...(answer?.(calls.agent) ?? { content: ANSWER }), usage };
    },
    async *stream(request) {
      const response = await this.generate(request);
      if (response.content !== "")
        yield { kind: "model.stream.delta", content: String(response.content) };
      yield { kind: "model.stream.completed", response };
    },
  };
  const ctx = await taskContext(maxTokens, openCopy);
  const shown: string[] = [];
  ctx.reportAgentMessage = (delta) => shown.push(delta);
  ctx.resetAgentMessage = () => shown.splice(0);
  const outcome = await createAgentLoopExecutor({
    provider,
    buildTools: tools ?? (() => []),
    trace: {
      record: (event) => {
        events.push(event);
      },
    },
    organs: () => ({ adversarialVerify: verify }),
  }).executeTask(ctx);
  return {
    outcome,
    calls,
    events,
    /** What a live view of the task has on screen at the end. */
    shown: shown.join(""),
    result: outcome.kind === "completed" || outcome.kind === "failed" ? outcome.result : undefined,
  };
}

describe("a managed task whose finished answer cannot be checked", () => {
  const undone: ReadonlyArray<readonly [string, () => string]> = [
    [
      "the checking call fails",
      () => {
        throw new Error("400 bad request");
      },
    ],
    ["the checking model answers in prose", () => "The answer looks right to me."],
    ["the checking model's reply is cut", () => '{"deliverables": [], "statedCheck": nul'],
    ["the checking model answers nothing", () => ""],
  ];
  for (const [label, extract] of undone) {
    it(`delivers the answer at once, not verified, when ${label}`, async () => {
      const { result, calls, events } = await runTask({ verify: SERVER, extract });
      expect(result?.status).toBe("completed");
      expect(result?.finalMessage?.text).toBe(ANSWER);
      expect(result?.adversarialVerification).toMatchObject({
        status: "abstained",
        mode: "executed_spec",
        capability: "verifier_execution",
      });
      expect(calls).toEqual({ agent: 1, check: 1 });
      const accepted = events.find((event) => event.kind === "model.adversarial_verify.accepted");
      expect(accepted?.data).toMatchObject({
        verificationStatus: "abstained",
        reason: expect.stringContaining("could not extract or run the task contract"),
      });
    });
  }

  it("keeps the answer when the task's budget is used up before the check", async () => {
    const { result, calls } = await runTask({
      verify: SERVER,
      extract: () => FAILING_CHECK,
      maxTokens: 7,
    });
    expect(result?.status).toBe("completed");
    expect(result?.finalMessage?.text).toBe(ANSWER);
    expect(result?.adversarialVerification).toMatchObject({
      status: "abstained",
      capability: "verifier_execution",
    });
    expect(calls).toEqual({ agent: 1, check: 0 });
  });

  it("fails the task on the same replies when the program asked for a hard gate", async () => {
    for (const verify of HARD_GATES) {
      for (const [label, extract] of undone) {
        const { result, calls } = await runTask({ verify, extract });
        expect(result?.status, label).toBe("failed");
        expect(result?.finalMessage, label).toBeUndefined();
        expect(result?.failureReason, label).toContain(
          "Adversarial verification rejected the final solution after 3 repair retries",
        );
        expect(calls, label).toEqual({ agent: 4, check: 4 });
      }
    }
  });

  it("fails a hard gate whose copy never opens, and delivers on a server that says so", async () => {
    const noCopy = {
      extract: () => FAILING_CHECK,
      openCopy: () => {
        throw new Error("no copy");
      },
    };
    for (const verify of HARD_GATES) {
      expect((await runTask({ ...noCopy, verify })).result?.status).toBe("failed");
    }
    const { result } = await runTask({ ...noCopy, verify: SERVER });
    expect(result?.status).toBe("completed");
    expect(result?.adversarialVerification).toMatchObject({ status: "abstained" });
    // A server that delivers but requires isolation gets no answer without a copy.
    const blocked = await runTask({
      ...noCopy,
      verify: { ...SERVER, isolationUnavailable: "block" },
    });
    expect(blocked.result?.status).toBe("failed");
    expect(blocked.result?.finalMessage).toBeUndefined();
  });
});

describe("a managed task whose check still fails after its repairs", () => {
  const SENTENCE = `An independent check could not confirm this: the spec's stated acceptance check did not pass: \`${CHECK}\``;

  it("delivers the last answer with one sentence that says what the check found, marked refuted", async () => {
    const { result, calls, shown } = await runTask({
      verify: SERVER,
      extract: () => FAILING_CHECK,
    });
    expect(result?.status).toBe("completed");
    expect(result?.finalMessage?.text).toBe(`${ANSWER}\n\n${SENTENCE}`);
    // A live view holds no rejected draft: the answer arrives with its sentence, in the result.
    expect(shown).toBe("");
    expect(result?.adversarialVerification).toMatchObject({
      status: "refuted",
      mode: "executed_spec",
      retries: 3,
      claim: SENTENCE,
    });
    expect(calls.agent).toBe(4);
  });

  // An earlier check ran and failed; the one of the last round could not be done.
  const later: ReadonlyArray<readonly [string, Omit<Task, "verify">]> = [
    [
      "the checking call fails",
      {
        extract: (call) => {
          if (call > 1) throw new Error("400 bad request");
          return FAILING_CHECK_AND_PHRASE;
        },
      },
    ],
    [
      "the token budget is used up",
      // Two calls of the check in the first round, then the repair: 5 tokens each, and too few for one more.
      { extract: () => FAILING_CHECK_AND_PHRASE, maxTokens: 23 },
    ],
    [
      "the copy does not open",
      {
        extract: () => FAILING_CHECK,
        openCopy: (call) => {
          if (call > 1) throw new Error("no copy");
        },
      },
    ],
    [
      "the checking call fails and the answer is worded anew",
      {
        extract: (call) => {
          if (call > 1) throw new Error("400 bad request");
          return FAILING_CHECK_AND_PHRASE;
        },
        answer: (call) => ({ content: call === 1 ? "Sunday: 10:00." : ANSWER }),
      },
    ],
  ];
  for (const [label, task] of later) {
    it(`still says what the check found when, in a later round, ${label}`, async () => {
      const { result, calls, events } = await runTask({ ...task, verify: SERVER });
      expect(result?.status).toBe("completed");
      expect(result?.finalMessage?.text).toBe(`${ANSWER}\n\n${SENTENCE}`);
      expect(result?.adversarialVerification).toMatchObject({
        status: "refuted",
        mode: "executed_spec",
        retries: 1,
        claim: SENTENCE,
      });
      // The check that could not be done asks for no further repair.
      expect(calls.agent).toBe(2);
      expect(events.some((event) => event.kind === "model.adversarial_verify.accepted")).toBe(
        false,
      );
      for (const verify of HARD_GATES) {
        expect((await runTask({ ...task, verify })).result?.status).toBe("failed");
      }
    });
  }

  it("says only that the work is not verified when a tool changed it after the failed check", async () => {
    const { result } = await runTask({
      verify: SERVER,
      extract: later[0]![1].extract,
      answer: (call) =>
        call === 2
          ? { content: "", toolCalls: [{ id: "w1", name: "write_hour", arguments: {} }] }
          : { content: ANSWER },
      tools: (): ToolDefinition[] => [
        {
          name: "write_hour",
          description: "Write the hour.",
          inputSchema: { type: "object", properties: {} },
          annotations: { approval: { mode: "never" } },
          execute: async () => ({ ok: true }),
        },
      ],
    });
    expect(result?.status).toBe("completed");
    expect(result?.finalMessage?.text).toBe(ANSWER);
    expect(result?.adversarialVerification).toMatchObject({ status: "abstained" });
  });

  it("fails the task when the program asked for a hard gate", async () => {
    for (const verify of HARD_GATES) {
      const { result } = await runTask({ verify, extract: () => FAILING_CHECK });
      expect(result?.status).toBe("failed");
      expect(result?.finalMessage).toBeUndefined();
      expect(result?.failureReason).toContain("the spec's stated acceptance check did not pass");
    }
  });

  it("gives a nested member's answer to its caller with the same sentence", async () => {
    let member: RunOutput | undefined;
    const { result } = await runTask({
      verify: { ...SERVER, maxRetries: 0 },
      extract: () => FAILING_CHECK,
      answer: (call) =>
        call === 1
          ? { content: "", toolCalls: [{ id: "d1", name: "delegate", arguments: {} }] }
          : { content: ANSWER },
      tools: (_provider, _spec, _context, nested): ToolDefinition[] => [
        {
          name: "delegate",
          description: "Ask a member.",
          inputSchema: { type: "object", properties: {} },
          annotations: { approval: { mode: "never" } },
          async execute() {
            member = await nested.run({
              agentId: "member",
              name: "Member",
              instructions: "Answer.",
              input: `When does the shop open? Acceptance check: \`${CHECK}\` must exit 0.`,
              toolNames: [],
              sessionId: "m1",
            });
            return { text: member.content };
          },
        },
      ],
    });
    expect(result?.status).toBe("completed");
    expect(member?.content).toBe(`${ANSWER}\n\n${SENTENCE}`);
  });

  it("shows a program the refuted receipt of its own verifier, and leaves the answer's text alone", async () => {
    const { result } = await runTask({
      extract: () => "",
      verify: {
        maxRetries: 0,
        verifier: {
          verify: async () => ({
            protocol: "omega-adversarial-verify/v0",
            verdict: "likely_wrong",
            accept: false,
            refutation: "the hour is not confirmed",
          }),
        },
      },
    });
    expect(result?.status).toBe("completed");
    expect(result?.finalMessage?.text).toBe(ANSWER);
    expect(result?.adversarialVerification).toMatchObject({
      status: "refuted",
      mode: "injected",
      refutation: "the hour is not confirmed",
    });
  });
});

async function taskContext(
  maxTokens?: number,
  openCopy?: (call: number) => void,
): Promise<ManagedTaskExecutionContext> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "omega-managed-answer-check-"));
  const copyDir = await mkdtemp(path.join(tmpdir(), "omega-managed-answer-check-copy-"));
  scratchDirs.push(rootDir, copyDir);
  const now = "2026-07-23T00:00:00.000Z";
  const workspace = { id: "workspace", rootDir, providerId: "fixture", createdAt: now };
  let memory = 0;
  let copies = 0;
  return {
    task: {
      protocol: OMEGA_AGENT_TASK_PROTOCOL,
      id: "task",
      agentId: "agent",
      title: "Opening hour",
      status: "running",
      input: {
        kind: "agent-goal",
        goal: `When does the shop open? Use the posted timetable. Write the hour to /workspace/hour.txt. Acceptance check: \`${CHECK}\` must exit 0.`,
      },
      lineage: {
        protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
        treeId: "tree",
        rootTaskId: "task",
        nodeId: "root",
        kind: "root",
        depth: 0,
        dependencies: [],
      },
      cursor: 0,
      approvedStepIndexes: [],
      stepResults: [],
      approvals: [],
      spend: { costUsd: 0, tokens: 0 },
      createdAt: now,
      updatedAt: now,
    },
    spec: createManagedAgentSpec({
      id: "agent",
      name: "Agent",
      purpose: "Answer.",
      accountId: "account",
      memoryScope: {
        protocol: "omega-memory-scope-ref/v0",
        id: "scope",
        scope: "process",
        agentId: "agent",
      },
      sandboxPolicy: { kind: "container" },
      approvalPolicy: { riskyActions: "deny" },
      ...(maxTokens !== undefined ? { budget: { perTask: { maxTokens } } } : {}),
    }),
    workspace,
    sandbox: {
      kind: "container",
      supportsHostWorkspaceFilesystem: true,
      supportsIsolatedVerificationAttempts: true,
      createWorkspace: async () => {
        throw new Error("unexpected workspace creation");
      },
      destroyWorkspace: async () => {},
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 }),
      collectArtifacts: async () => [],
      // The copy the checks run in: hour.txt was never written, so every check of it fails.
      beginIsolatedVerificationAttempt: async () => (
        openCopy?.(++copies),
        {
          workspace: { ...workspace, id: "copy", rootDir: copyDir },
          workspaceRoot: "/workspace",
          exec: async (command: { args?: readonly string[] }) => {
            const script = command.args?.join(" ") ?? "";
            return {
              exitCode: script.includes("hour.txt") ? 1 : 0,
              stdout: script.includes("OMEGA_V_SNAPSHOT=")
                ? "OMEGA_V_SNAPSHOT=/tmp/omega-executed-spec.test123\n"
                : "",
              stderr: "",
              timedOut: false,
              durationMs: 0,
            };
          },
          readFile: async () => "",
          writeFile: async () => {},
          listFiles: async () => [],
          deleteFile: async () => {},
          dispose: async () => {},
        }
      ),
    },
    artifacts: undefined,
    appendMemory: () => ({ id: `memory-${++memory}` }),
    recallMemory: async () => ({
      protocol: "omega-memory-pack/v0",
      packedAt: now,
      tokenBudget: 1024,
      tokensUsed: 0,
      items: [],
      dropped: [],
    }),
    verify: async () => {
      throw new Error("unexpected verification");
    },
    requestApproval: async () => ({ status: "approved" }),
    commitStep: async () => {},
    recordModelAttempt: async () => "created",
    reserveModelSpend: async () => "created",
    settleModelSpend: async () => "created",
    recordModelUsage: async () => "created",
  } as unknown as ManagedTaskExecutionContext;
}
