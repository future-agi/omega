import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { providerFailureWords } from "./auth-error-hint.js";
import {
  countTranscriptTurns,
  failedTurnsFields,
  formatTranscriptTurnCount,
  resumedTranscriptMessages,
  resumedTurnCount,
} from "./transcript-turns.js";
import { createFailedTurnRecord, failedTurnMessage } from "./turn-checkpoint.js";
import { cutText } from "./turn-work-done.js";

/** Answers a prompt, and fails the ones that start with `fail`. */
class FlakyProvider implements ModelProvider {
  readonly id = "fixture-capture";
  readonly supports = ["text"] as const;
  async generate(request: ModelRequest): Promise<{ content: string }> {
    const last = request.messages.filter((message) => message.role === "user").at(-1)?.content;
    if (typeof last === "string" && last.includes("fail")) throw new Error("upstream unavailable");
    if (typeof last === "string" && last.includes("leave")) return { content: cutText("1. One") };
    return { content: "an answer" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.completed", response: await this.generate(request) };
  }
}

let workspace = "";
beforeEach(() => {
  workspace = path.join(mkdtempSync(path.join(tmpdir(), "omega-failed-turns-")), "ws");
  mkdirSync(workspace);
});
afterEach(() => rmSync(path.dirname(workspace), { recursive: true, force: true }));

describe("a resumed session with failed turns", () => {
  const sessionStore = () => new InMemoryDurableRunStore();
  const chat = async (
    store: InMemoryDurableRunStore,
    lines: readonly string[],
    ...args: string[]
  ) => {
    let text = "";
    const stdout = { write: (chunk: string) => ((text += chunk), true) };
    await chatCommand(
      ["--model", "fixture-capture", "--max-retries", "0", "--session", "s1", ...args],
      {
        stdout,
        isTty: false,
        provider: new FlakyProvider(),
        workspace,
        memory: new InMemoryMemoryStore(),
        sessionStore: store,
        stdin: (async function* () {
          yield* lines;
        })(),
      },
    );
    return text;
  };

  it("does not count an answer that was cut because the person left", async () => {
    const store = sessionStore();
    await chat(store, ["a list, and I leave"]);
    expect(await chat(store, ["/resume s1"])).toMatch(/Your chat is (?:open|loaded) again\./u);
    await chat(store, ["another one"]);
    expect(await chat(store, ["/resume s1"])).toMatch(/ again: 1 message answered\./u);
  });

  it.each([
    [
      ["hello", "please fail"],
      "1 turn restored, 1 failed; the last turn failed: ",
      { restoredTurns: 2, failedTurns: 1 },
    ],
    [
      ["please fail"],
      "0 turns restored, 1 failed; the last turn failed: ",
      { restoredTurns: 1, failedTurns: 1 },
    ],
    [["please fail", "hello"], "1 turn restored, 1 failed ·", { restoredTurns: 2, failedTurns: 1 }],
    [["hello"], "1 turn restored ·", { restoredTurns: 1 }],
  ])(
    "says how many of %j failed, and why the last one did",
    async (prompts, line, fields) => {
      const store = sessionStore();
      await chat(store, [...prompts, "/exit"]);
      const resumed = await chat(store, ["/resume s1", "/exit"]);
      const lastFailed = prompts.at(-1) === "please fail";
      expect(resumed).toContain(line);
      expect(resumed.includes("failed: ")).toBe(lastFailed);
      if (lastFailed)
        expect(resumed.match(/the last turn failed: [^\n]*upstream unavailable/gu)).toHaveLength(2); // at launch and by /resume
      const record = (await chat(store, ["/exit"], "--json"))
        .split("\n")
        .filter((row) => row.startsWith('{"resume":true'))
        .map((row) => JSON.parse(row) as Record<string, unknown>)[0]!;
      const { restoredTurns, failedTurns, lastFailure } = record;
      expect({ restoredTurns, ...(failedTurns !== undefined ? { failedTurns } : {}) }).toEqual(
        fields,
      );
      expect(lastFailure).toEqual(
        lastFailed ? expect.stringContaining("upstream unavailable") : undefined,
      );
    },
    60_000,
  );

  it.each([
    [
      'Model provider claude-opus-5-6 failed: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth access token has been revoked."},"request_id":"req_1"}',
      "OAuth access token has been revoked",
    ],
    [
      `Model provider gpt-6 failed: 400 {"error":{"message":"${"no ".repeat(90)}"}}`,
      /^(?:no ){40,}/u,
    ],
    [
      "Model provider gpt-6 failed: 503 Service Unavailable",
      "Model provider gpt-6 failed: 503 Service Unavailable",
    ],
    ['Model provider gpt-6 failed: 500 {"code":7}', 'Model provider gpt-6 failed: 500 {"code":7}'],
    ['The tool answered {"message":"Required"}', 'The tool answered {"message":"Required"}'],
  ])("says %j in the provider's words, and keeps the record for a script", (error, words) => {
    const history: Message[] = [
      { role: "user", content: "a" },
      failedTurnMessage({
        protocol: "omega-chat-failed-turn/v1",
        version: 1,
        partialText: "",
        error,
        toolCalls: [],
        toolResults: [],
        outputs: [],
      }),
    ];
    const count = countTranscriptTurns(history);
    const said = formatTranscriptTurnCount(count, "restored").split("the last turn failed: ")[1];
    expect(said).toEqual(typeof words === "string" ? words : expect.stringMatching(words));
    expect(failedTurnsFields(count)).toEqual({ failedTurns: 1, lastFailure: error.slice(0, 200) });
    const [, painted] = resumedTranscriptMessages(history);
    expect(painted?.text.startsWith(`Turn failed: ${said}`)).toBe(true);
    expect(history[1]?.content).toContain(error);
  });

  it.each([
    // OpenRouter speaks for the provider behind it; that one's own words are in `raw`.
    [
      '{"error":{"message":"Provider returned error","code":429,"metadata":{"raw":"some/model:free is temporarily rate-limited upstream. Please retry shortly.","provider_name":"X"}}}',
      ": some/model:free is temporarily rate-limited upstream. Please retry shortly",
    ],
    [
      '{"error":{"message":"Provider returned error","code":429,"metadata":{"raw":"{\\"error\\":{\\"message\\":\\"Too many tokens.\\"}}"}}}',
      ": Too many tokens",
    ],
    ['{"error":{"message":"Provider returned error","code":429}}', ""],
    ['{"error":{"message":"Provider returned error","metadata":{"raw":"<html>busy</html>"}}}', ""],
    ['{"error":{"message":"Rate limit reached for gpt-6."}}', ": Rate limit reached for gpt-6"],
  ])("calls a limit a limit, and says how long it still is: %s", async (body, words) => {
    const said = async (error: Error) => {
      const { error: text, retryAt } = await createFailedTurnRecord({ error });
      return providerFailureWords({ error: text, retryAt });
    };
    const refused = new Error(`Model provider some/model failed: 429 ${body}`);
    expect(await said(refused)).toBe(`the provider's limit was reached (429)${words}.`);
    const named = Object.assign(refused, { [Symbol.for("omega.model-error.named-wait")]: 90_000 });
    expect(await said(named)).toBe(
      `the provider's limit was reached (429)${words}. Try again in 2 minutes.`,
    );
    const record = await createFailedTurnRecord({ error: named });
    expect(providerFailureWords(record, Date.now() + 91_000)).not.toContain("Try again");
  });

  it.each([
    '{"error":{"message":"The engine is currently overloaded, please try again later","type":"engine_overloaded_error"}}',
    '{"error":{"code":"1113","message":"Insufficient balance or no resource package. Please recharge."}}',
    '{"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota"}}',
  ])("leaves a 429 that is no limit in the provider's words: %s", (body) => {
    const error = `Model provider some/model failed: 429 ${body}`;
    const words = `${JSON.parse(body).error.message.replace(/\.$/u, "")} (429).`;
    expect(providerFailureWords({ error })).toBe(words);
    const retryAt = new Date(60_000).toISOString();
    expect(providerFailureWords({ error, retryAt }, 0)).toBe(`${words} Try again in 1 minute.`);
  });

  it("takes the end of OpenRouter's own limit from its answer", () => {
    const now = Date.UTC(2026, 9, 8, 10), end = now + 7_200_000;
    const body = `{"error":{"message":"Rate limit exceeded: free-models-per-day","code":429,"metadata":{"headers":{"X-RateLimit-Reset":"${end}"}}}}`;
    const error = `Model provider some/model failed: 429 ${body}`;
    const words =
      "the provider's limit was reached (429): Rate limit exceeded: free-models-per-day.";
    expect(providerFailureWords({ error }, now)).toBe(`${words} Try again in 2 hours.`);
    expect(providerFailureWords({ error }, end + 1)).toBe(words);
  });

  it("counts the same in the full-screen chat, and a turn that failed and then answered is not failed", () => {
    const failure = failedTurnMessage({
      protocol: "omega-chat-failed-turn/v1",
      version: 1,
      partialText: "",
      error: "upstream unavailable\nmore",
      toolCalls: [],
      toolResults: [],
      outputs: [],
    });
    const user = (content: string): Message => ({ role: "user", content });
    const answer: Message = { role: "assistant", content: "an answer" };
    for (const [history, words] of [
      [
        [user("a"), answer, user("b"), failure],
        "1 turn restored, 1 failed; the last turn failed: upstream unavailable",
      ],
      [[user("a"), failure, user("b"), failure, answer], "1 turn restored, 1 failed"],
      [[user("a"), failure, answer], "1 turn restored"],
    ] as const) {
      expect(formatTranscriptTurnCount(countTranscriptTurns(history), "restored")).toBe(words);
      expect(
        formatTranscriptTurnCount(resumedTurnCount(resumedTranscriptMessages(history)), "restored"),
      ).toBe(words);
    }
  });
});
