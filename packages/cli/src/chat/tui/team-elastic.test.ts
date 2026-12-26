/** Elastic teams on the board, from the real turn and the real runner of its members: only the model is made up. */
import type { ModelProvider, ModelRequest, ToolCall, ToolResult } from "@omega/core";
import { describe, expect, it } from "vitest";
import { elasticStreamEvents } from "../../society/elastic-stream-events.js";
import { runElasticSocietyChatTurn } from "../../society/elastic-turn.js";
import { currentHelper } from "../../society/member-watch.js";
import {
  createToolCapableElasticMemberRunner,
  type ToolCapableMemberRuntime,
} from "../../society/tool-member-runner.js";
import { TeamBoards } from "./team-boards.js";
import { cleaned } from "./team-recorded.test-helper.js";
import type { TeamHelper } from "./team-rows.js";

const LONG =
  " Read the whole file from the first line to the last one, look at every place where text of a person comes in, say for each place whether it is checked and how, and end with a short list of what is missing, the most important first.";

/** Splits every request into `tasks`. */
function planner(tasks: readonly string[]): ModelProvider {
  const reply = ({ agent }: ModelRequest) => ({
    content: agent.id === "elastic-decomposer" ? JSON.stringify(tasks) : "All files were read.",
  });
  return {
    id: "made-up",
    supports: ["text"],
    generate: async (request: ModelRequest) => reply(request),
    async *stream(request: ModelRequest) {
      yield { kind: "model.stream.completed", response: reply(request) };
    },
  } as unknown as ModelProvider;
}

/** One message with an elastic team for each list of tasks, all at the same time. */
async function message(...teams: readonly (readonly string[])[]): Promise<{
  readonly helpers: readonly TeamHelper[];
  /** What each helper's own run was told to do, by the tokens it used: no two use the same number. */
  readonly spent: ReadonlyMap<number, string>;
}> {
  const boards = new TeamBoards(() => ({ text: "Look at each file", at: Date.now() }));
  boards.messageBegan();
  const to = cleaned({
    onSocietyBoardEvent: (event) => boards.event(event),
    onTeamWatch: (event) => boards.watch(event),
  });
  const spent = new Map<number, string>();
  const planned: number[] = [];
  const runtime: ToolCapableMemberRuntime = {
    run: async (_agent, input, options) => {
      const inputTokens = 10_000 + spent.size;
      spent.set(inputTokens, String(input.input));
      const call = {
        id: `c${inputTokens}`,
        name: "file_read",
        arguments: { path: `src/${inputTokens}.ts` },
      } as unknown as ToolCall;
      options?.onToolExecutionStarted?.(call);
      to.onTeamWatch({
        kind: "usage",
        at: Date.now(),
        model: "made-up",
        inputTokens,
        outputTokens: 1,
        cachedTokens: 0,
        of: currentHelper()!,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      options?.onToolExecutionSettled?.(
        { id: call.id, name: "file_read", ok: true, content: "text" } as unknown as ToolResult,
        { call } as never,
      );
      return { content: `Read ${inputTokens}.`, toolResults: [] } as never;
    },
  };
  await Promise.all(
    teams.map((tasks) => {
      const events = elasticStreamEvents((event) => to.onSocietyBoardEvent(event as never));
      return runElasticSocietyChatTurn({
        text: "Look at each file",
        provider: planner(tasks),
        maxMembers: 3,
        maxConcurrent: 3,
        onEvent: events,
        onTasks: (count) => {
          planned.push(count);
          to.onTeamWatch({ kind: "tasks", at: Date.now(), runId: events.runId, tasks: count });
        },
        memberRunner: createToolCapableElasticMemberRunner({
          runtime,
          watch: (event) => to.onTeamWatch(event),
          runId: events.runId,
          baseAgent: { id: "chat", name: "Chat", instructions: "", model: "made-up", tools: [] },
          tools: [],
          sessionId: "s",
          workspaceId: "w",
        }),
      });
    }),
  );
  // The number is told before anybody begins, and nobody is left over at the end.
  expect(planned).toHaveLength(teams.length);
  expect(boards.running!.toBegin).toBe(0);
  expect(planned.reduce((sum, count) => sum + count, 0)).toBe(boards.running!.helpers.size);
  return { helpers: [...boards.running!.helpers.values()], spent };
}

/** Every helper has the tokens and the step of the run that had its task. */
function expectOwn({ helpers, spent }: Awaited<ReturnType<typeof message>>, count: number): void {
  expect(helpers).toHaveLength(count);
  expect(new Set(helpers.map((helper) => helper.tokens?.input)).size).toBe(count);
  for (const helper of helpers) {
    const input = helper.tokens?.input ?? 0;
    expect(spent.get(input)).toContain(helper.task.replace(/…$/u, ""));
    expect(helper.steps.map((step) => step.words.subject)).toEqual([`src/${input}.ts`]);
    expect(helper.sentence).toBe(`Read ${input}.`);
  }
}

describe("a helper of an elastic team has what its own run reports", () => {
  it("with short tasks, and with tasks longer than an event carries", async () => {
    for (const more of ["", LONG])
      expectOwn(
        await message(
          [1, 2, 3].map((n) => `File ${n}: say what is missing in src/part${n}.ts.${more}`),
        ),
        3,
      );
  });

  it("when several files are packed into one task", async () => {
    const made = await message(
      Array.from({ length: 9 }, (_, n) => `File ${n + 1}: say what is missing.${LONG}`),
    );
    expectOwn(made, 3);
    expect(made.helpers.some((helper) => helper.task.startsWith("Do all 4"))).toBe(true);
  });

  it("when the tasks differ only behind what an event carries, and when two teams work at once", async () => {
    const same = [1, 2, 3].map((n) => `Look at the shop.${LONG} You take part ${n}.`);
    const one = await message(same);
    expectOwn(one, 3);
    expect(
      [...one.spent.values()].filter((text) => text.includes("You take part 2.")),
    ).toHaveLength(1);
    const two = await message(same, same);
    expectOwn(two, 6);
    for (const helper of two.helpers)
      expect(two.helpers.filter((other) => other.team === helper.team)).toHaveLength(3);
  });
});
