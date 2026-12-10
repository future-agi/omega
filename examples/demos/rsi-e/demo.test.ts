// Runs the RSI demo (part e, the tool forge) end to end with --replay: the model replies captured by a
// --live run (fixtures/live-run.json, in the wire format of the route it used), the real provider code,
// the real forge, sandbox and approval path. No key and no network. Part of `pnpm --filter @omega/core test`
// (packages/core/vitest.config.ts includes this file). Without the fixture, the first test fails and the
// rest are skipped: run examples/demos/rsi-e/record.sh to capture it.
import { existsSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { FIXTURE_PATH, QUESTIONS, expectedAnswer, forReplay, runDemo, score, type DemoResult } from "./demo.ts";

const captured = existsSync(FIXTURE_PATH);

test("rsi demo e: the replay fixture was captured by a live run (record.sh)", () => {
  expect(captured, `${FIXTURE_PATH} is missing: run examples/demos/rsi-e/record.sh`).toBe(true);
});

describe.runIf(captured)("rsi demo e: the agent writes and tests its own tool (replay)", () => {
  let result: DemoResult;
  const outcome = (step: string) => result.steps.find((s) => s.step === step);

  test("the demo runs end to end on the captured replies", async () => {
    result = await runDemo("replay", () => undefined);
    expect(result.steps.map((s) => s.step)).toEqual(["a", "b", "c", "d", "e"]);
    expect(result.modelCalls).toBeGreaterThan(0);
    expect(result.modelCalls).toBeLessThanOrEqual(300);
  }, 240_000);

  test("a. without the tool the questions are not answered right", () => {
    expect(outcome("a")?.pass).toBe(true);
    expect(result.baselinePassed).toBeLessThan(QUESTIONS.length);
  });

  test("b. the forge writes the tool and its tests, and runs them in the sandbox", () => {
    expect(outcome("b")?.pass).toBe(true);
    expect(result.toolName).toBeTruthy();
    expect(result.lines.some((line) => /round \d+: \d+ tests written, run in the sandbox: \d+ passed, 0 failed -> pass/.test(line))).toBe(true);
  });

  test("c. a broken draft is refused by its own tests", () => {
    expect(outcome("c")?.pass).toBe(true);
    expect(outcome("c")?.line).toMatch(/refused, [1-9]\d*\/\d+ of its own tests failed/);
    expect(result.lines).toContain("   control: the accepted code, forged again with its tests: adopted");
  });

  test("d. the registered tool answers every question right, each with a call of the tool", () => {
    expect(outcome("d")?.pass).toBe(true);
    expect(result.afterPassed).toBe(QUESTIONS.length);
    expect(result.lines.filter((line) => /^   with \S+, A-\d+: .*\(tool called [1-9]\d*x\) -> right$/.test(line))).toHaveLength(QUESTIONS.length);
  });

  test("e. the review gate asks before the tool is written and before it runs", () => {
    expect(outcome("e")?.pass).toBe(true);
    expect(result.lines.some((line) => line.includes("review: the agent asks to build"))).toBe(true);
    expect(result.lines.some((line) => /review: first call of forged tool \S+, risk high, code sha256 [0-9a-f]{12}… = the code that passed \d+ tests/.test(line))).toBe(true);
  });
});

test("rsi demo e: the checker scores RESULT lines strictly", () => {
  const order = QUESTIONS[0]!;
  const want = expectedAnswer(order);
  const verdict = want.eligible ? "ELIGIBLE" : "NOT_ELIGIBLE";
  expect(score(order, `x\nRESULT ${order} ${want.deadline} ${verdict}`).pass).toBe(true);
  expect(score(order, `RESULT ${order} UNKNOWN`).pass).toBe(false);
  expect(score(order, `RESULT ${order} 2000-01-01 ${verdict}`).pass).toBe(false);
});

test("rsi demo e: the fixture keeps no reasoning text, provider metadata, response id or cost", () => {
  const request = { url: "https://model-gateway.demo.invalid/v1/chat/completions" };
  const chat = forReplay({
    request,
    response: {
      json: {
        id: "gen-1", provider: "SomeProvider", object: "chat.completion", created: 1, system_fingerprint: "fp",
        choices: [{ index: 0, finish_reason: "tool_calls", message: {
          role: "assistant", content: null, reasoning: "r", reasoning_content: "r", reasoning_details: [{ text: "r" }],
          tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup_order", arguments: "{}" } }]
        } }],
        usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3, cost: 0.5 }
      },
      sse: [{ data: { id: "gen-1", provider: "SomeProvider", choices: [{ index: 0, delta: { reasoning: "r", content: "hi" } }] } }, { data: "[DONE]" }]
    }
  });
  expect(chat.response).toEqual({
    status: undefined,
    json: {
      object: "chat.completion",
      choices: [{ index: 0, finish_reason: "tool_calls", message: {
        role: "assistant", content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup_order", arguments: "{}" } }]
      } }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 }
    },
    sse: [{ data: { choices: [{ index: 0, delta: { content: "hi" } }] } }, { data: "[DONE]" }]
  });
  const anthropic = forReplay({
    request: { url: "https://model-gateway.demo.invalid/v1/messages" },
    response: { sse: [
      { event: "message_start", data: { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], usage: { input_tokens: 1, output_tokens: 0, cache_read_input_tokens: 0 } } } },
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "r" } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } }
    ] }
  });
  expect(JSON.stringify(anthropic)).not.toMatch(/thinking|msg_1|"model"/);
  expect(anthropic.response.sse).toHaveLength(2);
});
