// What an agent card asks for and what it sends (STUDIO-10X §6.2): text-shaped inputs get an ask box, the rest a form;
// examples and purpose come only from what the project declares.
import { describe, expect, it } from "vitest";
import type { StudioEntry, StudioEntrySchemas } from "@omega/studio-protocol/client";
import { agentInput, agentPurpose, askedText, exampleTexts, runInput, textInput } from "./agent-input.js";

const entry = (extra: Record<string, unknown> = {}): StudioEntry => ({
  id: "support", kind: "workflow", label: "Support", source: { module: "./support.ts", export: "workflow" }, status: "ready", loadError: null,
  runnable: true, default: false, fingerprint: null, ...extra
} as unknown as StudioEntry);
const schemas = (schema: unknown): StudioEntrySchemas => ({
  protocol: "studio-schemas/1", entryId: "support", input: schema === null ? null : { source: "manifest", schema }, output: null, state: null, tools: []
} as unknown as StudioEntrySchemas);

describe("an agent card's input", () => {
  it("is a text box for a string, a messages array, a single string field, or a lone required string", () => {
    expect(agentInput({ type: "string" })).toEqual({ kind: "text" });
    expect(agentInput({ type: "object", properties: { messages: { type: "array" } }, required: ["messages"] })).toEqual({ kind: "text", field: "messages", messages: true });
    expect(agentInput({ type: "object", properties: { question: { type: "string" } }, required: ["question"] })).toEqual({ kind: "text", field: "question" });
    expect(agentInput({ type: "object", properties: { question: { type: "string" } } })).toEqual({ kind: "text", field: "question" });
    expect(agentInput({ type: "object", properties: { note: { type: "string" }, urgent: { type: "boolean" } }, required: ["note"] }))
      .toEqual({ kind: "text", field: "note" });
  });

  it("is a form naming the required fields (or every field) otherwise, and free when nothing is declared", () => {
    expect(agentInput({ type: "object", properties: { note: { type: "string" }, file: { type: "string" } }, required: ["note", "file"] }))
      .toEqual({ kind: "structured", fields: ["note", "file"] });
    expect(agentInput({ type: "object", properties: { amount: { type: "number" }, country: { type: "string" } } }))
      .toEqual({ kind: "structured", fields: ["amount", "country"] });
    expect(agentInput({ type: "object", properties: { messages: { type: "array" }, mode: { type: "string" } }, required: ["messages", "mode"] }))
      .toEqual({ kind: "structured", fields: ["messages", "mode"] });
    expect(agentInput(null)).toEqual({ kind: "free" });
    expect(agentInput({})).toEqual({ kind: "free" });
  });

  it("sends what was typed as the string, the field, or one user message", () => {
    expect(textInput({ kind: "text" }, "hi")).toBe("hi");
    expect(textInput({ kind: "text", field: "question" }, "hi")).toEqual({ question: "hi" });
    expect(textInput({ kind: "text", field: "messages", messages: true }, "hi")).toEqual({ messages: [{ role: "user", content: "hi" }] });
  });

  it("reads back what a run was asked, for titles", () => {
    expect(askedText("My order A-1001 never arrived")).toBe("My order A-1001 never arrived");
    expect(askedText({ question: "Where is it?" })).toBe("Where is it?");
    expect(askedText({ messages: [{ role: "user", content: "first" }, { role: "assistant", content: "x" }, { role: "user", content: "last" }] })).toBe("last");
    expect(askedText({ amount: 3 })).toBeUndefined();
    expect(askedText("  ")).toBeUndefined();
    expect(runInput({ steps: [{ nodeId: "input", input: { question: "q" } }] })).toEqual({ question: "q" });
    expect(runInput({ steps: [] })).toBeUndefined();
  });
});

describe("what a card shows that the project declares", () => {
  const question = { type: "object", properties: { question: { type: "string", examples: ["Where is A-1001?"], default: "Cancel my plan" } }, required: ["question"] };

  it("takes examples from the manifest, then the schema, then the field's examples and default: three at most, no repeats", () => {
    const shape = agentInput(question);
    expect(exampleTexts(entry(), schemas(question), shape)).toEqual(["Where is A-1001?", "Cancel my plan"]);
    const listed = entry({ examples: ["My order A-1001 never arrived", "Where is A-1001?"] });
    expect(exampleTexts(listed, schemas({ ...question, examples: [{ question: "Refund it" }] }), shape))
      .toEqual(["My order A-1001 never arrived", "Where is A-1001?", "Refund it"]);
  });

  it("never invents one: no declared examples, no chips; a form agent has none", () => {
    expect(exampleTexts(entry(), schemas({ type: "object", properties: { question: { type: "string" } } }), agentInput({ type: "string" }))).toEqual([]);
    expect(exampleTexts(entry({ examples: ["x"] }), schemas(null), { kind: "structured", fields: ["a"] })).toEqual([]);
  });

  it("shows a purpose only when the server sends the manifest description", () => {
    expect(agentPurpose(entry())).toBeUndefined();
    expect(agentPurpose(entry({ description: "  " }))).toBeUndefined();
    expect(agentPurpose(entry({ description: "Answers order questions." }))).toBe("Answers order questions.");
  });
});
