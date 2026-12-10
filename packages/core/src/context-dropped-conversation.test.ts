// The conversation part of the dropped-context digest (context-dropped-digest.ts, F-L03-02): when the view drops the
// user's messages, the request says how many messages it dropped and gives the first line of each of the user's.
import { describe, expect, it } from "vitest";
import { DROPPED_DIGEST_METADATA_KEY, droppedActionsDigest, droppedContextDigest } from "./context-dropped-digest.js";
import type { Message } from "./types.js";

const HEADER = "[EARLIER IN THIS TASK] The oldest part of this conversation was dropped from view to fit the context window.";
const ASK = "If you need something from that part that is not shown here, ask the user for it rather than guess.";

function chat(turns: number): Message[] {
  return Array.from({ length: turns }, (_, i): Message[] => [
    { role: "user", content: `Question ${i}\nwith a second line` },
    { role: "assistant", content: `Answer ${i}` }
  ]).flat();
}

const lines = (message: Message | undefined) => String(message?.content).split("\n");

describe("droppedContextDigest: the user's dropped messages", () => {
  it("counts the dropped messages and lists the first line of each of the user's, oldest first", () => {
    const digest = droppedContextDigest(chat(3))!;
    expect(digest.role).toBe("user");
    expect(digest.metadata?.[DROPPED_DIGEST_METADATA_KEY]).toBe(true);
    expect(lines(digest)).toEqual([
      `${HEADER} It held 6 messages, 3 of them from the user. The user's messages, by their first lines, oldest first:`,
      "- Question 0",
      "- Question 1",
      "- Question 2",
      ASK
    ]);
  });

  it("past 20 of the user's messages, lists the oldest 10 and the newest 10 and counts the rest", () => {
    const listed = lines(droppedContextDigest(chat(25))).filter((line) => line.startsWith("- "));
    expect(listed).toHaveLength(21);
    expect(listed[9]).toBe("- Question 9");
    expect(listed[10]).toBe("- (5 more, not listed)");
    expect(listed[11]).toBe("- Question 15");
    expect(listed[20]).toBe("- Question 24");
  });

  it("keeps the actions part as it was and adds the conversation part after it", () => {
    const dropped: Message[] = [
      { role: "user", content: "Write the memo." },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "write", arguments: { path: "memo.md", content: "x" } }] },
      { role: "tool", name: "write", toolCallId: "c1", content: JSON.stringify({ path: "memo.md", bytes: 1 }) }
    ];
    const actionsOnly = lines(droppedActionsDigest(dropped));
    expect(lines(droppedContextDigest(dropped))).toEqual([
      ...actionsOnly,
      "That part held 3 messages, 1 of them from the user. The user's message, by its first line:",
      "- Write the memo.",
      ASK
    ]);
  });

  it("does not count the runtime's own user messages, a continuation or a fresh start's brief, as the user's", () => {
    const dropped: Message[] = [
      { role: "user", content: "[ANCHOR:GOAL] Write the memo.\n\n[FRESH-START attempt 1, sandbox s1]" },
      { role: "assistant", content: "Done." },
      { role: "user", content: "[ADVERSARIAL-VERIFY] Do NOT finish yet.", metadata: { runtimeContinuation: "adversarial_verify" } }
    ];
    expect(droppedContextDigest(dropped)).toBeUndefined();
  });

  it("writes no marker for a cut that holds neither a tool call nor one of the user's messages", () => {
    // The contract the options page states (lead ruling 164 on LOW-3): a cut of assistant replies alone is unmarked.
    expect(droppedContextDigest([{ role: "assistant", content: "Hello! How can I help?" }])).toBeUndefined();
    expect(droppedContextDigest([{ role: "assistant", content: "Done." }, { role: "assistant", content: "Anything else?" }])).toBeUndefined();
  });

  it("gives a message's first line of text, and names the parts that are not text", () => {
    const dropped: Message[] = [
      { role: "user", content: "\n\n  Look at this chart:  \nsecond line" },
      { role: "user", content: [{ type: "image", data: "aGk=", mimeType: "image/png" }] }
    ];
    expect(lines(droppedContextDigest(dropped)).slice(1, 3)).toEqual(["- Look at this chart:", "- [image]"]);
    expect(lines(droppedContextDigest(dropped))[0]).toBe(`${HEADER} It held 2 messages, all from the user. The user's messages, by their first lines, oldest first:`);
  });
});
