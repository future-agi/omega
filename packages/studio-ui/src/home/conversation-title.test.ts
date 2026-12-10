// What a conversation is called (STUDIO-10X §6.2, calm rule 9): a name someone gave it, else its first input; a name
// made up by Studio ("Thread N") or by the server (its id), or a copy of either, is never shown, and no id ever is.
import { describe, expect, it } from "vitest";
import { conversationTitle, firstRunToRead, inputTitle, ownName, workspaceName, isMadeUpName } from "./conversation-title.js";
import { conversationName } from "./start-conversation.js";
import { THREAD_NAME_LIMIT, titleOf } from "./title-words.js";

const ID = "thread_303ec8b2-69ae-46ae-8ceb-989985d33f6f";
const ID_PATTERN = /\b(thread|workflow_run|run)_[0-9a-f-]{6,}/;

describe("a conversation's own name", () => {
  it("is the name someone gave it, copies included", () => {
    expect(ownName({ id: ID, name: "Refund for order A-1001" })).toEqual({ name: "Refund for order A-1001", copy: false });
    expect(ownName({ id: ID, name: "Refund for order A-1001 (copy)" })).toEqual({ name: "Refund for order A-1001 (copy)", copy: false });
    expect(ownName({ id: ID, name: "Thread safety question" }).name).toBe("Thread safety question");
    // A name of the person's own that only looks like code is theirs: only the server's id prefixes are ids.
    for (const name of ["Test_deadbeef", "Order_abc123", "notes_2026-10-17"]) expect(ownName({ id: ID, name }).name).toBe(name);
  });

  it("is none for a made-up name: Thread N, its own id, any id, and a copy of one", () => {
    expect(ownName({ id: ID, name: "Thread 3" })).toEqual({ name: undefined, copy: false });
    expect(ownName({ id: ID, name: "Conversation 3" })).toEqual({ name: undefined, copy: false });
    expect(ownName({ id: "thread_new", name: "Conversation 3 (copy)" })).toEqual({ name: undefined, copy: true });
    expect(isMadeUpName("Conversation 12")).toBe(true);
    expect(isMadeUpName("Conversation about refunds")).toBe(false);
    expect(ownName({ id: ID, name: ID })).toEqual({ name: undefined, copy: false });
    expect(ownName({ id: "thread_new", name: `${ID} (copy)` })).toEqual({ name: undefined, copy: true });
    expect(ownName({ id: "thread_new", name: "Thread 3 (copy) (copy)" })).toEqual({ name: undefined, copy: true });
    expect(ownName({ id: ID, name: "workflow_run_1a2b3c4d" }).name).toBeUndefined();
    expect(ownName({ id: ID, name: "   " }).name).toBeUndefined();
  });
});

describe("the words of a first input", () => {
  it("are the text asked: a plain string, or the last user message", () => {
    expect(inputTitle("  Where is my order A-1001?  ")).toBe("Where is my order A-1001?");
    expect(inputTitle({ messages: [{ role: "user", content: "Hi" }, { role: "assistant", content: "Hello" }, { role: "user", content: "Refund it" }] }))
      .toBe("Refund it");
    expect(inputTitle({ question: "Where is my order?" })).toBe("Where is my order?");
  });

  it("are a form's words and numbers in order, joined, with nested values left out", () => {
    expect(inputTitle({ order_id: "A-2210", amount: 129, country: "DE", lines: [{ sku: "x" }] })).toBe("A-2210 · 129 · DE");
    expect(inputTitle({ note: "Refund for order A-1001", urgent: true })).toBe("Refund for order A-1001 · true");
  });

  it("are none when nothing in it reads as words", () => {
    for (const input of [undefined, null, "", "  ", {}, { lines: [{ sku: "x" }] }, [1, 2], { blank: " " }]) expect(inputTitle(input)).toBeUndefined();
  });
});

describe("a conversation's title", () => {
  it("is its own name, else its first input's words whole on one line, and says a copy is one; never an id", () => {
    expect(conversationTitle({ id: ID, name: "Refund for order A-1001" }, "ignored")).toBe("Refund for order A-1001");
    expect(conversationTitle({ id: ID, name: ID }, "Refund for order A-1001")).toBe("Refund for order A-1001");
    expect(conversationTitle({ id: "thread_new", name: `${ID} (copy)` }, "Refund for order A-1001")).toBe("Refund for order A-1001 (copy)");
    // Whole, so a view that cuts it on screen keeps every word one hover away (calm rule 15).
    const long = "My order A-1001 never arrived and the tracking page says it was delivered to someone else entirely";
    expect(conversationTitle({ id: ID, name: "Thread 2" }, long)).toBe(long);
    expect(conversationTitle({ id: ID, name: ID }, "  two\n  lines ")).toBe("two lines");
    expect(conversationTitle({ id: "thread_new", name: `${ID} (copy)` }, long)).toBe(`${long} (copy)`);
    // Only past a thread name's limit (200) is it cut, and a copy still says so.
    const huge = "word ".repeat(80);
    expect(conversationTitle({ id: ID, name: ID }, huge)!.length).toBeLessThanOrEqual(THREAD_NAME_LIMIT);
    expect(conversationTitle({ id: "thread_new", name: `${ID} (copy)` }, huge)).toMatch(/… \(copy\)$/);
    expect(conversationTitle({ id: ID, name: ID }, undefined)).toBeUndefined();
    expect(conversationTitle({ id: ID, name: ID }, "  ")).toBeUndefined();
    for (const name of [ID, "Thread 4", `${ID} (copy)`]) expect(conversationTitle({ id: ID, name }, "Hello") ?? "").not.toMatch(ID_PATTERN);
  });

  it("is cut only on screen: 60 characters at a word, a copy's (copy) kept at the end", () => {
    const long = "My order A-1001 never arrived and the tracking page says it was delivered to someone else entirely";
    const shown = titleOf(long);
    expect(shown.length).toBeLessThanOrEqual(60);
    expect(shown).toMatch(/^My order A-1001 never arrived .*…$/);
    const copy = titleOf(`${long} (copy)`);
    expect(copy.length).toBeLessThanOrEqual(60);
    expect(copy).toMatch(/^My order A-1001 .*… \(copy\)$/);
    expect(titleOf("Where is parcel B-77? (copy)")).toBe("Where is parcel B-77? (copy)");
  });

  it("reads the first run only when it has no name of its own", () => {
    const runs = [{ id: "workflow_run_first" }, { id: "workflow_run_second" }] as never;
    expect(firstRunToRead({ id: ID, name: ID, runs })).toBe("workflow_run_first");
    expect(firstRunToRead({ id: ID, name: "Refund", runs })).toBeUndefined();
    expect(firstRunToRead({ id: ID, name: ID, runs: [] })).toBeUndefined();
  });
});

describe("a conversation's name in a workspace (the header beside its thread list)", () => {
  it("is its own name, or Thread N as the thread list says it, with nothing to read", () => {
    expect(workspaceName({ id: ID, name: "Refund for order A-1001" })).toBe("Refund for order A-1001");
    expect(workspaceName({ id: ID, name: "Thread 2" })).toBe("Thread 2");
    expect(workspaceName({ id: "thread_new", name: "Thread 2 (copy)" })).toBe("Thread 2 (copy)");
  });

  it("is to be read from the first input when the name is an id (its own, a copy's, any) or nothing", () => {
    for (const name of [ID, `${ID} (copy)`, "workflow_run_1a2b3c4d", "  "]) expect(workspaceName({ id: ID, name })).toBeUndefined();
  });
});

describe("the name of a conversation started from Home", () => {
  it("is what was asked, whole on one line, so its full text is one hover away wherever it is cut", () => {
    const asked = "My mugs from order A-1002 arrived broken. Can I get my money back, or a new set sent this week?";
    expect(conversationName(asked)).toBe(asked);
    expect(conversationName("  Where is\n my order?  ")).toBe("Where is my order?");
    const huge = "word ".repeat(80);
    expect(conversationName(huge).length).toBeLessThanOrEqual(THREAD_NAME_LIMIT);
    expect(conversationName(huge)).toMatch(/…$/);
  });
});
