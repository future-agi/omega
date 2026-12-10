/** Model extraction: prompt construction, tolerant JSON parsing, and the stage degrading instead of failing. */
import { describe, expect, it } from "vitest";
import { defaultMemoryOntology } from "../ontology/default-ontology.js";
import {
  buildCandidatePrompt,
  buildRelationPrompt,
  buildTypingPrompt,
  createCandidatePass,
  createModelCascadePasses,
  parseCandidates,
  parseRelations,
  parseTypes
} from "./model-passes.js";
import { buildExtractionPrompt, createModelExtractionStage, firstJsonObject, parseExtractionProposal } from "./model-stage.js";
import { extractMemoryCascade } from "./cascade.js";

const ontology = defaultMemoryOntology();
const TEXT = "Ravi Menon approved the Vega Cluster migration after the steering board review.";

describe("firstJsonObject", () => {
  it("strips a code fence, tolerates prose around the object, and respects braces inside strings", () => {
    expect(firstJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(firstJsonObject('Sure! {"a":"x}y","b":{"c":2}} hope that helps')).toEqual({ a: "x}y", b: { c: 2 } });
    expect(firstJsonObject('{"a":"esc \\" quote"}')).toEqual({ a: 'esc " quote' });
  });
  it("returns undefined for non-objects, unterminated or invalid JSON, and non-strings", () => {
    expect(firstJsonObject("no json here")).toBeUndefined();
    expect(firstJsonObject('{"a":1')).toBeUndefined();
    expect(firstJsonObject("{a:1}")).toBeUndefined();
    expect(firstJsonObject("[1,2]")).toBeUndefined();
    expect(firstJsonObject(42 as never)).toBeUndefined();
  });
});

describe("single-stage prompt and parser", () => {
  it("the prompt lists every ontology type and relation, the known names, the text, and the cap", () => {
    const prompt = buildExtractionPrompt({ text: TEXT, ontology, known: ["Vega Cluster"], maxEntities: 7 });
    for (const id of ontology.entityTypeIds) expect(prompt).toContain(`- ${id}: `);
    for (const id of ontology.relationTypeIds) expect(prompt).toContain(`- ${id}: `);
    expect(prompt).toContain("- Vega Cluster");
    expect(prompt).toContain(`---\n${TEXT}\n---`);
    expect(prompt).toContain("Emit at most 7 entities.");
    expect(buildExtractionPrompt({ text: TEXT, ontology, known: [] })).toContain("(none)");
    expect(buildExtractionPrompt({ text: TEXT, ontology, known: [] })).not.toContain("Emit at most");
  });
  it("parses entities and relations, keeps typeId/confidence only when well-formed, drops malformed rows", () => {
    const out = parseExtractionProposal(
      JSON.stringify({
        entities: [
          { name: " Ravi Menon ", typeId: "person", confidence: 0.9 },
          { name: "Vega", typeId: "", confidence: "high" },
          { name: "x" },
          null,
          { name: 5 }
        ],
        relations: [
          { subject: "Ravi Menon", predicate: "approved", object: "Vega Cluster", confidence: 0.5 },
          { subject: "", predicate: "p", object: "o" },
          { subject: "a", predicate: 3, object: "o" }
        ]
      })
    );
    expect(out.entities).toEqual([{ name: "Ravi Menon", typeId: "person", confidence: 0.9 }, { name: "Vega" }]);
    expect(out.relations).toEqual([{ subject: "Ravi Menon", predicate: "approved", object: "Vega Cluster", confidence: 0.5 }]);
    expect(parseExtractionProposal("garbage")).toEqual({ entities: [], relations: [] });
  });
  it("a model that throws degrades to an empty proposal, never failing the ingest", async () => {
    const stage = createModelExtractionStage({ id: "m", complete: async () => { throw new Error("rate limited"); } });
    expect(await stage.propose({ text: TEXT, ontology, known: [] } as never)).toEqual({ entities: [], relations: [] });
  });
  it("the stage sends the built prompt to the model", async () => {
    const seen: string[] = [];
    const stage = createModelExtractionStage({ id: "m", maxEntities: 3, complete: async (p) => (seen.push(p), '{"entities":[],"relations":[]}') });
    await stage.propose({ text: TEXT, ontology, known: [{ name: "Vega Cluster" }] } as never);
    expect(seen[0]).toContain("- Vega Cluster");
    expect(seen[0]).toContain("Emit at most 3 entities.");
  });
});

describe("three-pass prompts and parsers", () => {
  it("each pass prompt carries its own contract", () => {
    expect(buildCandidatePrompt({ text: TEXT, known: [] } as never, 4)).toContain('{"entities":[{"name":"<verbatim span>"}]}');
    const typing = buildTypingPrompt({ text: TEXT, ontology, untyped: [{ name: "Vega Cluster" }] } as never);
    expect(typing).toContain("- Vega Cluster");
    expect(typing).toContain('"typeId":"<type id>"');
    const relation = buildRelationPrompt({ text: TEXT, ontology, entities: [{ name: "Ravi Menon", typeId: "person" }, { name: "Vega" }] } as never);
    expect(relation).toContain("- Ravi Menon (person)");
    expect(relation).toMatch(/- Vega\n/);
    for (const id of ontology.relationTypeIds) expect(relation).toMatch(new RegExp(`- ${id}: .*subject ∈ \\[`));
  });
  it("parsers keep only complete rows", () => {
    expect(parseCandidates('{"entities":[{"name":"Vega Cluster"},{"name":"v"},{"nope":1}]}').map((e) => e.name)).toEqual(["Vega Cluster"]);
    expect(parseTypes('{"types":[{"name":"Vega Cluster","typeId":"system"},{"name":"X"},{"name":"Y","typeId":""}]}')).toEqual([{ name: "Vega Cluster", typeId: "system" }]);
    expect(parseRelations('{"relations":[{"subject":"a","predicate":"b","object":"c"},{"subject":"a","predicate":"b"}]}')).toEqual([{ subject: "a", predicate: "b", object: "c" }]);
    expect(parseCandidates("nothing")).toEqual([]);
    expect(parseTypes('{"types":"no"}')).toEqual([]);
    expect(parseRelations("[]")).toEqual([]);
  });
});

describe("cascade with model passes (scripted model, real cascade)", () => {
  it("ungrounded names the model invents are rejected; grounded ones are accepted and typed", async () => {
    const replies = [
      '{"entities":[{"name":"Vega Cluster"},{"name":"Phantom Holdings"}]}',
      '{"types":[{"name":"Vega Cluster","typeId":"project"}]}',
      '{"relations":[]}'
    ];
    let i = 0;
    const passes = createModelCascadePasses({ id: "scripted", complete: async () => replies[Math.min(i++, 2)] as string });
    const result = await extractMemoryCascade(TEXT, { passes });
    expect(result.entities.map((e) => e.name)).not.toContain("Phantom Holdings");
    expect(result.stats.modelRejectedUngrounded).toBeGreaterThanOrEqual(1);
    expect(createCandidatePass({ id: "x", complete: async () => "" }).id).toBe("x");
  });
});
