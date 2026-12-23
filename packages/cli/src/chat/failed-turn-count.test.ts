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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import {
  countTranscriptTurns,
  formatTranscriptTurnCount,
  resumedTranscriptMessages,
  resumedTurnCount,
} from "./transcript-turns.js";
import { failedTurnMessage } from "./turn-checkpoint.js";

/** What a provider can send: a status, its address, and text that may repeat a credential. */
const RAW_FAILURE =
  "503 Service Unavailable from https://gateway.internal.example/v1?key=private-value";
const REASON = "the AI provider is rate-limiting or overloaded right now";
/** Answers a prompt, and fails the ones that start with `fail`. */
class FlakyProvider implements ModelProvider {
  readonly id = "fixture-capture";
  readonly supports = ["text"] as const;
  async generate(request: ModelRequest): Promise<{ content: string }> {
    const last = request.messages.filter((message) => message.role === "user").at(-1)?.content;
    if (typeof last === "string" && last.includes("fail")) throw new Error(RAW_FAILURE);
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
  for (const name of ["HOME", "OMEGA_HOME"]) vi.stubEnv(name, path.join(workspace, "..", name));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(path.dirname(workspace), { recursive: true, force: true });
});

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
      if (lastFailed) expect(resumed.split(`the last turn failed: ${REASON}`)).toHaveLength(3); // at launch and by /resume
      expect(resumed).not.toMatch(/gateway\.internal|private-value/u);
      const record = (await chat(store, ["/exit"], "--json"))
        .split("\n")
        .filter((row) => row.startsWith('{"resume":true'))
        .map((row) => JSON.parse(row) as Record<string, unknown>)[0]!;
      const { restoredTurns, failedTurns, lastFailure } = record;
      expect({ restoredTurns, ...(failedTurns !== undefined ? { failedTurns } : {}) }).toEqual(
        fields,
      );
      expect(lastFailure).toEqual(lastFailed ? `${REASON}.` : undefined);
    },
    60_000,
  );

  it("counts the same in the full-screen chat, and a turn that failed and then answered is not failed", () => {
    const failedWith = (error: string): Message =>
      failedTurnMessage({
        protocol: "omega-chat-failed-turn/v1",
        version: 1,
        partialText: "",
        error,
        toolCalls: [],
        toolResults: [],
        outputs: [],
      });
    const failure = failedWith(`${RAW_FAILURE}\nmore`);
    const unknown = failedWith("something odd at https://gateway.internal.example");
    const user = (content: string): Message => ({ role: "user", content });
    const answer: Message = { role: "assistant", content: "an answer" };
    for (const [history, words] of [
      [
        [user("a"), answer, user("b"), failure],
        `1 turn restored, 1 failed; the last turn failed: ${REASON}`,
      ],
      [[user("a"), failure, user("b"), failure, answer], "1 turn restored, 1 failed"],
      [[user("a"), failure, answer], "1 turn restored"],
      [[user("a"), unknown], "0 turns restored, 1 failed; the last turn failed"],
      [[user("a"), answer, user("b")], "1 turn restored, 1 unanswered"],
      [[user("a")], "0 turns restored, 1 unanswered"],
      [[user("a"), user("b"), answer], "1 turn restored, 1 unanswered"],
      [[user("a"), failure, user("b")], "0 turns restored, 1 failed, 1 unanswered"],
    ] as const) {
      expect(formatTranscriptTurnCount(countTranscriptTurns(history), "restored")).toBe(words);
      expect(
        formatTranscriptTurnCount(resumedTurnCount(resumedTranscriptMessages(history)), "restored"),
      ).toBe(words);
    }
  });
});
