import { InMemoryMemoryStore, type ModelRequest } from "@omega/core";
import { buildMemorySelectionPrompt } from "@omega/memory";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  conversationMemoryText,
  MAX_CONVERSATION_MEMORY_CHARS,
} from "./conversation-memory-bound.js";
import { withChatMemoryWritePolicy } from "./chat-memory-policy.js";
import {
  cleanSessionSaveFixtures,
  openWindow,
  runLineChat,
  ScriptedModel,
  sessionWorkspace,
} from "./session-save-fixture.test-helper.js";

afterEach(cleanSessionSaveFixtures);

const LOG = Array.from(
  { length: 1_200 },
  (_, line) => `line-${line} INFO checkout worker handled the request`,
).join("\n");
/** Requests hold a line from the middle of the log only where they carry the log itself. */
const copies = (request: ModelRequest): number =>
  JSON.stringify(request.messages).split("line-600 INFO").length - 1;
const size = (request: ModelRequest): number => JSON.stringify(request.messages).length;

describe("a long message on the list the selection model reads", () => {
  it("is shown as its matching sentences, as a whole long message is", () => {
    const answer = "The checkout worker listens on port 7411.";
    const text = `${"The build went well. ".repeat(10)}${answer} ${"Nothing else happened. ".repeat(200)}`;
    const shown = (content: string): string =>
      JSON.parse(
        buildMemorySelectionPrompt({
          query: "Which port does the checkout worker use?",
          limit: 8,
          queryCenteredWindow: true,
          candidates: [{ id: "m1", content }],
        })
          .split("\n")
          .find((line) => line.startsWith("{"))!,
      ).content;
    const sentences = (view: string): string => view.slice(view.indexOf("\n") + 1).trim();
    expect(shown(conversationMemoryText(text))).toContain(answer);
    expect(sentences(shown(conversationMemoryText(text)))).toBe(sentences(shown(text)));
    expect(shown(conversationMemoryText(text)).length).toBeLessThan(200);
  });
});

describe("a long paste as the first message", () => {
  it("is sent once per request, not again in the goal or in recalled memory", async () => {
    const model = new ScriptedModel(() => "read it");
    const window = await openWindow(sessionWorkspace(), model);
    await window.ask(LOG);
    await window.ask("what does the checkout worker log say?");
    expect(model.requests.map(copies)).toEqual([1, 1]);
    const [, second] = model.requests;
    expect(size(second!) - size(model.requests[0]!)).toBeLessThan(10_000);
    const goal = second!.messages
      .map((message) => String(message.content))
      .find((text) => text.startsWith("[ANCHOR:GOAL]"));
    expect(goal?.length ?? 0).toBeLessThan(2_000);
  });

  it("does not travel into the project's later sessions", async () => {
    const workspace = sessionWorkspace();
    const memory = new InMemoryMemoryStore();
    await runLineChat(
      workspace,
      new ScriptedModel(() => "read it"),
      [LOG.replaceAll("\n", " "), "/exit"],
      [],
      memory,
    );
    expect((await memory.list()).map((record) => record.content)).toContain(
      LOG.replaceAll("\n", " "),
    );
    const later = new ScriptedModel(() => "ok");
    await runLineChat(
      workspace,
      later,
      ["what did the checkout worker handle?", "/exit"],
      [],
      memory,
    );
    expect(copies(later.requests[0]!)).toBe(0);
    expect(JSON.stringify(later.requests[0]!.messages)).toContain("[long message, ");
  });

  it("is gone from the request, goal included, once /compact has folded it", async () => {
    const model = new ScriptedModel(() => "read it");
    const questions = ["second", "third", "fourth", "fifth"].map((word) => `${word} question`);
    await runLineChat(sessionWorkspace(), model, [
      LOG.replaceAll("\n", " "),
      ...questions,
      "/compact",
      "last question",
      "/exit",
    ]);
    const last = model.requests.at(-1)!;
    expect(JSON.stringify(last.messages)).toContain("last question");
    expect(copies(last)).toBe(0);
    expect(size(last)).toBeLessThan(size(model.requests[0]!) / 2);
  });

  it("is shortened on recall when an earlier version stored it whole", async () => {
    const inner = new InMemoryMemoryStore();
    const row = { scope: "workspace" as const, workspaceId: "p", agentId: "a", importance: 0.4 };
    await inner.put({ ...row, content: LOG, tags: ["conversation", "project"] });
    const store = withChatMemoryWritePolicy(inner);
    const [hit] = await store.search({
      text: "checkout worker",
      scopes: ["workspace"],
      workspaceId: "p",
      limit: 3,
    });
    expect(hit!.record.content.length).toBeLessThanOrEqual(MAX_CONVERSATION_MEMORY_CHARS);
    expect((await store.list())[0]!.content).toBe(LOG);
  });

  it("hands the store every search argument", async () => {
    const inner = new InMemoryMemoryStore();
    const search = vi.spyOn(inner, "search");
    const query = { text: "checkout", scopes: ["workspace" as const], workspaceId: "p", limit: 3 };
    const selector = { select: async () => ({ ids: [] }) };
    await (withChatMemoryWritePolicy(inner).search as (...args: unknown[]) => Promise<unknown>)(
      query,
      { selector },
    );
    expect(search.mock.calls[0]).toEqual([query, { selector }]);
  });

  it("a fact the user asked to keep stays whole", async () => {
    const store = withChatMemoryWritePolicy(new InMemoryMemoryStore());
    const saved = await store.put({
      scope: "workspace",
      workspaceId: "p",
      agentId: "a",
      content: LOG,
      tags: ["user-fact", "conversation"],
      importance: 0.9,
    });
    expect(saved.content).toBe(LOG);
  });
});

/** A paste of `length` lines with one fact, `at` a share of the way through it. */
const FACT = "The staging database moves to port 7411.";
const paste = (at: number, length = 400): string => {
  const lines = Array.from({ length }, (_, line) => `step ${line} finished without a remark.`);
  lines.splice(Math.round(at * length), 0, FACT);
  return lines.join("\n");
};

describe("a fact inside a long message", () => {
  it.each([0, 0.02, 0.5, 0.97, 1])(
    "is recalled in a later session, %s of the way through",
    async (at) => {
      const workspace = sessionWorkspace();
      const memory = new InMemoryMemoryStore();
      const text = paste(at).replaceAll("\n", " ");
      const answer = new ScriptedModel(() => "read it");
      await runLineChat(workspace, answer, [text, "/exit"], [], memory);
      const later = new ScriptedModel(() => "ok");
      const question = "Which port does the staging database use?";
      await runLineChat(workspace, later, [question, "/exit"], [], memory);
      const sent = JSON.stringify(later.requests[0]!.messages);
      expect(sent).toContain(FACT);
      expect(sent).not.toContain("step 100 finished");
    },
  );

  it("takes no more room than a note without a matching part", async () => {
    const query = "Which port does the staging database use?";
    for (const at of [0.03, 0.3, 0.5, 0.8, 0.95]) {
      const note = conversationMemoryText(paste(at, 4_000), query);
      expect(note).toContain(FACT);
      expect(note).toMatch(
        /^\[long message, [^\]]*the part that matches are kept here\]\nstep 0 /u,
      );
      expect(note.trimEnd().endsWith("step 3999 finished without a remark.")).toBe(true);
      expect(note.length).toBeLessThanOrEqual(1_700);
      expect(conversationMemoryText(note, query)).toBe(note);
    }
  });

  it("is found by its rarer words, not by those of every line", () => {
    const text = paste(0.5).replaceAll("finished without a remark", "of the log is what it was");
    expect(conversationMemoryText(text, "What is the port of the staging databases?")).toContain(
      FACT,
    );
  });

  it("is found when the question shares only the word that every line has", () => {
    const text = paste(0.5).replaceAll("step", "staging step");
    expect(conversationMemoryText(text, "Where do I reach the staging machines?")).toContain(FACT);
  });

  it("does not hide a second match when the first stands at the start", () => {
    const text = `The staging port changed.\n${paste(0.5)}`;
    expect(conversationMemoryText(text, "Which port does staging use?")).toContain(FACT);
  });

  it("is found in a script without spaces between words", () => {
    const filler = "今日は特に変わったことはありませんでした。".repeat(200);
    const text = `${filler}検証用データベースのポートは7411です。${filler}`;
    expect(conversationMemoryText(text, "データベースのポートは何番ですか")).toContain("7411");
  });

  it("shows no part of one long unbroken value", () => {
    const value = `port${"Zx9".repeat(400)}`;
    const text = `${"nothing here. ".repeat(100)}port ${value} port. ${"nothing here. ".repeat(100)}`;
    expect(conversationMemoryText(text, "which port?")).not.toContain("Zx9");
  });
});

describe("conversationMemoryText", () => {
  it("keeps a message of ordinary length as it is", () => {
    const text = "x".repeat(MAX_CONVERSATION_MEMORY_CHARS);
    expect(conversationMemoryText(text)).toBe(text);
  });

  it("cuts between words", () => {
    const note = conversationMemoryText("abcdefghi ".repeat(400));
    expect(new Set(note.split("\n").slice(1).join(" ").split(/\s+/u))).toEqual(
      new Set(["abcdefghi", "[...]", ""]),
    );
  });

  it("says how long the message was and keeps its start and end", () => {
    const note = conversationMemoryText(`Why does this fail?\n${LOG}\nlast line`);
    expect(note).toMatch(
      /^\[long message, \d+ characters, 1202 lines; only its start and end are kept here\]\nWhy does this fail\?/u,
    );
    expect(note.endsWith("last line")).toBe(true);
    expect(note.length).toBeLessThanOrEqual(MAX_CONVERSATION_MEMORY_CHARS);
  });
});
