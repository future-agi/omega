/**
 * A whole chat: what stands in it is in a request once, whichever memory has it too. After a `/compact` memory gives it back, and after
 * `/new` the turns of the chat before are no earlier turns of this one.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { CHAT_AGENT_ID } from "./agent-runtime.js";

const STONES = ["onyx", "opal", "topaz", "beryl"];
const asked = (stone: string): string =>
  `What should we do with the ${stone} shelf in the room beside the door?`;
const answer = (stone: string): string =>
  `Move the ${stone} boxes to the window, sweep the floor under the ${stone} shelf, and write down who has the key.`;

/** Answers each question about a stone, saves a fact for "Keep in mind", and records what the chat sends. */
class Shelves implements ModelProvider {
  readonly id = "shelves";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.agent.id === "chat-model-skeptic-verifier") return { content: "VERDICT: CORRECT" };
    return { content: "They talked about shelves." };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (request.agent.id === CHAT_AGENT_ID) this.requests.push(request);
    const response = this.answer(request);
    if (response.content !== "") yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }

  private answer({ messages }: ModelRequest): ModelResponse {
    const last = messages.at(-1);
    const words = textOf(messages.filter(({ role }) => role === "user").at(-1));
    if (words.includes("Keep in mind") && last?.role !== "tool") {
      const fact = { fact: "The key of the shelves is with Ada." };
      return { content: "", toolCalls: [{ id: "k1", name: "remember", arguments: fact }] };
    }
    const stone = STONES.find((one) => words.includes(asked(one)));
    return { content: stone === undefined ? "Noted." : answer(stone) };
  }
}

const textOf = (message: ModelRequest["messages"][number] | undefined): string => {
  const content = message?.content ?? "";
  return typeof content === "string" ? content : JSON.stringify(content);
};
const times = (request: ModelRequest | undefined, words: string): number =>
  (request?.messages ?? []).map(textOf).join("\n").split(words).length - 1;

describe("a chat sends what stands in it once", () => {
  let workspace: string;
  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), "omega-said-once-"));
  });
  afterEach(() => rmSync(workspace, { recursive: true, force: true }));

  async function chat(lines: readonly string[]): Promise<readonly ModelRequest[]> {
    const provider = new Shelves();
    async function* typed(): AsyncIterable<string> {
      yield* [...lines, "/exit"];
    }
    await chatCommand(["--no-tui", "--model", provider.id, "--dangerously-allow-all-tools"], {
      stdout: { write: () => true },
      provider,
      isTty: false,
      workspace,
      memory: new InMemoryMemoryStore({ embedder: null }),
      sessionStore: new InMemoryDurableRunStore(),
      env: { OMEGA_HOME: path.join(workspace, "home") },
      stdin: typed(),
    });
    return provider.requests;
  }

  it("with every message: questions and answers. A saved fact goes along, as it can say more", async () => {
    const keep = "Keep in mind that Ada has the key of the shelves.";
    const requests = await chat([keep, ...STONES.map(asked), "And who has the key?"]);
    const last = requests.at(-1);
    for (const stone of STONES) {
      expect(times(last, asked(stone))).toBe(1);
      expect(times(last, answer(stone))).toBe(1);
    }
    expect(times(last, keep)).toBe(1);
    expect(times(last, "The key of the shelves is with Ada.")).toBeGreaterThan(0);
    for (const request of requests) expect(times(request, "MEMORY CONTEXT")).toBe(0);
  });

  it("and has it back out of memory after a /compact, or in the next chat of the window", async () => {
    const keep = "Keep in mind that Ada has the key of the shelves.";
    const more = [1, 2, 3, 4, 5, 6].map((n) => `And what about box ${n} of the other room?`);
    const first = [keep, ...STONES.map(asked), ...more];
    const question = `${asked("onyx")} Say it again.`;
    const folded = (await chat([...first, "/compact", question])).at(-1);
    expect(folded?.messages.some((message) => textOf(message) === answer("onyx"))).toBe(false);
    expect(times(folded, answer("onyx"))).toBeGreaterThan(0);
    const next = (await chat([...first, "/new", "Who has the key of the shelves?"])).at(-1);
    expect(times(next, "The key of the shelves is with Ada.")).toBeGreaterThan(0);
    expect(times(next, "MEMORY CONTEXT")).toBe(0);
  });
});
