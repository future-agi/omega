// The research and sheet spec generators: what JSON they pull out of messy model replies, and the typed errors
// they raise instead of returning an empty or invented deliverable. The reply text is the input under test.

import { describe, expect, it } from "vitest";
import { scriptedModel } from "../../testing/scripted-model.js";
import { generateResearchSpec } from "./research/spec.js";
import { ResearchError } from "./research/errors.js";
import { extractJsonObject, generateSheetSpec } from "./sheet/spec.js";
import { SheetError } from "./sheet/errors.js";

const RESEARCH = {
  title: "Agent frameworks",
  question: "Which frameworks matter?",
  summary: "Three matter.",
  sections: [{ heading: "Landscape", summary: "Focus {with braces} text.", findings: [] }],
  sources: []
};

describe("sheet extractJsonObject", () => {
  it("takes a bare object, a fenced object, and an object inside prose", () => {
    expect(extractJsonObject('{"a":1}')).toEqual({ a: 1 });
    expect(extractJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJsonObject('Sure! Here it is: {"a":{"b":[1,2]}} hope that helps')).toEqual({ a: { b: [1, 2] } });
  });
  it("is not fooled by braces and escaped quotes inside strings, or by a trailing second object", () => {
    expect(extractJsonObject('x {"s":"} { \\" }","n":2} {"other":true}')).toEqual({ s: '} { " }', n: 2 });
  });
  it("returns undefined for an array root, no object, a cut-off object, or invalid JSON", () => {
    expect(extractJsonObject("[1,2,3]")).toBeUndefined();
    expect(extractJsonObject("no json here")).toBeUndefined();
    expect(extractJsonObject('{"a":1, "b":')).toBeUndefined();
    expect(extractJsonObject("{not json}")).toBeUndefined();
    expect(extractJsonObject("")).toBeUndefined();
  });
});

describe("generateResearchSpec", () => {
  it("passes the brief to the model at temperature 0 with low effort, and records the generator", async () => {
    const seen: Array<{ temperature?: number; effort?: string; user: string }> = [];
    const model = scriptedModel({
      id: "scripted-research",
      turns: [(request) => {
        seen.push({ temperature: request.temperature, effort: request.reasoningEffort, user: JSON.stringify(request.messages) });
        return "Report:\n" + JSON.stringify(RESEARCH);
      }]
    });
    const spec = await generateResearchSpec(model, { prompt: "agent frameworks" });
    expect(seen[0]).toMatchObject({ temperature: 0, effort: "low" });
    expect(seen[0]?.user).toContain("agent frameworks");
    expect(spec.title).toBe("Agent frameworks");
    expect(spec.sections[0]?.summary).toContain("{with braces}");
    expect(spec.metadata?.generator).toBe("scripted-research");
  });

  it("lets the caller choose temperature and effort (including \"\" for none)", async () => {
    const seen: unknown[] = [];
    const model = scriptedModel({ id: "m", turns: [(r) => { seen.push([r.temperature, r.reasoningEffort]); return JSON.stringify(RESEARCH); }] });
    await generateResearchSpec(model, { prompt: "q" }, { temperature: 0.4, reasoningEffort: "" });
    expect(seen).toEqual([[0.4, ""]]);
  });

  it("rejects an empty prompt before any model call", async () => {
    const model = scriptedModel({ id: "m", turns: [new Error("must not be called")] });
    await expect(generateResearchSpec(model, { prompt: "  " })).rejects.toMatchObject({ code: "generation_failed" });
    expect(model.calls?.length ?? 0).toBe(0);
  });

  it("wraps a model failure as generation_failed with its message, and an object-less reply with a sample", async () => {
    await expect(generateResearchSpec(scriptedModel({ id: "m", turns: [new Error("quota exceeded")] }), { prompt: "q" }))
      .rejects.toSatisfy((e: unknown) => e instanceof ResearchError && e.code === "generation_failed" && /Research model call failed: quota exceeded/.test(e.message));
    await expect(generateResearchSpec(scriptedModel({ id: "m", turns: ["I cannot help with that, sorry."] }), { prompt: "q" }))
      .rejects.toSatisfy((e: unknown) => e instanceof ResearchError && JSON.stringify((e as ResearchError).detail ?? {}).includes("I cannot help"));
  });
});

describe("generateSheetSpec", () => {
  const WORKBOOK = {
    title: "Budget",
    sheets: [{ name: "Q1", columns: [{ header: "Item", type: "text" }, { header: "Cost", type: "number" }], rows: [["Rent", 1200], ["Food", 400]] }]
  };

  it("repairs ONE reply that held no JSON, and succeeds on the second", async () => {
    let calls = 0;
    const model = scriptedModel({ id: "m", turns: [() => { calls += 1; return "Here is a budget in prose."; }, () => { calls += 1; return JSON.stringify(WORKBOOK); }] });
    const spec = await generateSheetSpec(model, { prompt: "a budget" });
    expect(calls).toBe(2);
    expect(spec.sheets[0]?.name).toBe("Q1");
    expect(spec.sheets[0]?.rows.length).toBe(2);
  });

  it("gives up with generation_failed after the one repair, carrying a sample of the last reply", async () => {
    const model = scriptedModel({ id: "m", turns: ["prose one", "prose two, still no object"] });
    await expect(generateSheetSpec(model, { prompt: "a budget" })).rejects.toSatisfy(
      (e: unknown) => e instanceof SheetError && e.code === "generation_failed" && JSON.stringify(e.detail ?? {}).includes("prose two")
    );
  });

  it("does not spend a repair call once the signal has aborted", async () => {
    const ac = new AbortController();
    let calls = 0;
    const model = scriptedModel({ id: "m", turns: [() => { calls += 1; ac.abort(); return "no json"; }, () => { calls += 1; return JSON.stringify(WORKBOOK); }] });
    await expect(generateSheetSpec(model, { prompt: "x" }, { signal: ac.signal })).rejects.toMatchObject({ code: "generation_failed" });
    expect(calls).toBe(1);
  });

  it("wraps a provider failure, rejects an empty prompt, and refuses a workbook with no populated sheet", async () => {
    await expect(generateSheetSpec(scriptedModel({ id: "m", turns: [new Error("503 upstream")] }), { prompt: "x" }))
      .rejects.toSatisfy((e: unknown) => e instanceof SheetError && /Sheet model call failed: 503 upstream/.test(e.message));
    await expect(generateSheetSpec(scriptedModel({ id: "m", turns: ["{}"] }), { prompt: "   " })).rejects.toMatchObject({ code: "generation_failed" });
    await expect(generateSheetSpec(scriptedModel({ id: "m", turns: [JSON.stringify({ title: "Empty", sheets: [] })] }), { prompt: "x" }))
      .rejects.toMatchObject({ code: "invalid_spec" });
  });
});
