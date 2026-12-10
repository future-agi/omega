// Every parser of a stored or forwarded request body refuses providerFileId (either spelling, at depth) as its first step, with the
// 400 `provider_file_id_not_allowed` refusal, even when the rest of the body is malformed; the same body without the key parses as before.
import { describe, expect, it } from "vitest";
import {
  parseStudioCallTryRequest, parseStudioDatasetBulk, parseStudioEvaluatorCreateRequest, parseStudioExperimentEvaluators, parseStudioPresetCreate, parseStudioPresetConfig,
  parseStudioPresetUpdate, parseStudioPresetVersionRequest, parseStudioPromptVersionRequest, parseStudioRunFeedbackRequest,
  parseStudioThreadCreate, parseStudioThreadUpdate, StudioProtocolError
} from "./index.js";

const FILE = "file_secret_from_another_account";
function refusal(run: () => unknown): StudioProtocolError {
  try { run(); } catch (error) { if (error instanceof StudioProtocolError) return error; throw error; }
  throw new Error("expected a refusal");
}
const deep = (key: string) => ({ note: { deep: [{ [key]: FILE }] } });

describe.each(["providerFileId", "provider_file_id"])("parser refusal, key %s", (key) => {
  const parsers: Array<[string, (value: unknown) => unknown, unknown, unknown]> = [
    ["G2 parseStudioPresetConfig", parseStudioPresetConfig, { metadata: deep(key) }, { metadata: { a: 1 } }],
    ["G2 parseStudioPresetCreate", parseStudioPresetCreate, { name: "x", config: { nodes: { route: deep(key) } } }, { name: "x", config: { metadata: { a: 1 } } }],
    ["G2 parseStudioPresetVersionRequest", parseStudioPresetVersionRequest, { context: deep(key) }, { context: { a: 1 } }],
    ["G2 parseStudioPresetUpdate", parseStudioPresetUpdate, { metadata: deep(key) }, { metadata: { a: 1 } }],
    ["G4 parseStudioThreadCreate", parseStudioThreadCreate, { entryId: "flow", metadata: deep(key) }, { entryId: "flow", model: null, metadata: { a: 1 } }],
    ["G4 parseStudioThreadUpdate", parseStudioThreadUpdate, { metadata: deep(key) }, { metadata: { a: 1 }, model: null }],
    ["G6 parseStudioExperimentEvaluators", (value) => parseStudioExperimentEvaluators(value, "request"), [{ kind: "output.exact", params: deep(key) }], [{ kind: "output.exact", params: { a: 1 } }]],
    ["G6 parseStudioEvaluatorCreateRequest", parseStudioEvaluatorCreateRequest, { name: "check", judge: { kind: "output.exact", params: deep(key) } }, { name: "check", judge: { kind: "output.exact", params: { text: "a" } } }],
    ["G6 parseStudioCallTryRequest", parseStudioCallTryRequest, { messages: [{ role: "user", content: "hi", toolCalls: [{ id: "c", name: "n", ...deep(key) }] }] }, { messages: [{ role: "user", content: "hi" }] }],
    ["G6 parseStudioRunFeedbackRequest", parseStudioRunFeedbackRequest, { key: "k", comment: "c", correction: deep(key) }, { key: "k", comment: "c" }],
    ["G6 parseStudioPromptVersionRequest", parseStudioPromptVersionRequest, { name: "p", role: "user", template: "t", variables: [], metadata: deep(key) }, { name: "p", role: "user", template: "t", variables: [], metadata: { a: 1 } }]
  ];
  it.each(parsers)("%s refuses first and still accepts the clean body", (_name, parse, bad, clean) => {
    const error = refusal(() => parse(bad));
    expect(error.code).toBe("provider_file_id_not_allowed");
    expect(error.status).toBe(400);
    expect(error.message).not.toContain(FILE);
    expect(refusal(() => parse({ ...(bad as object), unknownField: 1, $malformed: [] })).code).toBe("provider_file_id_not_allowed");
    expect(() => parse(clean)).not.toThrow();
  });

  it("G1 parseStudioDatasetBulk refuses a jsonl line or a CSV row that carries the key, as the whole request", () => {
    const line = (input: unknown) => JSON.stringify({ input });
    expect(refusal(() => parseStudioDatasetBulk([line("a"), line(deep(key))].join("\n"), "jsonl")).code).toBe("provider_file_id_not_allowed");
    expect(refusal(() => parseStudioDatasetBulk(`input\n1\n"${JSON.stringify(deep(key)).replace(/"/g, '""')}"\n`, "csv")).code).toBe("provider_file_id_not_allowed");
    // The key in a row that is otherwise unusable is still the refusal, not a per-row error.
    expect(refusal(() => parseStudioDatasetBulk(JSON.stringify({ output: deep(key), bogus: 1 }), "jsonl")).code).toBe("provider_file_id_not_allowed");
    expect(parseStudioDatasetBulk([line("a"), line({ note: 1 })].join("\n"), "jsonl")).toHaveLength(2);
  });
});
