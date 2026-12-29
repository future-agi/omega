/** An answer that was finished before a mere check stays, unless something after it put it in doubt. */
import type { JsonObject, Message, ToolResult } from "@omega/core";
import { describe, expect, it } from "vitest";
import { answerBeforeCheck, createAnswerBeforeCheck } from "./answer-before-check.js";

const ANSWER = "Fixed the total in cart.js.";
const asks = (runtimeContinuation: string): Message => ({
  role: "user",
  content: "Run the project's tests.",
  metadata: { runtimeContinuation },
});
const calls = (id: string, name: string, args: JsonObject): Message => ({
  role: "assistant",
  content: "",
  toolCalls: [{ id, name, arguments: args }],
});
const result = (id: string, name: string, content: JsonObject = {}, ok = true): ToolResult => ({
  id,
  name,
  ok,
  content,
});
const START: readonly Message[] = [
  { role: "user", content: "fix the total" },
  calls("w1", "edit_file", { path: "cart.js" }),
  { role: "tool", content: "{}", toolCallId: "w1", name: "edit_file" } as Message,
  { role: "assistant", content: ANSWER },
];
const DONE = result("w1", "edit_file");
const said = (more: readonly Message[], results: readonly ToolResult[] = [], start = START) =>
  answerBeforeCheck([...start, ...more], new Map([DONE, ...results].map((one) => [one.id, one])))
    ?.content;
const shell = (command: string, exitCode: number, ok = true) =>
  [
    [asks("verify_before_finish"), calls("t1", "shell", { command })],
    [result("t1", "shell", { exitCode }, ok)],
  ] as const;

describe("the answer before a check", () => {
  it.each(["verify_before_finish", "pre_finish_verify", "pid_final_verify"])(
    "stays when the request for %s failed",
    (why) => {
      expect(said([asks(why)])).toBe(ANSWER);
    },
  );

  it("stays when the tests had passed, or the agent only looked, before the next request failed", () => {
    expect(said(...shell("npm test", 0))).toBe(ANSWER);
    expect(said(...shell("git status", 0))).toBe(ANSWER);
    expect(
      said(
        [asks("verify_before_finish"), calls("r1", "file_read", { path: "cart.js" })],
        [result("r1", "file_read")],
      ),
    ).toBe(ANSWER);
  });

  it.each([
    "completion_contract",
    "completion_audit",
    "contract_verify",
    "adversarial_verify",
    "output_truncation_recovery",
  ])("is not kept when the runtime had something against it: %s", (why) => {
    expect(said([asks(why)])).toBeUndefined();
  });

  it("is not kept when a test failed after it, a file was changed, or nobody knows what a call did", () => {
    expect(said(...shell("npm test", 1, false))).toBeUndefined();
    expect(said(...shell("npm test", 1))).toBeUndefined();
    expect(said(...shell("npm test | tail -3", 0))).toBeUndefined();
    expect(said(...shell("sed -i s/a/b/ cart.js", 0))).toBeUndefined();
    const edit = [asks("verify_before_finish"), calls("e2", "edit_file", { path: "cart.js" })];
    expect(said(edit, [result("e2", "edit_file")])).toBeUndefined();
    expect(said(edit)).toBeUndefined();
    // The run ended before this step was written down.
    expect(said([asks("verify_before_finish")], [result("e9", "edit_file")])).toBeUndefined();
  });

  it("is none without an answer: nothing was asked for, or the text was empty or stood beside a call", () => {
    expect(said([])).toBeUndefined();
    expect(
      said(
        [asks("verify_before_finish")],
        [],
        [...START.slice(0, 3), { role: "assistant", content: " " }],
      ),
    ).toBeUndefined();
    expect(said([asks("verify_before_finish")], [], START.slice(0, 2))).toBeUndefined();
    expect(
      said([asks("verify_before_finish"), { role: "user", content: "stop, do the other file" }]),
    ).toBeUndefined();
  });

  it("becomes the output of the run, with what the turn cost, and without the check in its transcript", () => {
    const kept = createAnswerBeforeCheck();
    expect(kept.output({ agentId: "a", sessionId: "s" })).toBeUndefined();
    kept.trace({ kind: "run.started", runId: "run-1", traceId: "trace-1" });
    kept.trace({ kind: "run.started", runId: "run-of-a-helper", traceId: "trace-2" });
    kept.heard({ usage: { inputTokens: 10, outputTokens: 2 } });
    kept.heard({ usage: { inputTokens: 5, outputTokens: 1 } });
    kept.saw(DONE);
    kept.committed([...START, asks("verify_before_finish")]);
    expect(kept.output({ agentId: "a", sessionId: "s" })).toMatchObject({
      id: "run-1",
      traceId: "trace-1",
      content: ANSWER,
      messages: START,
      toolResults: [DONE],
      usage: { inputTokens: 15, outputTokens: 3 },
      metadata: { extraCheck: { status: "not_finished" } },
    });
  });
});
