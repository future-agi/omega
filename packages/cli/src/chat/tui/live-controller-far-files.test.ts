/** The full screen asks before it looks at a file on another computer that a message names. Here a folder `on-server` stands for one. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLiveTuiController } from "./live-controller.js";
import type {
  ChatTuiController,
  TuiApprovalDecision,
  TuiApprovalRequest,
  TuiEventHandlers,
  TuiMessage,
  TuiStatus,
} from "./types.js";

vi.mock("../other-computer.js", async (original) => ({
  ...(await original<typeof import("../other-computer.js")>()),
  placeElsewhere: (target: string) => {
    const [, file] = /[\\/]on-server[\\/](.*)$/u.exec(target) ?? [];
    return file === undefined ? undefined : `\\\\server\\share\\${file}`;
  },
}));

const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

class RecordingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly requests: ModelRequest["messages"][] = [];
  constructor(readonly supports: ModelProvider["supports"]) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request.messages);
    return { content: "ack" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(request.messages);
    yield { kind: "model.stream.delta", content: "ack" };
    yield { kind: "model.stream.completed", response: { content: "ack" } };
  }
}

let root = "";
let shot = "";
let controller: ChatTuiController | undefined;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-far-message-"));
  execFileSync("git", ["-C", root, "init", "--quiet"], { stdio: "ignore" });
  mkdirSync(path.join(root, "on-server"));
  shot = path.join(root, "on-server", "shot.png");
});
afterEach(async () => {
  if (controller?.shutdown !== undefined) await controller.shutdown();
  else controller?.stop();
  controller = undefined;
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

/**
 * Sends `messages` one after another. The file is made only when the first card stands: had somebody looked before, the name
 * would be ordinary text and nobody would be asked.
 */
async function chat(
  messages: readonly string[],
  answer: TuiApprovalDecision,
  {
    supports = ["text", "image"],
    args = [],
    headless = false,
  }: {
    supports?: ModelProvider["supports"];
    args?: readonly string[];
    headless?: boolean;
  } = {},
) {
  const provider = new RecordingProvider(supports);
  const cards: TuiApprovalRequest[] = [];
  const said: TuiMessage[] = [];
  let settled = 0;
  const nothing = () => {};
  const handlers: TuiEventHandlers = {
    onMessage: (message) => said.push(message),
    onStatus: (next: Partial<TuiStatus>) => void (next.settledTurn === true && (settled += 1)),
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onApproval: (request) => {
      cards.push(request);
      writeFileSync(shot, PIXEL);
      void controller!.resolveApproval(request.id, answer);
    },
    onModelOptions: nothing,
    onSocietyTree: nothing,
    onExit: nothing,
  };
  controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace: root },
    args: ["--model", "fixture", "--no-society-auto", ...args],
    workspaceRoot: root,
    ...(headless ? { headless } : {}),
  });
  await controller.start(handlers);
  for (const [at, message] of messages.entries()) {
    controller.submit(message);
    await vi.waitFor(() => expect(settled).toBe(at + 1), { timeout: 15_000 });
  }
  const own = provider.requests.map((request) =>
    request.filter(({ role }) => role === "user").at(-1),
  );
  const parts = own.map((asked) => [asked?.content ?? []].flat());
  return {
    cards,
    pictures: parts.map(
      (some) => some.filter((part) => typeof part !== "string" && part.type === "image").length,
    ),
    text: parts.map((some) =>
      some
        .map((part) => (typeof part === "string" ? part : part.type === "text" ? part.text : ""))
        .join(""),
    ),
    said: said.filter(({ role }) => role === "system").map(({ text }) => text),
  };
}

describe("a file on another computer in a message of the full screen", () => {
  it("goes along after a yes, and nobody looks before it", async () => {
    const { cards, pictures } = await chat([`what is on @${shot}`], "once");
    expect(cards.map(({ command, standing }) => [command, standing])).toEqual([
      [`shot.png lies on the computer "server". Read it?`, ["\\\\server\\share\\shot.png"]],
    ]);
    expect(cards[0]!.allowedDecisions).toEqual(["deny", "once", "session"]);
    expect(pictures).toEqual([1]);
  }, 60_000);

  it("stays by its name after a no, and the message goes on", async () => {
    const { cards, pictures, text, said } = await chat([`what is on ${shot}?`], "deny");
    expect(cards).toHaveLength(1);
    expect(pictures).toEqual([0]);
    expect(text[0]).toContain(`what is on ${shot}?\n\nNot sent to you: ${shot}. You know`);
    expect(said).toContain(
      `${shot} was not sent: it lies on the computer "server", and Omega reads it there only after your yes. fixture only sees its name.`,
    );
  }, 60_000);

  it("needs one answer for the whole chat", async () => {
    const { cards, pictures } = await chat([`look at @${shot}`, `and again @${shot}`], "session");
    expect(cards).toHaveLength(1);
    expect(pictures).toEqual([1, 1]);
  }, 60_000);

  it("is not asked about when the model takes no such file", async () => {
    const { cards, text } = await chat([`rename @${shot}`], "once", { supports: ["text"] });
    expect(cards).toEqual([]);
    expect(text[0]).toContain("Not sent to you");
  }, 60_000);

  it("is read as before where nobody can answer, and with full access", async () => {
    writeFileSync(shot, PIXEL);
    const script = await chat([`look at @${shot}`], "deny", { headless: true });
    expect([script.cards.length, script.pictures]).toEqual([0, [1]]);
    await controller!.shutdown?.();
    const free = await chat([`look at @${shot}`], "deny", {
      args: ["--dangerously-allow-all-tools"],
    });
    expect([free.cards.length, free.pictures]).toEqual([0, [1]]);
  }, 60_000);
});
