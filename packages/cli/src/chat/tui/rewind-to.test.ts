// `/rewind` in the full screen, with the real controller, store and files: one goes back to a message of one's own, the longer
// chat stays among the saved ones, and a file that the person changed since is left alone.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { currentLiveChatSessionRef } from "../session-switch.js";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiApprovalRequest, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

/** What the model does for a message that names no file, once. */
const model: { next?: string | undefined } = {};

/** Writes the file that the message names: "write a.js: text". */
class Model implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private respond(request: ModelRequest): ModelResponse {
    const asked = request.messages.map(({ role }) => role).lastIndexOf("user");
    const said = String(request.messages[asked]?.content);
    const isWritten = request.messages.slice(asked + 1).some(({ role }) => role === "tool");
    const order = /write (\S+): (\w+)/u.exec(/^go on/u.test(said) ? (model.next ?? "") : said);
    if (order !== null && !isWritten)
      return {
        content: "",
        toolCalls: [
          {
            id: `w-${order[2]}`,
            name: "file_write",
            arguments: { path: order[1]!, content: `${order[2]}\n` },
          },
        ],
      };
    return { content: request.agent.id.includes("skeptic") ? "VERDICT: CORRECT" : "an answer" };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    yield { kind: "model.stream.delta", content: response.content };
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    yield { kind: "model.stream.completed", response };
  }
}

let parent: string;
let workspace: string;
beforeEach(() => {
  parent = mkdtempSync(path.join(tmpdir(), "rewind-to-"));
  workspace = path.join(parent, "ws");
  mkdirSync(workspace);
  vi.stubEnv("HOME", parent);
  vi.stubEnv("OMEGA_HOME", parent);
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(parent, "brain"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(parent, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

const file = (name: string): string | undefined =>
  existsSync(path.join(workspace, name))
    ? readFileSync(path.join(workspace, name), "utf8")
    : undefined;

async function open() {
  const live = createLiveTuiController({
    io: { provider: new Model(), memory: new InMemoryMemoryStore(), workspace },
    args: ["--model", "fixture", "--no-society-auto", "--no-learning", "--max-retries", "0"],
    workspaceRoot: workspace,
  });
  let settled = 0;
  let screen: TuiMessage[] = [];
  await live.start({
    onMessage: (message: TuiMessage) => screen.push(message),
    onTranscriptLoad: (messages: readonly TuiMessage[]) => {
      screen = [...messages];
    },
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (next: Partial<TuiStatus>) => {
      if (next.busy === false && next.settledTurn === true) settled += 1;
    },
    onApproval: (request: TuiApprovalRequest) => live.resolveApproval(request.id, "once"),
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  } as unknown as TuiEventHandlers);
  live.setWorkflowMode?.("direct");
  const send = async (text: string) => {
    const before = settled;
    live.submit(text);
    await vi.waitFor(() => expect(settled).toBeGreaterThan(before), { timeout: 20_000 });
  };
  const saved = async (sessionId: string) =>
    (await live.loadSessionTranscript!(sessionId))
      ?.filter(({ role }) => role === "user")
      .map(({ text }) => text);
  const command = async (line: string) => {
    await live.dispatchSlash!(line);
  };
  return {
    live,
    send,
    command,
    saved,
    screen: () => screen,
    sessionId: () => currentLiveChatSessionRef()!.sessionId,
  };
}

it("goes back to a message with the files, and leaves the longer chat among the saved ones", async () => {
  writeFileSync(path.join(workspace, "a.js"), "zero\n");
  const chat = await open();
  try {
    expect(chat.live.rewindPoints!()).toEqual([]);
    await chat.send("write a.js: one");
    await chat.send("write a.js: two");
    await chat.send("write new.js: three");
    const longer = chat.sessionId();
    const points = chat.live.rewindPoints!()!;
    expect(points).toEqual([
      { turn: 1, text: "write a.js: one", files: ["a.js"] },
      { turn: 2, text: "write a.js: two", files: ["a.js"] },
      { turn: 3, text: "write new.js: three", files: ["new.js"] },
    ]);
    const files = chat.live.rewindFiles!(points[1]!);
    expect(files).toEqual({ back: ["a.js"], gone: ["new.js"], stays: [] });
    expect([file("a.js"), file("new.js")]).toEqual(["two\n", "three\n"]);

    const done = await chat.live.rewindTo!(points[1]!, files);
    expect(done).toMatchObject({ ok: true, text: "write a.js: two" });
    expect(done.note).toContain("a.js as it was, new.js goes away.");
    expect([file("a.js"), file("new.js")]).toEqual(["one\n", undefined]);
    expect(
      chat
        .screen()
        .filter(({ role }) => role === "user")
        .map(({ text }) => text),
    ).toEqual(["write a.js: one"]);
    expect(chat.sessionId()).not.toBe(longer);
    expect(await chat.saved(chat.sessionId())).toEqual(["write a.js: one"]);
    expect(await chat.saved(longer)).toEqual([
      "write a.js: one",
      "write a.js: two",
      "write new.js: three",
    ]);

    // The chat goes on from there, and the first message can still be taken back.
    await chat.send("write a.js: four");
    expect(chat.live.rewindPoints!()!.map(({ text }) => text)).toEqual([
      "write a.js: one",
      "write a.js: four",
    ]);
    const first = chat.live.rewindPoints!()![0]!;
    expect((await chat.live.rewindTo!(first, chat.live.rewindFiles!(first))).ok).toBe(true);
    expect(file("a.js")).toBe("zero\n");
    expect(chat.live.rewindPoints!()).toEqual([]);
  } finally {
    await chat.live.stop();
  }
}, 90_000);

it("takes only the chat back, keeps what the person changed, and does nothing when a file changed under the question", async () => {
  const chat = await open();
  try {
    await chat.send("write a.js: one");
    await chat.send("write b.js: two");
    const [first, second] = chat.live.rewindPoints!()!;
    const shown = chat.live.rewindFiles!(first!);
    expect(shown.gone).toEqual(["a.js", "b.js"]);
    writeFileSync(path.join(workspace, "a.js"), "mine\n");
    const late = await chat.live.rewindTo!(first!, shown);
    expect(late.ok).toBe(false);
    expect(late.reason).toContain("changed while the question was open");
    expect([file("a.js"), file("b.js")]).toEqual(["mine\n", "two\n"]);
    expect(chat.live.rewindPoints!()).toHaveLength(2);

    expect(await chat.live.rewindTo!(second!)).toMatchObject({ ok: true, text: "write b.js: two" });
    expect(file("b.js")).toBe("two\n");

    const again = chat.live.rewindFiles!(first!);
    expect(again).toEqual({
      back: [],
      gone: ["b.js"],
      stays: ["a.js stays as it is: you or a command changed it since."],
    });
    const done = await chat.live.rewindTo!(first!, again);
    expect(done.note).toContain("a.js stays as it is: you or a command changed it since.");
    expect([file("a.js"), file("b.js")]).toEqual(["mine\n", undefined]);
  } finally {
    await chat.live.stop();
  }
}, 90_000);

it("never touches what was made in another chat, also when that chat is opened again", async () => {
  const chat = await open();
  try {
    await chat.send("write a.js: one");
    const first = chat.sessionId();
    await chat.command("/new");
    await vi.waitFor(() => expect(chat.sessionId()).not.toBe(first), { timeout: 20_000 });
    await chat.send("write b.js: two");
    await chat.command(`/resume ${first}`);
    await vi.waitFor(() => expect(chat.sessionId()).toBe(first), { timeout: 20_000 });
    const [only] = chat.live.rewindPoints!()!;
    expect(only).toEqual({ turn: 1, text: "write a.js: one", files: [] });
    expect(chat.live.rewindFiles!(only!)).toEqual({
      back: [],
      gone: [],
      stays: ["What Omega changed earlier in this chat stays."],
    });
    expect((await chat.live.rewindTo!(only!, chat.live.rewindFiles!(only!))).ok).toBe(true);
    expect([file("a.js"), file("b.js")]).toEqual(["one\n", "two\n"]);
  } finally {
    await chat.live.stop();
  }
}, 90_000);

it("tells two messages with the same words apart, also after one was taken out of the chat", async () => {
  const chat = await open();
  try {
    await chat.send("write a.js: one");
    model.next = "write n2.js: two";
    await chat.send("go on");
    model.next = "write n3.js: three";
    await chat.send("go on");
    expect(chat.live.rewindPoints!()!.map(({ files }) => files)).toEqual([
      ["a.js"],
      ["n2.js"],
      ["n3.js"],
    ]);
    expect((await chat.live.rewindTo!(chat.live.rewindPoints!()![2]!)).ok).toBe(true);
    expect(file("n3.js")).toBe("three\n");
    const second = chat.live.rewindPoints!()![1]!;
    expect(second).toEqual({ turn: 2, text: "go on", files: ["n2.js"] });
    // What came after it goes too, also what a message made that is no longer in the chat.
    const files = chat.live.rewindFiles!(second);
    expect(files).toEqual({ back: [], gone: ["n2.js", "n3.js"], stays: [] });
    expect((await chat.live.rewindTo!(second, files)).ok).toBe(true);
    expect([file("a.js"), file("n2.js"), file("n3.js")]).toEqual(["one\n", undefined, undefined]);
  } finally {
    await chat.live.stop();
  }
}, 90_000);

it("touches no file when the chat cannot be saved, and says so", async () => {
  const chat = await open();
  try {
    await chat.send("write a.js: one");
    const [only] = chat.live.rewindPoints!()!;
    const files = chat.live.rewindFiles!(only!);
    chat.live.editTranscriptTurn = async () => {
      throw new Error("EACCES: permission denied, mkdir");
    };
    expect(await chat.live.rewindTo!(only!, files)).toEqual({
      ok: false,
      reason: "The chat could not be saved, so nothing was taken back.",
    });
    expect(file("a.js")).toBe("one\n");
    expect(chat.live.rewindFiles!(only!)).toEqual(files);
  } finally {
    await chat.live.stop();
  }
}, 90_000);

it("still takes the typed options", async () => {
  const chat = await open();
  try {
    await chat.send("write a.js: one");
    await chat.send("write a.js: two");
    await chat.live.dispatchSlash!("/rewind 1");
    await vi.waitFor(
      () => expect(chat.screen().some(({ text }) => text.includes("Rewound 1 turn(s)"))).toBe(true),
      { timeout: 20_000 },
    );
    expect(chat.live.rewindPoints!()!.map(({ text }) => text)).toEqual(["write a.js: one"]);
    expect(file("a.js")).toBe("two\n");
  } finally {
    await chat.live.stop();
  }
}, 90_000);
