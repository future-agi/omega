import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { chatCommand } from "../chat-command.js";

const HEADER = "Older turns (reference material):";
const TURNS = ["cobalt one", "cobalt two", "cobalt three", "cobalt four"].map(
  (turn) => `${turn} ${"synthetic cobalt survey note ".repeat(12)}`,
);
const SUMMARY = "Synthetic summary of the cobalt turns.";
const FILE_BODY = "logbook body line kept out of memory";

const text = (message: Message): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");

class ScriptedProvider implements ModelProvider {
  readonly id = "fixture-compact-memory";
  readonly supports = ["text"] as const;
  readonly limits = { inputTokens: { value: 64_000, source: "catalog" as const } };
  readonly userTurns: string[] = [];
  private reply(request: ModelRequest): string {
    if (request.agent.id === "chat-model-skeptic-verifier") return "VERDICT: CORRECT";
    if (request.messages.some((m) => text(m).startsWith(HEADER))) return SUMMARY;
    if (request.agent.id.startsWith("chat-") || request.agent.id.startsWith("harness-"))
      return "ok";
    const last = request.messages.filter((m) => m.role === "user").at(-1);
    if (last !== undefined) this.userTurns.push(text(last));
    return "ok";
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return { content: this.reply(request), usage: { inputTokens: 16, outputTokens: 2 } };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const content = this.reply(request);
    yield { kind: "model.stream.delta", content };
    yield {
      kind: "model.stream.completed",
      response: { content, usage: { inputTokens: 16, outputTokens: 2 } },
    };
  }
}

async function* scripted(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

describe("chat memory keeps only conversation turns", () => {
  let parent: string;
  let workspace: string;
  beforeEach(() => {
    parent = mkdtempSync(path.join(tmpdir(), "omega-compact-memory-"));
    workspace = path.join(parent, "cobalt-ws");
    mkdirSync(workspace);
  });
  afterEach(() => {
    rmSync(parent, { recursive: true, force: true });
  });

  async function chat(lines: readonly string[]) {
    const provider = new ScriptedProvider();
    const memory = new InMemoryMemoryStore();
    const buffer: string[] = [];
    await chatCommand(
      ["--no-tui", "--no-auto-compact", "--model", provider.id, "--session", "cobalt-memory"],
      {
        stdout: {
          write(value: string) {
            buffer.push(value);
            return true;
          },
        },
        provider,
        isTty: false,
        workspace,
        memory,
        sessionStore: new InMemoryDurableRunStore(),
        env: { OMEGA_HOME: workspace },
        stdin: scripted([...lines, "/exit"]),
      },
    );
    const contents = (await memory.list(undefined, { allTenants: true })).map(
      (record) => record.content,
    );
    return { provider, contents, out: buffer.join("") };
  }

  it("/compact writes neither its summary prompt nor the summary to memory", async () => {
    const { contents, out } = await chat([...TURNS, "/compact --keep-recent 2"]);
    expect(
      contents.some((content) => content.startsWith("cobalt one")),
      out,
    ).toBe(true);
    expect(
      contents.filter(
        (content) =>
          content.includes("Summarize the conversation so far") || content.includes(SUMMARY),
      ),
    ).toEqual([]);
  }, 60_000);

  it("an @file turn stores the typed line, not the file body the model read", async () => {
    writeFileSync(path.join(workspace, "logbook.txt"), `${FILE_BODY}\n`);
    const { provider, contents, out } = await chat(["@logbook.txt Reply only: GOT IT"]);
    expect(
      provider.userTurns.some((turn) => turn.includes(FILE_BODY)),
      out,
    ).toBe(true);
    expect(contents).toContain("@logbook.txt Reply only: GOT IT");
    expect(contents.filter((content) => content.includes(FILE_BODY))).toEqual([]);
  }, 60_000);
});
