// One agent node's settings form (node-settings.ts): the instructions box holds the text the node runs with (the code's
// own until a setting changes it), saving writes only what differs from the code (its declared fields and every other
// node kept), an emptied box is the code's own again, the changed lines are counted in words, a bad temperature and a
// model that cannot run here are refused in words.
import { describe, expect, it } from "vitest";
import type { StudioModelKeys, StudioPresetCatalog, StudioPresetConfig } from "@omega/studio-protocol/client";
import {
  changeableAgentOf, changedWords, instructionsChange, lineWords, modelChoices, modelNote, modelProblem, sameDraft, settingsDraftOf, settingsProblem,
  settledDraft, withNodeSettings
} from "./node-settings.js";

const WRITTEN = { model: "openrouter:google/gemini-3.5-flash", instructions: "You are Acme support.\nBe brief.\nNever promise a date." };
const AS_WRITTEN = { model: "", temperature: "", instructions: WRITTEN.instructions, tools: null } as const;

describe("a node's settings form", () => {
  it("opens with the instructions the node runs with: the code's own when no setting changes them, the setting's when one does", () => {
    expect(settingsDraftOf({}, "draft", WRITTEN)).toEqual(AS_WRITTEN);
    const config: StudioPresetConfig = { nodes: { check: { model: "m2", temperature: 0.3, tools: ["a"], tone: "warm" }, draft: { instructions: "Be kind." } } };
    expect(settingsDraftOf(config, "check", WRITTEN)).toEqual({ model: "m2", temperature: "0.3", instructions: WRITTEN.instructions, tools: ["a"] });
    expect(settingsDraftOf(config, "draft", WRITTEN).instructions).toBe("Be kind.");
    // A setting that names the code's own model is as written.
    expect(settingsDraftOf({ nodes: { draft: { model: WRITTEN.model } } }, "draft", WRITTEN).model).toBe("");
  });

  it("an edit of one line is saved whole, counted as that line, and marked as that line", () => {
    const added = { ...AS_WRITTEN, instructions: `${WRITTEN.instructions}\nAlways offer a refund first.` };
    expect(withNodeSettings({}, "draft", added, WRITTEN)).toEqual({ nodes: { draft: { instructions: added.instructions } } });
    expect(changedWords(added, WRITTEN)).toBe("instructions (+1 line)");
    const change = instructionsChange(added, WRITTEN)!;
    expect(change).toMatchObject({ added: 1, removed: 0 });
    expect(change.hunks.flatMap((hunk) => hunk.lines).filter((line) => line.kind !== " ")).toEqual([
      { kind: "+", text: "Always offer a refund first.", before: null, after: 4 }
    ]);
    const reworded = { ...AS_WRITTEN, instructions: WRITTEN.instructions.replace("Be brief.", "Be brief and warm.") };
    expect(changedWords(reworded, WRITTEN)).toBe("instructions (+1 −1 lines)");
    expect(lineWords({ added: 0, removed: 2 })).toBe("−2 lines");
    // Unchanged: nothing is saved for the node, and nothing is said.
    expect(withNodeSettings({}, "draft", AS_WRITTEN, WRITTEN)).toEqual({});
    expect(changedWords(AS_WRITTEN, WRITTEN)).toBeUndefined();
    expect(instructionsChange(AS_WRITTEN, WRITTEN)).toBeUndefined();
  });

  it("an emptied instructions box is the code's own again: nothing saved for it, and no change", () => {
    const emptied = { ...AS_WRITTEN, instructions: "  " };
    expect(settledDraft(emptied, WRITTEN).instructions).toBe(WRITTEN.instructions);
    expect(withNodeSettings({ nodes: { draft: { instructions: "Old.", tone: "warm" } } }, "draft", emptied, WRITTEN)).toEqual({ nodes: { draft: { tone: "warm" } } });
    expect(changedWords(emptied, WRITTEN)).toBeUndefined();
    expect(sameDraft(settledDraft(emptied, WRITTEN), AS_WRITTEN)).toBe(true);
  });

  it("writes only this node's settings, keeping its declared fields and the other nodes", () => {
    const config: StudioPresetConfig = { context: { a: 1 }, nodes: { check: { tone: "warm", model: "old" }, draft: { instructions: "D." } } };
    const next = withNodeSettings(config, "check", { model: " m3 ", temperature: "0.5", instructions: "Check twice.", tools: [] }, WRITTEN);
    expect(next).toEqual({ context: { a: 1 }, nodes: { draft: { instructions: "D." }, check: { tone: "warm", model: "m3", temperature: 0.5, instructions: "Check twice.", tools: [] } } });
    // Back to as written: the node keeps only what the form does not edit; a node left with nothing is dropped.
    expect(withNodeSettings(next, "check", AS_WRITTEN, WRITTEN)).toEqual({ context: { a: 1 }, nodes: { draft: { instructions: "D." }, check: { tone: "warm" } } });
    expect(withNodeSettings({ nodes: { check: { model: "x" } } }, "check", AS_WRITTEN, WRITTEN)).toEqual({});
    // The code's own model typed in the box is as written, not a setting.
    expect(withNodeSettings({}, "check", { ...AS_WRITTEN, model: WRITTEN.model }, WRITTEN)).toEqual({});
  });

  it("refuses a temperature that is not a number from 0 to 2, and says what changed", () => {
    expect(settingsProblem({ ...AS_WRITTEN, temperature: "warm" }, WRITTEN)).toBe("Temperature must be a number from 0 to 2.");
    expect(settingsProblem({ ...AS_WRITTEN, temperature: "3" }, WRITTEN)).toBeDefined();
    expect(settingsProblem({ ...AS_WRITTEN, temperature: "0.7" }, WRITTEN)).toBeUndefined();
    expect(changedWords({ ...AS_WRITTEN, model: "m", instructions: "x" }, WRITTEN)).toBe("model, instructions (+1 −3 lines)");
    expect(sameDraft({ ...AS_WRITTEN, model: " m" }, { ...AS_WRITTEN, model: "m" })).toBe(true);
  });

  it("offers settings only for an agent a setting can change (never one the graph carries inline)", () => {
    const agent = (nodeId: string, inline: boolean) => ({ nodeId, agentId: nodeId, model: "m", instructions: "i", tools: null, inline });
    const catalog = { options: { agents: [agent("check", false), agent("inline", true)] } } as unknown as StudioPresetCatalog;
    expect(changeableAgentOf(catalog, "check")?.nodeId).toBe("check");
    expect(changeableAgentOf(catalog, "inline")).toBeUndefined();
    expect(changeableAgentOf(undefined, "check")).toBeUndefined();
  });
});

describe("the model box", () => {
  const provider = (id: string, name: string, prefixes: string[], ready: boolean) => ({
    id, name, keyLabel: `${name} key`, credential: "api-key" as const, prefixes, variables: [], source: ready ? "environment" as const : null
  });
  const keys: StudioModelKeys = { providers: [provider("openrouter", "OpenRouter", ["openrouter"], true), provider("openai", "OpenAI", ["openai"], false)] };
  const agents = [{ model: WRITTEN.model }, { model: "openai:gpt-5" }, { model: "openrouter:anthropic/claude-x" }, { model: "router-function-deterministic" }];
  const choices = modelChoices(agents, WRITTEN, keys);

  it("suggests the entry's other models that can run here: a credential found, or the project's own", () => {
    expect(choices.offered).toEqual(["openrouter:anthropic/claude-x", "router-function-deterministic"]);
    // A server that cannot say which providers have a credential: every other model of the entry.
    expect(modelChoices(agents, WRITTEN, undefined).offered).toEqual(["openai:gpt-5", "openrouter:anthropic/claude-x", "router-function-deterministic"]);
  });

  it("refuses a model that cannot run here, in words, and saves one that can", () => {
    expect(modelProblem("", WRITTEN, choices)).toBeUndefined();
    expect(modelProblem("openrouter:google/gemini-3.5-pro", WRITTEN, choices)).toBeUndefined();
    expect(modelProblem("router-function-deterministic", WRITTEN, choices)).toBeUndefined();
    expect(modelProblem("openai:gpt-5", WRITTEN, choices)).toBe("openai:gpt-5 runs on OpenAI, and no credential for it is set here. Add one first, or pick another model.");
    // A typo with no provider and no agent written with it: nothing would run it.
    expect(modelProblem("router-function-deterministc", WRITTEN, choices)).toMatch(/^No agent here is written with router-function-deterministc, and it names no provider/);
    expect(settingsProblem({ ...AS_WRITTEN, model: "openai:gpt-5" }, WRITTEN, choices)).toContain("no credential");
    // A provider Studio does not know (one a project or Omega provides): saved, with a note that it cannot be checked.
    expect(modelProblem("ollama:qwen2.5", WRITTEN, choices)).toBeUndefined();
    expect(modelNote("ollama:qwen2.5", WRITTEN, choices)).toBe("Studio does not know the provider ollama, so it cannot check ollama:qwen2.5 before the run.");
    expect(modelNote("openrouter:x", WRITTEN, choices)).toBeUndefined();
  });
});
