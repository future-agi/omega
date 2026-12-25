/** A file that the model does not take: the question goes on with its name, one line says so, and the model reads that it has not seen it. */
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PDF = "%PDF-1.4 fixture";
const ADDRESS = "https://cdn.example.test/shot.png";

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
let controller: ChatTuiController | undefined;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-unseen-files-"));
  execFileSync("git", ["-C", root, "init", "--quiet"], { stdio: "ignore" });
  await writeFile(path.join(root, "logo.png"), Buffer.from(PIXEL, "base64"));
  for (const name of ["report.pdf", "film.mp4"]) await writeFile(path.join(root, name), PDF);
  await writeFile(path.join(root, "notes.md"), "the word is plum");
});
afterEach(async () => {
  if (controller?.shutdown !== undefined) await controller.shutdown();
  else controller?.stop();
  controller = undefined;
  await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

/** What the model reads and what the person reads when `question` is sent to a model that takes `supports`. */
async function ask(question: string, supports: ModelProvider["supports"]) {
  const provider = new RecordingProvider(supports);
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const nothing = () => {};
  const handlers: TuiEventHandlers = {
    onMessage: (message) => messages.push(message),
    onStatus: (next) => status.push(next),
    onStreamDelta: nothing,
    onStreamEnd: nothing,
    onTool: nothing,
    onThinking: nothing,
    onApproval: nothing,
    onModelOptions: nothing,
    onSocietyTree: nothing,
    onExit: nothing,
  };
  controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace: root },
    args: ["--model", "fixture", "--no-society-auto"],
    workspaceRoot: root,
  });
  await controller.start(handlers);
  controller.submit(question);
  await vi.waitFor(() => expect(status.some((s) => s.settledTurn === true)).toBe(true), {
    timeout: 15_000,
  });
  const asked = provider.requests[0]!.filter(({ role }) => role === "user").at(-1);
  const parts = [asked?.content ?? []].flat();
  const text = parts.map((part) =>
    typeof part === "string" ? part : part.type === "text" ? part.text : "",
  );
  const span = asked?.metadata?.omegaUserSpan as [number, number, number] | undefined;
  return {
    status,
    provider,
    ownWords: text.join("").slice(span?.[0], span?.[1]),
    text: text.join(""),
    files: parts.flatMap((part) =>
      typeof part === "string" || part.type === "text" ? [] : part.type,
    ),
    said: messages.filter(({ role }) => role === "system").map((message) => message.text),
  };
}

describe("a file in a message of the full screen", () => {
  it.each([
    ["rename", "logo.png", "to brand.png", "pictures", ""],
    [
      "summarize",
      "report.pdf",
      "in one line",
      "PDF files",
      " Omega can read the text of a PDF with its own tool.",
    ],
    ["how big is", "film.mp4", "on the disk", "film files", ""],
  ])(
    "that the model does not take: %s @%s %s",
    async (before, name, after, kind, instead) => {
      const file = path.join(root, name);
      const { text, files, said, ownWords } = await ask(`${before} @${file} ${after}`, ["text"]);
      expect(ownWords).toBe(`${before} @${file} ${after}`);
      expect(files).toEqual([]);
      expect(text).toContain(`${before} @${file} ${after}\n\nNot sent to you: ${file}. You know`);
      expect(text).not.toContain("Referenced files");
      expect(said.filter((line) => line.includes("cannot take"))).toEqual([
        `fixture cannot take ${kind}; it only sees the name ${file}.${instead} /model chooses another model.`,
      ]);
    },
    60_000,
  );

  it("goes along when the model takes it, and only the others are named", async () => {
    const [logo, report, notes] = ["logo.png", "report.pdf", "notes.md"].map((name) =>
      path.join(root, name),
    );
    const { text, files, said } = await ask(`put @${logo} on @${report} as @${notes} says`, [
      "text",
      "image",
    ]);
    expect(files).toEqual(["image"]);
    expect(text).toContain(`put on @${report} as @${notes} says\n\nReferenced files:\n<file path=`);
    expect(text.split("<file path=")).toHaveLength(2);
    expect(text).toContain("the word is plum");
    expect(text).toContain(`Not sent to you: ${report}. You know`);
    expect(said.filter((line) => line.includes("cannot take"))).toHaveLength(1);
  }, 60_000);

  it.each([
    ["with @", (name: string) => `@${name}`, 1],
    ["without @", (name: string) => name, 0],
  ])(
    "that is not there is ordinary text, %s",
    async (_how, named, lines) => {
      const [logo, out] = ["logo.png", "out.png"].map((name) => path.join(root, name));
      const question = (first: string) => `draw ${first} again and save it as ${named(out!)}`;
      const { text, files, said, status } = await ask(question(`@${logo}`), ["text", "image"]);
      expect(files).toEqual(["image"]);
      expect(text).toContain(`draw again and save it as ${named(out!)}`);
      expect(text).not.toContain("Not sent to you");
      expect(said.filter((line) => line.includes(`could not include ${out}: `))).toHaveLength(
        lines,
      );
      expect(said.join("\n")).not.toMatch(/not attached|was not sent/u);
      expect(status.map(({ statusLabel }) => statusLabel)).not.toContain("attachment failed");
    },
    60_000,
  );

  it("that is too large or no picture goes on by its name, beside one that is sent", async () => {
    const [logo, large, fake] = ["logo.png", "large.png", "fake.png"].map((name) =>
      path.join(root, name),
    );
    await writeFile(large!, Buffer.alloc(4_500_001, 32));
    await writeFile(fake!, "this is text");
    const { text, files, said } = await ask(`compare @${logo} with @${large} and ${fake}.`, [
      "text",
      "image",
    ]);
    expect(files).toEqual(["image"]);
    expect(text).toContain(
      `compare with @${large} and ${fake}.\n\nNot sent to you: ${large}, ${fake}. `,
    );
    expect(said.filter((line) => line.includes("was not sent"))).toEqual([
      `${large} was not sent: it is larger than 4.5 MB. fixture only sees its name.`,
      expect.stringMatching(
        /fake\.png was not sent: file bytes are not a supported .* fixture only sees its name\.$/u,
      ),
    ]);
  }, 60_000);

  it("goes along with a note of its name for this turn only", async () => {
    const [logo, report] = ["logo.png", "report.pdf"].map((name) => path.join(root, name));
    const { provider, text } = await ask(
      `rename @${logo} to brand.png, not @${report} or ${ADDRESS}`,
      ["text", "image"],
    );
    expect(text).toContain("rename to brand.png, not");
    const notes = () =>
      provider.requests.at(-1)!.filter(({ content }) => String(content).startsWith("Attached to"));
    expect(notes()).toEqual([
      expect.objectContaining({
        role: "developer",
        content: expect.stringContaining(`in the order in which it names them: "${logo}". You`),
      }),
    ]);
    const before = provider.requests.length;
    controller!.submit("and now?");
    await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThan(before), {
      timeout: 15_000,
    });
    expect(notes()).toEqual([]);
    expect(JSON.stringify(provider.requests.at(-1))).not.toContain("logo.png");
  }, 60_000);

  it("is counted in the history as sent or not sent, without its name", async () => {
    const [logo, report] = ["logo.png", "report.pdf"].map((name) => path.join(root, name));
    const { provider } = await ask(`put @${logo} beside @${report} here`, ["text", "image"]);
    const askAgain = async (question: string) => {
      const before = provider.requests.length;
      controller!.submit(question);
      await vi.waitFor(() => expect(provider.requests.length).toBeGreaterThan(before), {
        timeout: 15_000,
      });
      return JSON.stringify(provider.requests.at(before));
    };
    const saved =
      "put beside here\\n\\n[1 attachment supplied for this turn; attachment data and source references omitted from retained history]\\n\\n[1 attachment of this message was not sent to the model]";
    const later = await askAgain("and now shorter");
    expect(later.split(saved)).toHaveLength(2);
    const repeated = await askAgain(`put @${logo} beside @${report} here`);
    expect(repeated.split(saved)).toHaveLength(2);
  }, 60_000);

  it("stays in the text as an address when it is a picture on the web", async () => {
    const { text, files } = await ask(`what is on ${ADDRESS}`, ["text"]);
    expect(files).toEqual([]);
    expect(text).toContain(`what is on ${ADDRESS}\n\nNot sent to you: ${ADDRESS}. You know`);
  }, 60_000);
});
