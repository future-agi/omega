// What the composer asks for (STUDIO-10X §6.4): one required text is a message box with its examples; any other schema
// is its form; none is JSON. A turn's input reads as the text, or `key value · key value`.
import { describe, expect, it } from "vitest";
import { composerShape, conversationName, foldedSummary, inputSummary, jsonRows, messageInput, messageOf, nameWords } from "./composer-shape.js";

const support = { type: "object", properties: { message: { type: "string", title: "Message", examples: ["My order A-1001 never arrived", "", 3] } }, required: ["message"] };

const chatting = {
  type: "object", required: ["message"],
  properties: {
    message: { type: "string", title: "Message", examples: ["My order A-1001 never arrived"] },
    messages: { type: "array", items: { type: "object", properties: { role: { type: "string" }, content: { type: "string" } } } }
  }
};

describe("a message box that chats (an optional messages history beside the message)", () => {
  it("stays a message box and names the history field; a required or misshapen messages is not a history", () => {
    expect(composerShape(chatting)).toEqual({ kind: "message", key: "message", title: "Message", examples: ["My order A-1001 never arrived"], history: "messages" });
    expect(composerShape({ ...chatting, required: ["message", "messages"] }).kind).toBe("form");
    const notChat = { ...chatting, properties: { ...chatting.properties, messages: { type: "array", items: { type: "string" } } } };
    expect(composerShape(notChat).kind).toBe("form");
  });

  it("reads a chat turn's input as its message: the history is the conversation above it", () => {
    const input = { message: "Can you refund it instead?", messages: [{ role: "user", content: "My order A-1001 never arrived" }, { role: "assistant", content: "Sorry." }] };
    expect(messageOf(input, "message")).toBe("Can you refund it instead?");
    expect(inputSummary(input)).toEqual({ kind: "text", text: "Can you refund it instead?" });
    // A field called messages that is not chat messages is part of the input.
    expect(messageOf({ message: "x", messages: [1, 2] }, "message")).toBeUndefined();
  });
});

describe("composerShape", () => {
  it("gives a one-text agent a message box with its declared examples", () => {
    const shape = composerShape(support);
    expect(shape).toEqual({ kind: "message", key: "message", title: "Message", examples: ["My order A-1001 never arrived"] });
    if (shape.kind !== "message") throw new Error("not a message");
    expect(messageInput(shape, "Where is A-1003?")).toEqual({ message: "Where is A-1003?" });
    expect(messageOf({ message: "hi" }, "message")).toBe("hi");
    expect(messageOf({ message: "hi", extra: 1 }, "message")).toBeUndefined();
  });

  it("gives a form to anything else, and JSON when nothing is declared", () => {
    expect(composerShape({ type: "object", properties: { order_id: { type: "string" }, amount: { type: "number" } }, required: ["order_id", "amount"] })).toEqual({ kind: "form" });
    expect(composerShape({ type: "object", properties: { country: { type: "string", enum: ["US"] } }, required: ["country"] })).toEqual({ kind: "form" });
    expect(composerShape({ type: "object", properties: { message: { type: "string" } } })).toEqual({ kind: "form" });
    expect(composerShape(null)).toEqual({ kind: "raw" });
  });

  it("gives a message box, sent as the text itself, to one that takes a text beside something else, or was given one before", () => {
    const plain = { kind: "message", key: "", title: undefined, examples: [], plain: true };
    expect(composerShape({ oneOf: [{ type: "string" }, { type: "array", items: { type: "object" } }] })).toEqual(plain);
    expect(composerShape({ anyOf: [{ type: "object" }, { type: "string" }] })).toEqual(plain);
    expect(composerShape({ type: ["string", "null"] })).toEqual(plain);
    expect(composerShape(null, "Say hello")).toEqual(plain);
    // A fixed word is no text to write, and an object or a list is none either.
    expect(composerShape({ oneOf: [{ type: "string", enum: ["yes"] }, { type: "object" }] })).toEqual({ kind: "form" });
    expect(composerShape({ anyOf: [{ type: "object" }, { type: "array" }] })).toEqual({ kind: "form" });
    expect(composerShape(null, { question: "x" })).toEqual({ kind: "raw" });
  });
});

describe("inputSummary and conversationName", () => {
  it("reads a single text as written, and fields as one line", () => {
    expect(inputSummary({ message: "My order A-1001 never arrived" })).toEqual({ kind: "text", text: "My order A-1001 never arrived" });
    expect(inputSummary({ order_id: "A-2210", amount: 129, country: "DE" })).toEqual({ kind: "fields", text: "order_id A-2210 · amount 129 · country DE" });
    expect(inputSummary({ amount: 12.5, note: "" })).toEqual({ kind: "fields", text: "amount 12.50" });
  });

  it("folds a form's input to one line for the composer: line breaks and runs of spaces are one space, every word kept", () => {
    const paragraph = "Hello, my order A-1001 never arrived.\n\nI have written twice already   and nobody answered. ";
    const note = Array.from({ length: 6 }, () => paragraph).join("\n");
    const folded = foldedSummary({ note, file: "email.txt", failSync: false });
    expect(folded).not.toMatch(/\n|\s{2}/);
    expect(folded.startsWith("note Hello, my order A-1001 never arrived. I have written twice")).toBe(true);
    expect(folded.endsWith("· file email.txt · failSync false")).toBe(true);
    // Nothing is cut here (the composer's width cuts the line, and its hover title holds all of it).
    expect(folded.split("A-1001").length - 1).toBe(6);
  });

  it("names a conversation by the first text a form sent, never by JSON", () => {
    expect(nameWords({ customer: { name: "Ada Lovelace", vip: true }, items: [{ sku: "A1", qty: 1 }], priority: "low" })).toBe("Ada Lovelace");
    expect(nameWords({ note: "Customer asked for a refund.", file: "ticket-42.txt" })).toBe("Customer asked for a refund.");
    expect(nameWords({ message: "Where is A-1001?" })).toBe("Where is A-1001?");
    expect(nameWords({ amount: 129, express: true })).toBe("amount 129 · express true");
  });

  it("names a conversation by its first message, cut at a word", () => {
    expect(conversationName("  My order\nnever arrived ")).toBe("My order never arrived");
    const long = "My order A-1001 never arrived and I have been waiting for more than three weeks now";
    expect(conversationName(long).length).toBeLessThanOrEqual(60);
    expect(conversationName(long).endsWith("…")).toBe(true);
  });
});

describe("jsonRows", () => {
  it("fits the JSON box to what it holds, 3 to 8 lines", () => {
    expect(jsonRows(JSON.stringify({ question: "turn 1" }, null, 2))).toBe(3);
    expect(jsonRows("{}")).toBe(3);
    expect(jsonRows(JSON.stringify({ a: 1, b: 2, c: 3, d: 4 }, null, 2))).toBe(6);
    expect(jsonRows(Array.from({ length: 20 }, (_, index) => `line ${index}`).join("\n"))).toBe(8);
  });
});
