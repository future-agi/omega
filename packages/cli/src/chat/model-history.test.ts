import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  isPinnedSummaryMessage,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
} from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { CHAT_AGENT_ID } from "./agent-runtime.js";
import { COMPACT_SUMMARY_HEADER } from "./auto-compaction.js";
import { modelHistory } from "./model-history.js";
import { liveHistoryContext } from "./tui/history-window.js";

const SUMMARY_TEXT = "Synthetic summary of the first notes.";
const TRANSCRIPT_HEADER = "Older turns (reference material):";
const note = (index: number): string =>
  `note-${index}. ${"synthetic harbour survey line ".repeat(1_000)}end`;
const notes = (from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, at) => note(from + at));

const textOf = (message: Message): string =>
  typeof message.content === "string"
    ? message.content
    : message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
const summary = (text: string): Message => ({
  role: "user",
  content: `${COMPACT_SUMMARY_HEADER}\n${text}`,
  metadata: { omegaCompactedTurns: 2 },
});

class NotesProvider implements ModelProvider {
  readonly id = "fixture-notes";
  readonly supports = ["text"] as const;
  readonly limits = { inputTokens: { value: 200_000, source: "catalog" as const } };
  readonly turns: ModelRequest[] = [];

  private reply(request: ModelRequest): string {
    if (request.messages.some((message) => textOf(message).startsWith(TRANSCRIPT_HEADER)))
      return SUMMARY_TEXT;
    if (request.agent.id === CHAT_AGENT_ID) this.turns.push(request);
    return "noted";
  }
  async generate(request: ModelRequest) {
    return { content: this.reply(request) };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.completed", response: { content: this.reply(request) } };
  }
}

async function* scripted(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

describe("the compaction summary in a chat's requests", () => {
  let root: string;
  let workspace: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-model-history-"));
    workspace = path.join(root, "ws");
    mkdirSync(workspace);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("stays when a long chat leaves out its oldest messages, also after the chat is reopened", async () => {
    const provider = new NotesProvider();
    const sessionStore = new InMemoryDurableRunStore();
    const open = async (lines: readonly string[]): Promise<ModelRequest[]> => {
      const before = provider.turns.length;
      await chatCommand(
        ["--no-tui", "--no-auto-compact", "--model", provider.id, "--session", "s"],
        {
          stdout: { write: () => true },
          provider,
          isTty: false,
          workspace,
          memory: new InMemoryMemoryStore(),
          sessionStore,
          env: { HOME: root, OMEGA_HOME: path.join(root, "home") },
          stdin: scripted([...lines, "/exit"]),
        },
      );
      return provider.turns.slice(before);
    };
    const summaryRows = (request: ModelRequest): Message[] =>
      request.messages.filter((message) => textOf(message).startsWith(COMPACT_SUMMARY_HEADER));
    const holds = (request: ModelRequest, index: number): boolean =>
      request.messages.some((message) => textOf(message).startsWith(note(index)));

    await open([...notes(1, 4), "/compact --keep-recent 2"]);
    const later = await open(notes(5, 24));
    // The chat has outgrown its budget: a note from after the summary is left out of the last request.
    expect(holds(later.at(-1)!, 24)).toBe(true);
    expect(holds(later.at(-1)!, 5)).toBe(false);
    expect(later.map((request) => summaryRows(request).length)).toEqual(later.map(() => 1));
    expect(textOf(summaryRows(later.at(-1)!)[0]!)).toContain(SUMMARY_TEXT);

    const reopened = await open([note(25)]);
    expect(reopened.map((request) => summaryRows(request).length)).toEqual(reopened.map(() => 1));
  }, 90_000);

  it("pins the newest summary only, in both chats, and leaves the kept transcript as it is", () => {
    const history: Message[] = [
      summary("older"),
      { role: "user", content: "question" },
      summary("newer"),
      { role: "user", content: "question 2" },
      { role: "assistant", content: "answer 2" },
    ];
    const kept = structuredClone(history);
    for (const sent of [modelHistory(history), liveHistoryContext(history)]) {
      expect(sent.filter(isPinnedSummaryMessage).map(textOf)).toEqual([textOf(history[2]!)]);
      expect(sent[2]!.metadata).toMatchObject({
        omegaCompactedTurns: 2,
        omegaSyntheticTurn: "compact-summary",
      });
    }
    expect(history).toEqual(kept);
    // Outside the full screen's window of recent messages, too.
    expect(liveHistoryContext(history, 2).filter(isPinnedSummaryMessage)).toHaveLength(1);
    expect(modelHistory(history.slice(3))).toEqual(history.slice(3));
  });
});
