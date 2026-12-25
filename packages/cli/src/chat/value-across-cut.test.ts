import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { recordChatRequests } from "./compaction-fork.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers, TuiMessage, TuiStatus } from "./tui/types.js";

/** Made up, of letters that no other text has in a row. */
const VALUE = ["zqxwlo", "Vkjhqw", "Xzpvkq", "Jwxyzq"].join("");
const BEFORE = "The value is ";
const AFTER = " and that is all of it.";

type End = "cut" | "stop" | "busy" | "drops";
type Reply = readonly [text: string, end: End];

const folders: string[] = [];
beforeEach(() => {
  vi.stubEnv("VAULT_API_KEY", VALUE);
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function folder(): string {
  const made = mkdtempSync(path.join(tmpdir(), "value-across-cut-"));
  folders.push(made);
  return made;
}

/** The longest part of the value that `text` shows, from 3 characters on. */
function partShown(text: string): string {
  for (let length = VALUE.length; length >= 3; length -= 1)
    for (let from = 0; from + length <= VALUE.length; from += 1)
      if (text.includes(VALUE.slice(from, from + length))) return VALUE.slice(from, from + length);
  return "";
}

/** A model that gives `replies` one after the other, in pieces of `size` characters. */
function player(replies: readonly Reply[], size = 4) {
  const asked: ModelRequest[] = [];
  const next = (request: ModelRequest): Reply => {
    asked.push(request);
    const reply = replies[asked.length - 1] ?? ["Unexpected.", "stop"];
    if (reply[1] === "busy") throw Object.assign(new Error("HTTP 503 busy"), { status: 503 });
    return reply;
  };
  const whole = ([content, end]: Reply) => ({
    content,
    raw: { finish_reason: end === "cut" ? "length" : "stop" },
  });
  const provider = {
    id: "fixture",
    supports: ["text"],
    generate: async (request: ModelRequest) => whole(next(request)),
    async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      const reply = next(request);
      const [text, end] = reply;
      yield { kind: "model.stream.started" };
      for (let at = 0; at < text.length; at += size)
        yield { kind: "model.stream.delta", content: text.slice(at, at + size) };
      if (end === "drops") throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      yield { kind: "model.stream.completed", response: whole(reply) };
    },
  } as unknown as ModelProvider;
  return { provider, asked };
}

const GO_ON = { runtimeContinuation: "output_truncation_recovery" };

/** Asks for `replies` as the runtime does, and gives the text of each as it streamed. */
async function replied(replies: readonly Reply[], how: number | "generate") {
  const { provider } = player(replies, how === "generate" ? 1 : how);
  const layer = recordChatRequests(provider);
  let messages: ModelRequest["messages"] = [{ role: "user", content: "write it" }];
  const texts: string[] = [];
  for (const [, end] of replies) {
    const request = { messages, tools: [{ name: "look" }] } as unknown as ModelRequest;
    let text = "";
    let content: unknown;
    try {
      if (how === "generate") text = (content = (await layer.generate(request)).content) as string;
      else
        for await (const event of layer.stream!(request)) {
          if (event.kind === "model.stream.delta") text += event.content as string;
          if (event.kind === "model.stream.completed") content = event.response?.content;
        }
      expect(content).toBe(text);
    } catch (error) {
      if (end !== "busy" && end !== "drops") throw error;
    }
    texts.push(text);
    if (end === "cut")
      messages = [
        ...messages,
        { role: "assistant", content: text },
        { role: "user", content: "Go on.", metadata: GO_ON },
      ];
  }
  return texts;
}

describe("a known value that the output limit divides between two replies", () => {
  const cutAt = (...places: number[]): Reply[] => {
    const text = `${BEFORE}${VALUE}${AFTER}`;
    const at = [0, ...places.map((place) => BEFORE.length + place), text.length];
    return at
      .slice(1)
      .map((end, index) => [text.slice(at[index], end), end === text.length ? "stop" : "cut"]);
  };

  it.each([1, 3, 7, 200, "generate"] as const)(
    "shows neither part, in pieces of %s",
    async (how) => {
      for (let place = 1; place < VALUE.length; place += 1) {
        const texts = await replied(cutAt(place), how);
        const start = place < 3 ? VALUE.slice(0, place) : "[redacted]";
        expect(texts, `${place}`).toEqual([`${BEFORE}${start}`, `[redacted]${AFTER}`]);
      }
    },
  );

  it("shows no part of one that is divided twice", async () => {
    for (let one = 1; one < VALUE.length - 1; one += 1)
      for (let two = one + 1; two < VALUE.length; two += 1)
        expect(partShown((await replied(cutAt(one, two), 4)).join("|")), `${one} ${two}`).toBe("");
  });

  it("hides the rest also after a request that was refused or broke off", async () => {
    const [first, second] = cutAt(2) as [Reply, Reply];
    for (const [text, end] of [
      ["", "busy"],
      [second[0].slice(0, 9), "drops"],
    ] as const) {
      const texts = await replied([first, [text, end], second], 4);
      expect(texts.at(-1), end).toBe(`[redacted]${AFTER}`);
      expect(partShown(texts.join("|")), end).toBe("");
    }
  });

  it("hides the start of one that is written again from its beginning", async () => {
    const texts = await replied(
      [
        [`${BEFORE}${VALUE.slice(0, 9)}`, "cut"],
        [`${VALUE}${AFTER}`, "stop"],
      ],
      4,
    );
    // The whole value is one that the outputs know and hide.
    expect(texts).toEqual([`${BEFORE}[redacted]`, `${VALUE}${AFTER}`]);
  });

  it("changes no other text", async () => {
    const same: Reply[][] = [
      [[`${BEFORE}${VALUE}${AFTER}`, "stop"]],
      [
        [`${BEFORE}${VALUE}`, "cut"],
        [AFTER, "stop"],
      ],
      [
        ["A river", "cut"],
        ["side town", "stop"],
      ],
      [
        ["A z", "cut"],
        ["ebra", "stop"],
      ],
      [
        ["A zq", "cut"],
        ["xylophone", "cut"],
        [" end", "stop"],
      ],
      [["The last word is zqxw", "stop"]],
      [
        ["", "cut"],
        ["", "stop"],
      ],
    ];
    for (const replies of same)
      for (const how of [1, 4, "generate"] as const)
        expect(await replied(replies, how)).toEqual(replies.map(([text]) => text));
  });
});

const MODES = {
  plain: [],
  "--json": ["--json"],
  "--json --events": ["--json", "--events"],
} as const;

describe.each(Object.keys(MODES) as (keyof typeof MODES)[])("omega chat, %s", (mode) => {
  it.each([1, 2, 3, 9, 20])("shows and saves neither part of a value cut after %i", async (cut) => {
    const { provider, asked } = player([
      [`${BEFORE}${VALUE.slice(0, cut)}`, "cut"],
      [`${VALUE.slice(cut)}${AFTER}`, "stop"],
    ]);
    const workspace = folder();
    let stdout = "";
    const code = await chatCommand(
      [
        ...["--model", "fixture", "--session", "cut", "--lean", "--no-learning"],
        ...[...MODES[mode], "-p", "write it"],
      ],
      {
        stdout: { isTTY: false, write: (text: string) => ((stdout += text), true) },
        isTty: false,
        provider,
        workspace,
        memory: new InMemoryMemoryStore(),
        env: { ...process.env, OMEGA_HOME: path.join(workspace, "home") },
      } as never,
    );
    expect({ code, asked: asked.length }).toEqual({ code: 0, asked: 2 });
    expect(stdout).toContain(`[redacted]${AFTER}`);
    const files = readdirSync(workspace, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(path.join(entry.parentPath, entry.name), "utf8"));
    const unnamed = (text: string): string => text.replaceAll(path.basename(workspace), "");
    expect(partShown(unnamed(stdout))).toBe("");
    expect(partShown(unnamed(files.join("\n")))).toBe("");
  });
});

describe("the full-screen chat", () => {
  it.each([1, 2, 3, 9, 20])(
    "shows and keeps neither part of a value cut after %i",
    async (cut) => {
      const workspace = folder();
      const env = { HOME: workspace, OMEGA_HOME: path.join(workspace, ".omega") };
      for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
      const { provider, asked } = player([
        [`${BEFORE}${VALUE.slice(0, cut)}`, "cut"],
        [`${VALUE.slice(cut)}${AFTER}`, "stop"],
        ["Second.", "stop"],
      ]);
      const messages: TuiMessage[] = [];
      const status: Partial<TuiStatus>[] = [];
      let live = "";
      const sessionStore = new InMemoryDurableRunStore();
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), sessionStore, workspace, env },
        args: [
          ...["--model", "fixture", "--session", "cut", "--lean"],
          ...["--no-society-auto", "--max-retries", "0"],
        ],
        workspaceRoot: workspace,
      });
      const nothing = (): void => undefined;
      const handlers: TuiEventHandlers = {
        onMessage: (message) => void messages.push(message),
        onStatus: (next) => void status.push(next),
        onStreamDelta: (text) => void (live += text),
        ...{ onStreamEnd: nothing, onTool: nothing, onThinking: nothing, onApproval: nothing },
        ...{ onModelOptions: nothing, onSocietyTree: nothing, onExit: nothing },
      };
      const settled = (text: string) =>
        vi.waitFor(
          () => {
            const answers = messages.filter((message) => message.role === "assistant");
            expect(answers.some((message) => message.text.includes(text))).toBe(true);
            expect(status.filter((next) => next.busy !== undefined).at(-1)?.busy).toBe(false);
          },
          { timeout: 20_000 },
        );
      try {
        await controller.start(handlers);
        controller.setWorkflowMode?.("direct");
        controller.submit("write it");
        await settled(AFTER);
        controller.submit("go on");
        await settled("Second.");
        expect(partShown(live)).toBe("");
        expect(partShown(JSON.stringify(messages))).toBe("");
        expect(partShown(JSON.stringify(await sessionStore.list()))).toBe("");
        expect(partShown(JSON.stringify(asked.at(-1)?.messages))).toBe("");
      } finally {
        await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
      }
    },
    60_000,
  );
});
