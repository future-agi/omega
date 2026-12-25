/**
 * After Ctrl-C the next message goes to the model with a frame: "The user interrupted your previous response …". When a
 * command took that turn out of the chat, the frame must not be there.
 */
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

let root = "";
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-taken-back-"));
  mkdirSync(path.join(root, "ws"));
  for (const name of ["HOME", "OMEGA_HOME"]) vi.stubEnv(name, path.join(root, name));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const text = ({ content }: Message): string =>
  typeof content === "string" ? content : JSON.stringify(content);

/** The last message of each request behind the stopped turn "send the parcels". `answer` is what it said before the stop. */
async function messagesAfterStop(answer: string, command: string): Promise<string[]> {
  const sent: string[] = [];
  let stop: () => void = () => {};
  let isStopped = false;
  const provider = {
    id: "fixture-taken-back",
    supports: ["text"],
    generate: async () => ({ content: "done" }),
    async *stream({ messages }: ModelRequest): AsyncIterable<ModelStreamEvent> {
      const last = text(messages.filter(({ role }) => role === "user").at(-1)!);
      if (isStopped) sent.push(last);
      if (!isStopped && last.includes("send the parcels")) {
        if (answer !== "") yield { kind: "model.stream.delta", content: answer };
        isStopped = true;
        stop();
        yield { kind: "model.stream.delta", content: "too late" };
        return;
      }
      yield { kind: "model.stream.completed", response: { content: "done" } };
    },
  } as unknown as ModelProvider;
  const sessionStore = new InMemoryDurableRunStore();
  const chat = (session: string, ...lines: string[]): Promise<number> =>
    chatCommand(["--no-tui", "--model", "fixture-taken-back", "--session", session], {
      stdout: { write: () => true },
      isTty: false,
      provider,
      workspace: path.join(root, "ws"),
      memory: new InMemoryMemoryStore(),
      sessionStore,
      onTurnStart: (_turn, abort) => {
        stop = abort;
      },
      stdin: (async function* () {
        yield* [...lines, "/exit"];
      })(),
    });
  await chat("other", "another talk");
  await chat("s1", "hello there", "send the parcels", command, "go on");
  return sent;
}

const FRAME = "[steering] The user interrupted you";

describe.each([
  ["with half an answer", "The north parcel"],
  ["before any answer", ""],
])("line mode: a turn stopped %s", (_, answer) => {
  it.each([
    "/rewind 1",
    "/clear",
    "/new",
    "/resume other",
    "/checkpoint-fresh",
    "/delete confirm",
    "/retry --replace",
  ])(
    "%s takes it away: no later message says that it was interrupted",
    async (command) => {
      const sent = await messagesAfterStop(answer, command);
      expect(sent.at(-1)).toContain("go on");
      expect(sent.filter((message) => message.includes(FRAME))).toEqual([]);
    },
    60_000,
  );

  it.each(["/context", "/resume s1", "/fork f1", "/retry"])(
    "%s leaves it in the chat: the next message says so, once",
    async (command) => {
      const sent = await messagesAfterStop(answer, command);
      expect(sent[0]).toContain(FRAME);
      expect(sent.filter((message) => message.includes(FRAME))).toHaveLength(1);
    },
    60_000,
  );
});

it("line mode: after /delegate the last answer is the delegate's, and the next message does not say that it was interrupted", async () => {
  const sent = await messagesAfterStop("The north parcel", "/delegate researcher look at it");
  expect(sent.at(-1)).toContain("go on");
  expect(sent.join("\n")).not.toContain(FRAME);
}, 60_000);
