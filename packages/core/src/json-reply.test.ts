import { describe, expect, it } from "vitest";
import { createOmega, type ModelProvider } from "./index.js";
import { extractJsonFromReply } from "./json-reply.js";

describe("extractJsonFromReply", () => {
  it("parses a bare reply and a reply that is one fenced block, as before", () => {
    expect(extractJsonFromReply('{"a":1}')).toEqual({ ok: true, value: { a: 1 }, source: "whole" });
    expect(extractJsonFromReply('```json\n{"a":1}\n```')).toEqual({ ok: true, value: { a: 1 }, source: "whole" });
  });

  it("falls back to the first fenced json block inside prose", () => {
    const reply = 'Here is the result:\n```json\n{"priority": 2}\n```\nLet me know.';
    expect(extractJsonFromReply(reply)).toEqual({ ok: true, value: { priority: 2 }, source: "fence" });
  });

  it("uses the first block that parses when there are two fences", () => {
    const reply = 'Example:\n```\nnot json\n```\nAnswer:\n```json\n{"priority": 1}\n```\n```json\n{"priority": 3}\n```';
    expect(extractJsonFromReply(reply)).toEqual({ ok: true, value: { priority: 1 }, source: "fence" });
  });

  it("falls back to the first balanced object or array in prose, string-aware", () => {
    expect(extractJsonFromReply('Sure! {"note": "use } and { freely", "n": [1, 2]} hope that helps')).toEqual({
      ok: true,
      value: { note: "use } and { freely", n: [1, 2] },
      source: "span"
    });
    expect(extractJsonFromReply("The ids are [3, 4] in order.")).toEqual({ ok: true, value: [3, 4], source: "span" });
    expect(extractJsonFromReply("Skip {not json} then {\"ok\": true}.")).toEqual({ ok: true, value: { ok: true }, source: "span" });
  });

  it("with accept, takes the first fallback candidate it accepts, else the first that parses", () => {
    const isObject = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);
    const cited = 'Based on the docs [1], the result is {"priority": 2}.';
    expect(extractJsonFromReply(cited, { accept: isObject })).toEqual({ ok: true, value: { priority: 2 }, source: "span" });
    // Without accept, or when no candidate is accepted, the first that parses wins, as before.
    expect(extractJsonFromReply(cited)).toEqual({ ok: true, value: [1], source: "span" });
    expect(extractJsonFromReply("See [1] and [2].", { accept: isObject })).toEqual({ ok: true, value: [1], source: "span" });
    // A fence the predicate rejects gives way to a later fence it accepts.
    const fences = 'Ids:\n```json\n[3]\n```\nAnswer:\n```json\n{"priority": 1}\n```';
    expect(extractJsonFromReply(fences, { accept: isObject })).toEqual({ ok: true, value: { priority: 1 }, source: "fence" });
  });

  it("never digs inside a value that parsed: a whole reply wins, and a span's nested object is not a candidate", () => {
    const hasPriority = (value: unknown) => typeof value === "object" && value !== null && "priority" in value;
    expect(extractJsonFromReply('{"result": {"priority": 2}}', { accept: hasPriority })).toEqual({
      ok: true,
      value: { result: { priority: 2 } },
      source: "whole"
    });
    expect(extractJsonFromReply('Here: {"result": {"priority": 2}} ok', { accept: hasPriority })).toEqual({
      ok: true,
      value: { result: { priority: 2 } },
      source: "span"
    });
  });

  it("finds a JSON object after 64 or more bracketed citations without stopping early", () => {
    const isObject = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);
    const reply = "As shown in [1], ".repeat(80) + 'the answer is {"verdict":"fail"}';
    expect(extractJsonFromReply(reply, { accept: isObject })).toEqual({
      ok: true,
      value: { verdict: "fail" },
      source: "span"
    });
  });

  it("finds a JSON object after repeated half-open intervals in long prose", () => {
    const isObject = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);
    const reply = "The range is [0, 1). ".repeat(12) + "word ".repeat(4_000) + '{"verdict": "fail"}';
    expect(extractJsonFromReply(reply, { accept: isObject })).toEqual({
      ok: true,
      value: { verdict: "fail" },
      source: "span"
    });
  });

  it("stays bounded on adversarial replies full of unclosed brackets", () => {
    const reply = "[".repeat(20_000) + " no json here";
    const result = extractJsonFromReply(reply);
    expect(result.ok).toBe(false);
  });

  it("reports the strict parse error when nothing parses", () => {
    const result = extractJsonFromReply("I cannot answer that.");
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toMatch(/JSON/);
  });
});

describe("runJson with a prose-wrapped reply", () => {
  it("parses JSON that the model wrapped in prose and a fence", async () => {
    const model: ModelProvider = {
      id: "chatty-json",
      supports: ["text"],
      async generate() {
        return { content: 'Sure, here you go:\n```json\n{"priority": 2}\n```' };
      }
    };
    const app = createOmega({ providers: [model], agents: [{ id: "t", name: "T", instructions: "x", model: model.id }] });
    const result = await app.runJson("Triage this.", {
      output: { schema: { type: "object", properties: { priority: { type: "integer" } }, required: ["priority"] } }
    });
    expect(result.value).toEqual({ priority: 2 });
  });
});

describe("runJson with a citation marker before the object", () => {
  it("picks the object the schema accepts over a [n] marker", async () => {
    const model: ModelProvider = {
      id: "cite-json",
      supports: ["text"],
      async generate() {
        return { content: 'Per the runbook [2], here it is: {"priority": 2}' };
      }
    };
    const app = createOmega({ providers: [model], agents: [{ id: "t", name: "T", instructions: "x", model: model.id }] });
    const result = await app.runJson("Triage this.", {
      output: { schema: { type: "object", properties: { priority: { type: "integer" } }, required: ["priority"] } }
    });
    expect(result.value).toEqual({ priority: 2 });
  });

  it("still fails on the first candidate's errors when none matches the schema", async () => {
    const model: ModelProvider = {
      id: "cite-only",
      supports: ["text"],
      async generate() {
        return { content: "See [1] and [2]." };
      }
    };
    const app = createOmega({ providers: [model], agents: [{ id: "t", name: "T", instructions: "x", model: model.id }] });
    await expect(app.runJson("x", { output: { schema: { type: "object" } } })).rejects.toThrow(
      "Structured output failed validation: $ must be object, received array"
    );
  });
});
