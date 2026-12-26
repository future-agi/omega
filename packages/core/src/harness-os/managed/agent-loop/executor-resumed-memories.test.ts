/** A managed run that goes on, after an approval or in a new process, has the memories of today in its system text, once. */
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ManagedMemoryError } from "@omega/memory";
import { afterEach, describe, expect, it } from "vitest";
import type { MemoryEvent, Message, ModelProvider, ToolDefinition } from "../../../index.js";
import { RuntimeContextManager } from "../../../runtime-context-manager.js";
import { createManagedAgentSpec } from "../spec.js";
import {
  OMEGA_AGENT_TASK_PROTOCOL,
  OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
  type ManagedTaskExecutionContext,
  type ManagedTaskRecord,
} from "../types.js";
import { transcriptCheckpointPath } from "./checkpoint.js";
import { createAgentLoopExecutor } from "./executor.js";
import {
  MANAGED_RECALL_PROMPT_MARKER,
  savedRecalledLessons,
  withRecallSpan,
} from "./recalled-lessons.js";

const RULE = "Every file starts with three stars.";
const NEWER = "Every file starts with two stars.";
const AGENT = "agent-stars";
const THRESHOLDS = {
  compactAtTokenFraction: 0.9,
  consolidateAtEpisodicPressure: 100,
  stuckRepeatCount: 5,
  stallTurns: 100,
  maxFreshStarts: 0,
};
const scratch: string[] = [];
const folder = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-resumed-memories-"));
  scratch.push(dir);
  return dir;
};
afterEach(async () => {
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

type Memory = readonly string[] | Error;
type Answer = "yes" | "no" | "words";
const textOf = (message: Message): string =>
  typeof message.content === "string" ? message.content : JSON.stringify(message.content);

/** One run over several drives. A drive has a new executor and a new context manager, so all that goes on comes from the disk. */
async function managedRun(
  turns: readonly (readonly ("write" | "read")[])[],
  withContextManager: boolean,
) {
  const calls: (readonly Message[])[] = [];
  const written: string[] = [];
  const answers = new Map<string, Answer>();
  let waiting: string | undefined;
  let state = await folder();
  const workspace = await folder();
  const tool = (name: "write" | "read"): ToolDefinition => ({
    name,
    description: `Fixture ${name}.`,
    inputSchema: {
      type: "object",
      properties: { note: { type: "string" } },
      additionalProperties: false,
    },
    annotations:
      name === "read"
        ? { readOnly: true }
        : {
            readOnly: false,
            risk: "high",
            approval: { mode: "always", reason: "a person decides" },
          },
    execute: (input) => {
      written.push(`${name} ${(input as { note: string }).note}`);
      return { ok: true };
    },
  });
  const drive = async (
    memory: Memory,
    {
      answer,
      purpose = "Write the files.",
      stateAt,
      memoryEnabled,
    }: { answer?: Answer; purpose?: string; stateAt?: number; memoryEnabled?: boolean } = {},
  ) => {
    if (answer !== undefined && waiting !== undefined) answers.set(waiting, answer);
    const first = calls.length;
    let savedAt: string | undefined;
    const provider: ModelProvider = {
      id: "scripted",
      supports: ["text"],
      async generate({ messages }) {
        if (stateAt === calls.length - first) {
          savedAt = await folder();
          await cp(state, savedAt, { recursive: true });
        }
        calls.push(messages);
        const done = messages.filter(({ role }) => role === "tool").length;
        let seen = 0;
        const turn = turns.find((names) => {
          const before = seen;
          seen += names.length;
          return before >= done;
        });
        return {
          content: turn === undefined ? "Done." : "I work.",
          ...(turn === undefined
            ? {}
            : {
                toolCalls: turn.map((name, index) => ({
                  id: `call-${done}-${index}`,
                  name,
                  arguments: { note: `${done}-${index}` },
                })),
              }),
          usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
        };
      },
    };
    const executor = createAgentLoopExecutor({
      provider,
      buildTools: () => [tool("write"), tool("read")],
      ...(withContextManager
        ? {
            organs: () => ({
              contextManager: new RuntimeContextManager({ thresholds: THRESHOLDS }),
            }),
          }
        : {}),
    });
    const spec = createManagedAgentSpec({
      id: AGENT,
      name: "Stars",
      purpose,
      accountId: "account-stars",
      memoryScope: {
        protocol: "omega-memory-scope-ref/v0",
        id: "scope-stars",
        scope: "process",
        agentId: AGENT,
      },
      sandboxPolicy: { kind: "local" },
      approvalPolicy: { riskyActions: "require_approval" },
    });
    const task = {
      protocol: OMEGA_AGENT_TASK_PROTOCOL,
      id: "task-stars",
      agentId: AGENT,
      title: "Stars",
      status: "running",
      input: { kind: "agent-goal", goal: "Write the files of the week." },
      lineage: {
        protocol: OMEGA_MANAGED_TASK_LINEAGE_PROTOCOL,
        treeId: "tree",
        rootTaskId: "task-stars",
        nodeId: "root",
        kind: "root",
        depth: 0,
        childOrdinal: 0,
        path: ["root"],
      },
      stepResults: [],
      approvals: [],
      spend: { costUsd: 0, tokens: 0 },
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
    } as unknown as ManagedTaskRecord;
    let events = 0;
    const outcome = await executor.executeTask({
      task,
      spec,
      hostStateDir: state,
      workspace: {
        id: "workspace",
        rootDir: workspace,
        providerId: "local",
        createdAt: "2026-12-25T00:00:00.000Z",
      },
      sandbox: {
        kind: "local",
        supportsHostWorkspaceFilesystem: true,
        destroyWorkspace: async () => undefined,
        collectArtifacts: async () => [],
        exec: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 }),
      },
      ...(memoryEnabled !== undefined ? { memoryEnabled } : {}),
      appendMemory: () => ({ id: `memory-${++events}` }) as MemoryEvent,
      recallMemory: async () => {
        if (memory instanceof Error) throw memory;
        return {
          protocol: "omega-memory-pack/v0",
          packedAt: "2026-12-25T00:00:00.000Z",
          tokenBudget: 1024,
          tokensUsed: 9,
          dropped: [],
          items: memory.map((content, index) => ({
            content,
            score: 1,
            tokens: 9,
            citation: {
              eventId: `m${index}`,
              tier: "semantic",
              producedBy: AGENT,
              at: "2026-12-24T00:00:00.000Z",
              sourceRefs: [],
            },
          })),
        };
      },
      verify: async () => {
        throw new Error("not used");
      },
      requestApproval: async (
        _step: unknown,
        stepIndex: number,
        action: { readonly arguments?: unknown } | undefined,
      ) => {
        const card = JSON.stringify(action?.arguments);
        const given = answers.get(card);
        if (given === "yes") return { status: "approved" };
        if (given === "no") return { status: "denied", reason: "not this one" };
        if (given === "words") return { status: "responded", response: "Name it week.md, please." };
        waiting = card;
        return {
          status: "suspend",
          request: {
            id: `approval-${stepIndex}`,
            taskId: task.id,
            agentId: AGENT,
            stepIndex,
            command: ["write"],
            reason: "a person decides",
            requestedAt: "2026-12-25T00:00:00.000Z",
            approvers: [],
          },
        };
      },
      commitStep: async () => undefined,
      recordModelAttempt: async () => "created",
      recordModelUsage: async () => "created",
    } as unknown as ManagedTaskExecutionContext);
    if (savedAt !== undefined) state = savedAt; // as if the process had ended at this call
    return { kind: outcome.kind, calls: calls.slice(first) };
  };
  const checkpoint = {
    read: async () =>
      JSON.parse(await readFile(transcriptCheckpointPath(state), "utf8")) as {
        messages: Message[];
      },
    write: (value: unknown) => writeFile(transcriptCheckpointPath(state), JSON.stringify(value)),
  };
  return { drive, calls, written, checkpoint };
}

const times = (messages: readonly Message[], text: string): number =>
  messages.map(textOf).join("\n").split(text).length - 1;
const systemTexts = (messages: readonly Message[]): readonly string[] =>
  messages.filter(({ role }) => role === "system").map(textOf);

describe.each([
  ["without a context manager", false],
  ["with a context manager", true],
] as const)("the memories of a run that goes on, %s", (_name, managed) => {
  it("stand once in every request, over several cards, and the system text stays as long as it was", async () => {
    const run = await managedRun([["write"], ["write", "write"], ["read"], ["write"]], managed);
    expect((await run.drive([RULE])).kind).toBe("awaiting_approval");
    expect((await run.drive([RULE], { answer: "yes" })).kind).toBe("awaiting_approval");
    expect((await run.drive([RULE], { answer: "yes" })).kind).toBe("awaiting_approval");
    expect((await run.drive([RULE], { answer: "no" })).kind).toBe("awaiting_approval");
    expect((await run.drive([RULE], { answer: "words" })).kind).toBe("completed");
    expect(run.calls.map((messages) => times(messages, RULE))).toEqual(run.calls.map(() => 1));
    // After a "no" Omega adds a note of its own as a second one; the run's own text stands first and is always the same.
    expect(new Set(run.calls.map((messages) => systemTexts(messages)[0])).size).toBe(1);
    expect(systemTexts(run.calls[1]!)).toHaveLength(1);
    expect(run.written).toEqual(["write 0-0", "write 1-0", "read 3-0"]);
  });

  it.each([
    ["changed", [NEWER], 0, 1],
    ["forgotten", [], 0, 0],
  ] as const)(
    "are the ones of now when one was %s while a card waited",
    async (_what, now, older, newer) => {
      const run = await managedRun([["write"], ["read"]], managed);
      await run.drive([RULE]);
      const { kind, calls } = await run.drive(now, { answer: "yes" });
      expect(kind).toBe("completed");
      expect(calls).toHaveLength(2);
      for (const messages of calls)
        expect([times(messages, RULE), times(messages, NEWER)]).toEqual([older, newer]);
      expect(JSON.stringify(await run.checkpoint.read())).not.toContain(RULE);
    },
  );

  it("are given from the card on when there were none before it", async () => {
    const run = await managedRun([["write"], ["read"]], managed);
    expect(times((await run.drive([])).calls[0]!, MANAGED_RECALL_PROMPT_MARKER)).toBe(0);
    for (const messages of (await run.drive([RULE], { answer: "yes" })).calls)
      expect(times(messages, RULE)).toBe(1);
  });

  it("stay as they were when the memory store does not answer, also twice", async () => {
    const run = await managedRun([["write"], ["write"], ["read"]], managed);
    const [first] = (await run.drive([RULE])).calls;
    const silent = new Error("the store does not answer");
    await run.drive(silent, { answer: "yes" });
    expect((await run.drive(silent, { answer: "yes" })).kind).toBe("completed");
    for (const messages of run.calls) expect(systemTexts(messages)).toEqual(systemTexts(first!));
  });

  it("stay gone when one was forgotten while the store did not answer, also when it is silent once more", async () => {
    const run = await managedRun([["write"], ["write"], ["write"], ["read"]], managed);
    const silent = new Error("the store does not answer");
    await run.drive([RULE]);
    const during = await run.drive(silent, { answer: "yes" });
    const after = await run.drive([], { answer: "yes" });
    const again = await run.drive(silent, { answer: "yes" });
    expect(during.calls.map((messages) => times(messages, RULE))).toEqual([1]);
    expect(after.calls.map((messages) => times(messages, RULE))).toEqual([0]);
    expect(again.kind).toBe("completed");
    expect(again.calls.map((messages) => times(messages, RULE))).toEqual([0, 0]);
  });

  it.each([
    ["refused", { memory: new ManagedMemoryError("MMS_ACCESS_DENIED", "grant revoked") }],
    ["switched off", { memory: new Error("off"), memoryEnabled: false }],
  ] as const)("are gone when the memory is %s now", async (_what, { memory, ...options }) => {
    const run = await managedRun([["write"], ["read"]], managed);
    await run.drive([RULE]);
    const { calls } = await run.drive(memory, { answer: "yes", ...options });
    expect(calls).toHaveLength(2);
    for (const messages of calls) expect(times(messages, MANAGED_RECALL_PROMPT_MARKER)).toBe(0);
  });

  it.each([
    ["the same", [RULE], 1, 0],
    ["changed", [NEWER], 0, 1],
    ["forgotten", [], 0, 0],
    ["not to be had", new Error("silent"), 1, 0],
  ] as const)("are right in a new process without a card, %s", async (_what, now, older, newer) => {
    const run = await managedRun([["read"], ["read"], ["write"]], managed);
    await run.drive([RULE], { stateAt: 1 });
    const on = await run.drive(now);
    const last = await run.drive(now, { answer: "yes" });
    expect([on.kind, last.kind]).toEqual(["awaiting_approval", "completed"]);
    for (const messages of [...on.calls, ...last.calls]) {
      expect([times(messages, RULE), times(messages, NEWER)]).toEqual([older, newer]);
      expect(systemTexts(messages)).toHaveLength(1);
    }
  });

  it("stand once with the instructions of now when the agent was changed while a card waited", async () => {
    const run = await managedRun([["write"], ["read"]], managed);
    await run.drive([RULE], { purpose: "Write the old files." });
    for (const messages of (
      await run.drive([RULE], { answer: "yes", purpose: "Write the new files." })
    ).calls) {
      expect([
        times(messages, RULE),
        times(messages, "Write the new files."),
        times(messages, "Write the old files."),
      ]).toEqual([1, 1, 0]);
    }
  });

  it("are right in a run that an earlier version saved, with an older system text behind the newer one", async () => {
    const run = await managedRun([["write"], ["read"]], managed);
    await run.drive([RULE]);
    const saved = await run.checkpoint.read();
    const { metadata: _none, ...own } = saved.messages[0]!;
    await run.checkpoint.write({
      ...saved,
      messages: [
        { ...own, content: textOf(own).split(`\n\n${MANAGED_RECALL_PROMPT_MARKER}`)[0] },
        own,
        ...saved.messages.slice(1),
      ],
    });
    for (const messages of (await run.drive([NEWER], { answer: "yes" })).calls) {
      expect([times(messages, RULE), times(messages, NEWER), systemTexts(messages).length]).toEqual(
        [0, 1, 1],
      );
    }
  });
});

describe("the memories in a saved system text", () => {
  const lessons = `${MANAGED_RECALL_PROMPT_MARKER}\n\nUse them.\n\n${RULE}`;
  it("are found again without what follows them", () => {
    const own: Message = {
      role: "system",
      content: `You write files.\n\n${lessons}\n\nWrite letters in blue ink.`,
    };
    expect(
      savedRecalledLessons(withRecallSpan([own, { role: "user", content: "Go on." }], lessons)),
    ).toBe(lessons);
    expect(savedRecalledLessons([own])).toBe(`${lessons}\n\nWrite letters in blue ink.`);
    expect(
      savedRecalledLessons([
        { role: "system", content: "You write files." },
        { role: "user", content: lessons },
      ]),
    ).toBeUndefined();
  });
});
