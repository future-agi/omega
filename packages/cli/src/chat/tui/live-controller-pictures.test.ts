/** The full-screen chat shows the pictures it holds: what a tool returned, and what the person attached. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import { disableKeyboardEnhance, enableKeyboardEnhance } from "./terminal-input.js";
import { askForPictures, terminalNameReply } from "./terminal-pictures.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiTool } from "./types.js";

const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

/** Looks at `pixel.png` when it is asked to, and answers with a picture of its own in Markdown. */
class LookingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text", "image"] as const;
  readonly toolResultMedia = ["image"] as const;
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const asked = JSON.stringify(
      request.messages.filter((message) => message.role === "user"),
    ).includes("use the tool");
    return asked && !request.messages.some((message) => message.role === "tool")
      ? {
          content: "",
          toolCalls: [{ id: "look", name: "view_image", arguments: { path: "pixel.png" } }],
        }
      : { content: "Here it is: ![chart](pixel.png) END" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

const written: string[] = [];
const terminal = {
  isTTY: true,
  columns: 100,
  rows: 40,
  write: (text: string) => {
    written.push(text);
    return true;
  },
};
let running: { controller: ChatTuiController; root: string } | undefined;

afterEach(async () => {
  disableKeyboardEnhance(terminal);
  if (running !== undefined) {
    if (running.controller.shutdown !== undefined) await running.controller.shutdown();
    else running.controller.stop();
    await rm(running.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
  running = undefined;
  vi.unstubAllEnvs();
});

/** One turn in a terminal that answers `name`; returns what the screen was given. */
async function turn(
  name: string,
  line: string,
): Promise<{ messages: TuiMessage[]; tools: TuiTool[] }> {
  enableKeyboardEnhance(terminal);
  askForPictures(terminal, { TERM: "xterm-kitty" }, "linux");
  terminalNameReply.answered(name);
  written.length = 0;
  const root = await mkdtemp(path.join(tmpdir(), "omega-tui-pictures-"));
  vi.stubEnv("HOME", root);
  vi.stubEnv("OMEGA_HOME", path.join(root, ".omega"));
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(root, "brain"));
  execFileSync("git", ["-C", root, "init", "--quiet"], { stdio: "ignore" });
  await writeFile(path.join(root, "pixel.png"), PIXEL);
  const messages: TuiMessage[] = [];
  const tools: TuiTool[] = [];
  let answer = "";
  const handlers: TuiEventHandlers = {
    onMessage: (message) => messages.push(message),
    onTool: (tool) => tools.push(tool),
    onStreamDelta: (text) => {
      answer += text;
    },
    onStreamEnd: () => {},
    onStatus: () => {},
    onThinking: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
  };
  const controller = createLiveTuiController({
    io: { provider: new LookingProvider(), memory: new InMemoryMemoryStore(), workspace: root },
    args: ["--model", "fixture", "--no-society-auto"],
    workspaceRoot: root,
  });
  running = { controller, root };
  await controller.start(handlers);
  controller.submit(line.replace("@pixel.png", `@${path.join(root, "pixel.png")}`));
  await vi.waitFor(
    () => {
      expect(answer).toContain("END");
    },
    { timeout: 20_000 },
  );
  return { messages, tools };
}

describe("pictures in the full-screen chat", () => {
  it("shows the picture a tool returned in its card, sent once", async () => {
    const { tools } = await turn("kitty(0.43.1)", "use the tool");
    const settled = tools.filter((tool) => tool.state === "ok" && tool.name === "view_image");
    expect(settled.length).toBeGreaterThan(0);
    expect(settled.at(-1)!.picture).toMatchObject({ columns: 1, rows: 1 });
    expect(written.join("").match(/a=T/gu)).toHaveLength(1);
  }, 60_000);

  it("shows an attached picture below a line with its name", async () => {
    const { messages } = await turn("kitty(0.43.1)", "what is this @pixel.png");
    expect(messages.filter((message) => message.picture !== undefined)).toEqual([
      expect.objectContaining({
        role: "system",
        text: "[image: pixel.png]",
        picture: expect.objectContaining({ columns: 1, rows: 1 }),
      }),
    ]);
  }, 60_000);

  it("opens no file for a picture an answer names", async () => {
    const { messages, tools } = await turn("kitty(0.43.1)", "hello");
    expect(messages.some((message) => message.picture !== undefined)).toBe(false);
    expect(tools).toEqual([]);
    expect(written.join("")).toBe("");
  }, 60_000);

  it("gives a terminal without pictures the messages it always had", async () => {
    const { messages } = await turn("WezTerm 20240203", "what is this @pixel.png");
    expect(
      messages.some((message) => message.text.includes("[image:") || message.picture !== undefined),
    ).toBe(false);
    expect(written.join("")).toBe("");
  }, 60_000);
});
