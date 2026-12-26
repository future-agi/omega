/**
 * Helpers that the chat starts with `delegate_to_society` wait for a person's answer without losing their time: neither
 * a helper's own limit nor the team's runs while the approval card is open or waits its turn. The real tool, engine and
 * approval gate, with scripted members.
 */
import { describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  createRecordedWorkerProvider,
  type AgentSpec,
  type RunOutput,
  type ToolExecutionContext,
} from "@omega/core";
import { createMockEmergenceProvider } from "@omega/core/testing";
import type { ToolCapableMemberRuntime } from "../society/tool-member-runner.js";
import { requestChatConfirmation } from "./approval-gate.js";
import {
  createCooperativeDelegateSocietyTool,
  createDelegateSocietyWiring,
} from "./delegate-society-wiring.js";
import type { ChatCommandIo } from "./types.js";

const BASE_AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "base",
  model: "fixture",
  tools: [],
};
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Two helpers at once; each asks to run a command and works on when it may. `cards` answers the questions. */
async function delegate(
  limits: { readonly maxWallClockMs: number; readonly perSubtaskMs: number },
  confirm: NonNullable<ChatCommandIo["confirm"]>,
  signal?: AbortSignal,
) {
  const wiring = createDelegateSocietyWiring();
  const io: ChatCommandIo = { confirm };
  const answers: boolean[] = [];
  const ended: string[] = [];
  const runtime: ToolCapableMemberRuntime = {
    async run(agent, input): Promise<RunOutput> {
      let working = true;
      const stopped = () => {
        if (working) ended.push(String(input.signal?.reason));
      };
      input.signal?.addEventListener("abort", stopped, { once: true });
      answers.push(
        await requestChatConfirmation(io, true, {
          command: "npm test",
          risk: "high",
          factor: "test",
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
        }),
      );
      await sleep(20);
      input.signal?.throwIfAborted();
      working = false;
      return {
        id: `run-${answers.length}`,
        agentId: agent.id,
        sessionId: input.sessionId ?? "s",
        content: "build auth module: done",
        messages: [],
        toolResults: [],
        learningItems: [],
        memoriesWritten: [],
        traceId: `trace-${answers.length}`,
      };
    },
  };
  wiring.attachMemberBinding({
    runtime,
    baseAgent: BASE_AGENT,
    tools: [],
    sessionId: "person-wait",
    workspaceId: "workspace",
  });
  if (signal !== undefined) wiring.attachSignal(() => signal);
  const tool = createCooperativeDelegateSocietyTool({
    provider: createRecordedWorkerProvider([]),
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(
      [1, 2].map((i) => ({
        id: `part-${i}`,
        objective: `build auth module part ${i}`,
        role: "implementer",
        dependsOn: [],
        successCriterion: "done",
      })),
    ),
    termination: limits,
    wiring,
  });
  const began = Date.now();
  const result = await Promise.resolve(
    tool.execute({ task: "build auth module" }, {} as unknown as ToolExecutionContext),
  ).catch((error: unknown) => ({ ok: false, error: String(error) }));
  return { result, answers, ended, tookMs: Date.now() - began };
}

describe("helpers of the chat that wait for a person", () => {
  it("are still there when the answers come after more than their own and the team's time, one card after the other", async () => {
    let line: Promise<void> = Promise.resolve();
    let open = 0;
    const { result, answers, ended } = await delegate(
      { maxWallClockMs: 1_000, perSubtaskMs: 700 },
      async () => {
        open += 1;
        line = line.then(() => sleep(1_200));
        await line;
        open -= 1;
        return true;
      },
    );
    expect(answers).toEqual([true, true]);
    expect(ended).toEqual([]);
    expect(open).toBe(0);
    expect(result).toMatchObject({ ok: true });
  }, 30_000);

  it("stop with the turn while their cards are open", async () => {
    const esc = new AbortController();
    setTimeout(() => esc.abort(new Error("the person pressed Esc")), 900);
    const { ended, answers, tookMs } = await delegate(
      { maxWallClockMs: 60_000, perSubtaskMs: 500 },
      async (request) =>
        new Promise<boolean>((resolve) => {
          request.signal?.addEventListener("abort", () => resolve(true), { once: true });
        }),
      esc.signal,
    );
    expect(ended).toHaveLength(2);
    expect(answers).toEqual([false, false]);
    expect(tookMs).toBeGreaterThan(800);
    expect(tookMs).toBeLessThan(5_000);
  }, 30_000);
});
