// A chat turn whose copies are over a worker's budget: the next turn's model reads this turn's reply from the agent step's
// output, so that reply is either the agent's own answer or, when it does not fit either, a failed one that history leaves out.
import { agent, createOmega, InMemoryTraceSink, tool } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { isJsonObject, type StudioRunView } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import { agentAnswerOf } from "../chat-messages-state.js";
import { loadChatAgentEntry } from "../chat/agent-kind.js";
import { editedTurnOf, historyTextOf, replyOf } from "../chat/attempts.js";
import { StudioChatTree } from "../chat/transcript.js";
import { executeWorkerAttempt, returnableRun } from "./exec.js";

type Run = Parameters<typeof returnableRun>[0];
const LEFT_OUT = /^Not kept here: \d+\.\d MB\. .*write it to a file and return the file's path\.$/;
const turn = { message: "hi", history: [], chat: { turn: "t1", after: null } };
const size = (value: unknown) => JSON.stringify(value).length;

/** What the model is given of this turn when the next message is sent. */
function historyAfter(run: Run) {
  const view = run as unknown as StudioRunView,
    historyText = historyTextOf(view);
  return new StudioChatTree([
    {
      runId: "r1",
      turn,
      reply: replyOf(view, []),
      ...(historyText === undefined ? {} : { historyText }),
    },
  ]).historyAfter("r1");
}

/** A chat agent run as a worker runs it; `answer` is given after one call of a tool that returns `rows`, when there are any. */
function chatRun(id: string, answer: string, rows?: string) {
  const model = functionModel({
    id,
    stream: false,
    respond: (request) =>
      rows === undefined || request.messages.some((message) => message.role === "tool")
        ? answer
        : {
            content: "",
            toolCalls: [{ id: "call-1", name: "export_rows", arguments: { what: "all" } }],
          },
  });
  const exportRows = tool({
    name: "export_rows",
    description: "Export rows",
    inputSchema: { what: "string" },
    execute: async () => ({ rows: rows ?? "" }),
  });
  const helper = agent({
    id: "helper",
    name: "Helper",
    model: model.id,
    instructions: "Help.",
    memory: false,
    ...(rows === undefined ? {} : { tools: [exportRows] }),
  });
  const app = createOmega({ providers: [model], agents: [helper], trace: new InMemoryTraceSink() });
  const { fixture } = loadChatAgentEntry(helper, {
    module: { app },
    where: "./helper.ts#helper",
  }) as unknown as { fixture: unknown };
  return async (runResultMaxBytes?: number) => {
    let sent = 0;
    const run = await executeWorkerAttempt(
      {
        fixtures: new Map([["entry", fixture]]),
        askTool: async () => ({ approved: true }),
        sendEvent: async (message: { event: unknown }) => {
          sent += size(message.event);
          return {};
        },
        ...(runResultMaxBytes === undefined ? {} : { runResultMaxBytes }),
      } as unknown as Parameters<typeof executeWorkerAttempt>[0],
      {
        entryId: "entry",
        attempt: `${id}-${runResultMaxBytes}`,
        input: turn,
        context: {},
        liveBreakpoints: false,
      } as unknown as Parameters<typeof executeWorkerAttempt>[1],
    );
    return { run, sent };
  };
}

const agentOutput = (run: Run) => {
  const output = run.steps.filter((step) => step.kind === "agent").at(-1)?.output;
  if (!isJsonObject(output))
    throw new Error(`The agent step has no output record: ${String(output).slice(0, 200)}`);
  return output;
};

describe("a chat turn too large to send the parent whole", () => {
  it("gives the next turn the agent's own long answer, or a failed reply when the answer does not fit", async () => {
    const answer = `The invoice total is 42. ${"x".repeat(100 * 1024)}`,
      go = chatRun("long-answer", answer);
    const whole = await go();
    expect(historyAfter(whole.run)).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: answer },
    ]);
    const { run } = await go(whole.sent + size(whole.run) - 50 * 1024);
    expect(run.status).toBe("succeeded");
    expect(size(run)).toBeLessThan(size(whole.run) - 50 * 1024);
    expect(historyAfter(run)).toEqual(historyAfter(whole.run));
    expect(agentAnswerOf(agentOutput(run))?.content).toBe(answer);
    const { run: refused } = await go(whole.sent + 50 * 1024);
    expect(refused).toMatchObject({
      status: "failed",
      steps: [],
      output: { error: expect.stringMatching(/^run result too large to return/) },
    });
    expect(historyAfter(refused)).toEqual([{ role: "user", content: "hi" }]);
  }, 60_000);

  it("keeps a short answer beside a large tool result, and says at that result that it was not kept", async () => {
    const go = chatRun("large-tool-result", "The invoice total is 42.", "y".repeat(1024 * 1024));
    const whole = await go();
    const { run } = await go(whole.sent + size(whole.run) - 512 * 1024);
    expect(run.status).toBe("succeeded");
    expect(historyAfter(run)).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "The invoice total is 42." },
    ]);
    expect(agentAnswerOf(agentOutput(run))).toEqual({
      id: expect.any(String),
      content: "The invoice total is 42.",
    });
    expect(agentOutput(run).toolResults).toEqual([
      expect.objectContaining({
        id: "call-1",
        name: "export_rows",
        ok: true,
        content: expect.stringMatching(LEFT_OUT),
      }),
    ]);
    expect(replyOf(run as unknown as StudioRunView, []).toolCalls).toMatchObject([
      { id: "call-1", name: "export_rows", ok: true, result: expect.stringMatching(LEFT_OUT) },
    ]);
  }, 60_000);

  it("keeps what a chat is continued by: the session's position, a plain text answer and the message an edit wrote", () => {
    const large = "z".repeat(1024 * 1024),
      asked = {
        message: "as edited",
        history: [{ role: "user", content: "w".repeat(100 * 1024) }],
        chat: turn.chat,
      };
    const step = (nodeId: string, kind: string, output: unknown) => ({
      nodeId,
      kind,
      status: "succeeded",
      superstep: 0,
      startedAt: "",
      endedAt: "",
      output,
    });
    const ended = (...steps: unknown[]) =>
      returnableRun(
        {
          id: "workflow_run_1",
          workflowId: "chat",
          traceId: "trace_1",
          status: "succeeded",
          startedAt: "",
          endedAt: "",
          supersteps: 1,
          output: "done",
          steps,
          checkpoints: [{ id: "cp", state: { large } }],
        } as unknown as Run,
        1024 * 1024,
      );
    const session = { revision: 3, transcript: [{ role: "tool", content: large }] };
    const run = ended(
      step("in", "input", asked),
      step("agent", "agent", {
        content: "42",
        omegaAgentSession: session,
        toolResults: [{ id: "a", name: "read", ok: true, content: large, metadata: { large } }],
        note: large,
      }),
    );
    expect(agentOutput(run)).toEqual({
      content: "42",
      omegaAgentSession: { revision: 3, transcript: expect.stringMatching(LEFT_OUT) },
      note: expect.stringMatching(LEFT_OUT),
      toolResults: [{ id: "a", name: "read", ok: true, content: expect.stringMatching(LEFT_OUT) }],
    });
    expect(
      editedTurnOf({ ...run, lineage: { editedNodeIds: ["in"] } } as unknown as StudioRunView, turn)
        .message,
    ).toBe("as edited");
    const plain = `The total is 42. ${"x".repeat(100 * 1024)}`;
    expect(historyAfter(ended(step("agent", "agent", plain)))).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: plain },
    ]);
    const wrapped = agentOutput(
      ended(
        step("agent", "agent", {
          omegaCommand: {
            goto: "next",
            update: {
              id: "run-1",
              agentId: "helper",
              content: plain,
              toolResults: [{ id: "a", name: "read", ok: true, content: large }],
            },
          },
        }),
      ),
    );
    expect(agentAnswerOf(wrapped)).toEqual({ id: "run-1", content: plain });
    expect(JSON.stringify(wrapped)).not.toContain(large);
  });
});
