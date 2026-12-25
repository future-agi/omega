import { describe, expect, it } from "vitest";
import {
  finishedCallsText,
  InMemoryDurableRunStore,
  type JsonObject,
  type Message,
} from "@omega/core";
import { compactionSummaryMetadata, opensTranscriptTurn } from "./transcript-turns.js";
import { checkpointFailedTurn, checkpointInterruptedTurn } from "./turn-checkpoint.js";
import { restoreTranscript } from "./session-controls.js";
import { resumedConversationMessages } from "./tui/resumed-transcript.js";
import { TURN_FAILED_CUT_OFF_MARKER } from "./tui/turn-failure-disposition.js";
import {
  isUnfinishedTurnNote,
  unfinishedTurnSteps,
  withNotesInPlace,
} from "./unfinished-turn-steps.js";

const call = (id: string, to: string) => ({
  id,
  name: "send_mail",
  argumentKeys: ["to"],
  arguments: { to },
});
const calls = [
  call("a", "ann@shop.test"),
  call("b", "bob@shop.test"),
  call("c", "eve@shop.test"),
  { id: "d", name: "read", argumentKeys: ["path"], arguments: { path: "list.md" } },
];
const results = [
  { id: "a", name: "send_mail", ok: true, content: "Email sent." },
  { id: "b", name: "send_mail", ok: false, content: "mailbox full" },
  { id: "d", name: "read", ok: true, content: "text" },
];

describe("the steps of a turn that did not finish", () => {
  it("names the finished steps, puts a call without a result apart, and leaves out failures and reads", () => {
    const [note] = unfinishedTurnSteps(calls, results);
    const [done, unknown] = String(note!.content).split("check first");
    expect(done).toContain("ann@shop.test");
    expect(unknown).toContain("eve@shop.test");
    expect(note!.content).not.toMatch(/bob@|list\.md/);
    expect(unfinishedTurnSteps([calls[3]!], results)).toEqual([]);
  });

  it("puts a call that ran out of time or was cut off apart, and says of a failed text what failed", () => {
    const late = (error: string, metadata?: JsonObject) =>
      String(
        unfinishedTurnSteps(
          [calls[0]!],
          [{ id: "a", ok: false, content: null, error, ...(metadata ? { metadata } : {}) }],
        )[0]?.content,
      );
    expect(late("MCP request timed out: tools/call")).toMatch(/check first[^]*ann@shop\.test/);
    expect(late("stopped", { timedOut: true })).toMatch(/check first[^]*ann@shop\.test/);
    expect(late("mailbox full")).toBe("undefined");
    const said = [{ id: "a", ok: true, content: "Error: mailbox busy, mail not sent." }];
    expect(unfinishedTurnSteps([calls[0]!], said)).toEqual([]);
  });

  it("is said by the assistant in a request, so that user and assistant take turns", () => {
    const [note] = unfinishedTurnSteps(calls, results);
    const user = (content: string): Message => ({ role: "user", content });
    const text = (message: Message | undefined): string => String(message?.content);
    const history = [user("send"), { role: "assistant" as const, content: "On it." }, note!];
    const rows = withNotesInPlace([...history, user("go on")]);
    expect(rows.map(({ role }) => role)).toEqual(["user", "assistant", "user"]);
    expect(text(rows[1])).toBe(`On it.\n\n${text(note)}`);
    const mark = { omegaUnfinishedTurnSteps: true };
    expect(withNotesInPlace([{ role: "assistant", content: "" }, note!])).toEqual([
      { role: "assistant", content: note!.content, metadata: mark },
    ]);
    // `/retry --replace` of the first turn leaves the note without its question.
    const first = withNotesInPlace([note!, user("send again")]);
    expect(first.map(({ role }) => role)).toEqual(["user", "assistant", "user"]);
    expect(text(first[1])).toBe(text(note));
    expect(opensTranscriptTurn(first[0]!)).toBe(false); // not a request of the user, so not the goal either
    // After a turn without an answer or a /compact it is the answer, and a second one joins it.
    const alone = withNotesInPlace([user("A summary."), note!, note!, user("go on")]);
    expect(alone.map(({ role }) => role)).toEqual(["user", "assistant", "user"]);
    expect(text(alone[0])).toBe("A summary.");
    const parts = withNotesInPlace([
      { role: "assistant", content: [{ type: "text", text: "x" }] },
      note!,
    ]);
    expect(parts[0]!.content).toEqual([
      { type: "text", text: "x" },
      { type: "text", text: note!.content },
    ]);
    expect(history[1]!.content).toBe("On it.");
  });

  it("is the only word on the stop: the row that says the answer was cut off is not sent beside it", () => {
    const [note] = unfinishedTurnSteps(calls, results);
    const cut: Message = { role: "system", content: TURN_FAILED_CUT_OFF_MARKER };
    const turn: Message[] = [
      { role: "user", content: "send" },
      { role: "assistant", content: "On it." },
      cut,
    ];
    const next: Message = { role: "user", content: "go on" };
    const rows = withNotesInPlace([...turn, note!, next]);
    expect(rows.map(({ role }) => role)).toEqual(["user", "assistant", "user"]);
    expect(rows[1]!.content).toBe(`On it.\n\n${String(note!.content)}`);
    expect(withNotesInPlace([...turn, next])).toEqual([...turn, next]); // no finished step, no note
  });

  it("has one list for two notes that stand together, which core goes on from when it folds the answer", () => {
    const sent = (to: string) =>
      unfinishedTurnSteps([call(to, `${to}@shop.test`)], [{ id: to, ok: true, content: "Sent." }]);
    const rows = withNotesInPlace([
      { role: "user", content: "A summary." },
      ...sent("ann"),
      ...sent("bob"),
    ]);
    expect(rows).toHaveLength(2);
    expect(String(rows[1]!.content).split("[STEPS ALREADY DONE]")).toHaveLength(2);
    for (const list of [String(rows[1]!.content), finishedCallsText(rows)])
      expect(list).toMatch(/ann@shop\.test[^]*bob@shop\.test/);
    expect(finishedCallsText([{ role: "assistant", content: rows[1]!.content }])).toBeUndefined();
  });

  it.each(["interrupted", "failed"] as const)(
    "is kept in the history and the saved session of a turn that %s, and is not a turn of the user",
    async (how) => {
      const store = new InMemoryDurableRunStore();
      const agent = { id: "chat", name: "chat", instructions: "", model: "stub", tools: [] };
      const record = await store.create({
        agent,
        input: { input: "", sessionId: "s" },
        metadata: { chatSessionId: "s" },
      });
      const history: Message[] = [];
      const turn = {
        history,
        sessionStore: store,
        sessionRecordId: record.id,
        userContent: "write to every customer",
        assistantContent: "On it.",
        toolCalls: calls,
        toolResults: results,
      };
      await (how === "failed"
        ? checkpointFailedTurn({ ...turn, error: new Error("connection lost") })
        : checkpointInterruptedTurn(turn));
      expect(isUnfinishedTurnNote(history.at(-1)!)).toBe(true);
      expect(history.filter(opensTranscriptTurn)).toHaveLength(1);
      const restored = restoreTranscript((await store.get(record.id))!);
      expect(restored.at(-1)!.content).toBe(history.at(-1)!.content);
      expect(
        resumedConversationMessages(restored).some((row) => row.text.includes("ann@shop.test")),
      ).toBe(false);
      expect(compactionSummaryMetadata(restored)).toEqual(
        compactionSummaryMetadata(restored.slice(0, 2)),
      );
    },
  );
});
