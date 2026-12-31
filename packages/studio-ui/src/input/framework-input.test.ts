// What the page takes for an agent of another framework: a message for those that are given the text as it is, and any part of
// a LangGraph state. The frameworks' names are the ones their adapters report.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkedInput, isTextAgent } from "./framework-input.js";

const entry = (framework: string | null, kind = "bridge") => ({ id: "x", kind, framework });
const state = {
  type: "object",
  title: "State",
  required: ["question", "answer"],
  properties: { question: { type: "string" }, answer: { type: "string" } },
};

describe("an agent that is given the text as it is", () => {
  it.each([
    ["strands-agents", "strands.py"],
    ["google-adk", "google_adk.py"],
    ["claude-agent-sdk", "claude_agent_sdk.py"],
  ])("%s, whose adapter names no input", (framework, file) => {
    expect(isTextAgent(entry(framework))).toBe(true);
    const adapter = readFileSync(
      new URL(`../../../../sdks/python/omega_bridge/adapters/${file}`, import.meta.url),
      "utf8",
    );
    expect(adapter).toContain(framework);
    expect(adapter).not.toContain('"inputSchema"');
  });

  it("is no other one", () => {
    for (const other of [
      entry("crewai"),
      entry("langgraph"),
      entry(null),
      entry("strands-agents", "workflow"),
      undefined,
      null,
    ])
      expect(isTextAgent(other)).toBe(false);
  });
});

describe("the input that is checked before it is sent", () => {
  it("is any part of a LangGraph state, whose schema lists every field", () => {
    expect(checkedInput(entry("langgraph"), state)).toEqual({
      type: "object",
      title: "State",
      properties: state.properties,
    });
    expect(state.required).toEqual(["question", "answer"]);
  });

  it("is what the schema says everywhere else, and for a state of one field", () => {
    const one = {
      type: "object",
      required: ["question"],
      properties: { question: { type: "string" } },
    };
    expect(checkedInput(entry("langgraph"), one)).toBe(one);
    expect(checkedInput(entry("crewai"), state)).toBe(state);
    expect(checkedInput(entry(null, "workflow"), state)).toBe(state);
    expect(checkedInput(entry("langgraph"), null)).toBeNull();
  });
});
