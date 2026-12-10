import { describe, expect, it } from "vitest";
import { agentDraftsOf, configOf, draftOf, fieldText, fieldValue, nodeFields, withAgentDrafts, withNodeFields } from "./preset-form.js";

describe("preset editor and node gear values", () => {
  it("a draft round-trips its configuration and keeps node fields it does not edit", () => {
    const config = { model: "m", instructions: "Do.", tools: ["a"], context: { tier: "pro" }, metadata: { k: 1 }, nodes: { n: { t: 0.5 } } };
    expect(configOf(draftOf(config), config)).toEqual(config);
    const emptied = { ...draftOf(config), model: " ", instructions: "", tools: null, context: "", metadata: "" };
    expect(configOf(emptied, config)).toEqual({ nodes: { n: { t: 0.5 } } });
    expect(configOf({ ...draftOf({}), context: "{" }, {})).toEqual({ problem: "Context is not JSON." });
    expect(configOf({ ...draftOf({}), metadata: "[1]" }, {})).toEqual({ problem: "Metadata must be a JSON object." });
  });

  it("preserves flat bridge configurable settings when editing supported fields", () => {
    for (const configurable of [{ user_id: "demo", temperature: 0.2 }, {}]) {
      const base = { configurable, context: { label: "A" } };
      expect(configOf({ ...draftOf(base), context: '{"label":"B"}' }, base)).toEqual({ configurable, context: { label: "B" } });
      expect(configOf({ ...draftOf(base), context: "" }, base)).toEqual({ configurable });
    }
  });

  it("drafts configurable as JSON text and reads an edit back, refusing what the server refuses", () => {
    const base = { configurable: { user_id: "demo" }, context: { label: "A" } };
    expect(draftOf(base).configurable).toBe(JSON.stringify(base.configurable, null, 2));
    expect(draftOf({}).configurable).toBe("");
    expect(configOf({ ...draftOf(base), configurable: '{"model":"large"}' }, base)).toEqual({ configurable: { model: "large" }, context: { label: "A" } });
    expect(configOf({ ...draftOf(base), configurable: " " }, base)).toEqual({ context: { label: "A" } });
    expect(configOf({ ...draftOf({}), configurable: "{}" }, {})).toEqual({ configurable: {} });
    expect(configOf({ ...draftOf({}), configurable: "[" }, {})).toEqual({ problem: "Configurable is not JSON." });
    expect(configOf({ ...draftOf({}), configurable: "1" }, {})).toEqual({ problem: "Configurable must be a JSON object." });
    expect(configOf({ ...draftOf({}), configurable: '{"checkpoint_ns":"x"}' }, {})).toMatchObject({ problem: expect.stringContaining("reserved keys") });
  });

  it("reads a node's declared fields and their values from the form", () => {
    const fields = nodeFields({
      type: "object",
      properties: {
        temperature: { type: "number", title: "Temperature" }, mode: { type: "string", enum: ["a", "b"] }, n: { type: "integer" },
        on: { type: "boolean" }, extra: { type: "object" }
      }
    });
    expect(fields.map((field) => [field.name, field.title, field.kind])).toEqual([
      ["temperature", "Temperature", "number"], ["mode", "mode", "choice"], ["n", "n", "integer"], ["on", "on", "boolean"], ["extra", "extra", "json"]
    ]);
    expect(fieldValue(fields[0]!, "0.2")).toEqual({ value: 0.2 });
    expect(fieldValue(fields[0]!, "warm")).toEqual({ problem: "Temperature must be a number." });
    expect(fieldValue(fields[2]!, "1.5")).toEqual({ problem: "n must be an integer." });
    expect(fieldValue(fields[3]!, "false")).toEqual({ value: false });
    expect(fieldValue(fields[4]!, '{"a":1}')).toEqual({ value: { a: 1 } });
    expect(fieldValue(fields[1]!, "")).toEqual({});
    expect(fieldText(fields[4]!, { a: 1 })).toBe('{"a":1}');
  });

  it("a gear save replaces one node's fields only", () => {
    const config = { instructions: "Do.", nodes: { a: { t: 0.5, s: "x" }, b: { t: 1 } } };
    expect(withNodeFields(config, "a", { t: 0.2, s: "x" })).toEqual({ instructions: "Do.", nodes: { a: { t: 0.2, s: "x" }, b: { t: 1 } } });
    expect(withNodeFields(config, "a", {})).toEqual({ instructions: "Do.", nodes: { b: { t: 1 } } });
    expect(withNodeFields({ instructions: "Do." }, "a", {})).toEqual({ instructions: "Do." });
  });
});

describe("each agent's settings under its node (an agent with several agents, STUDIO-10X §6.11)", () => {
  it("reads each node's model, instructions and tools, and writes them back keeping its declared fields", () => {
    const config = { metadata: { k: 1 }, nodes: { draft: { instructions: "Be brief.", tone: "warm" }, reply: { model: "vertex:gemini-3.5-pro", tools: ["write_file"] } } };
    const drafts = agentDraftsOf(config, ["draft", "reply", "other"]);
    expect(drafts).toEqual({
      draft: { model: "", instructions: "Be brief.", tools: null },
      reply: { model: "vertex:gemini-3.5-pro", instructions: "", tools: ["write_file"] },
      other: { model: "", instructions: "", tools: null }
    });
    expect(withAgentDrafts(config, drafts)).toEqual(config);
    // An edit lands on its own node only; the declared field (tone) stays.
    const edited = withAgentDrafts(config, { ...drafts, draft: { ...drafts.draft!, model: " vertex:gemini-3.5-pro " }, other: { model: "", instructions: "Hi.", tools: null } });
    expect(edited.nodes).toEqual({
      draft: { instructions: "Be brief.", tone: "warm", model: "vertex:gemini-3.5-pro" },
      reply: { model: "vertex:gemini-3.5-pro", tools: ["write_file"] },
      other: { instructions: "Hi." }
    });
    // Every box emptied: a node left with nothing to set is dropped, and with no node left there is no `nodes`.
    const emptied = withAgentDrafts({ nodes: { reply: { model: "m" } } }, { reply: { model: "", instructions: "", tools: null } });
    expect(emptied).toEqual({});
  });
});
