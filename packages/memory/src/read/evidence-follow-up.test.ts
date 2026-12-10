import { describe, expect, it, vi } from "vitest";
import type { MemoryQuery, MemorySearchResult } from "../types.js";
import type { EvidenceSpan, FollowUpRequest, PackedEvidence } from "./evidence-follow-up.js";

// Resolve inside each named case: a missing base module must not abort collection.
async function loadComposer() {
  const modulePath = "./evidence-follow-up.ts";
  const loaded = await import(/* @vite-ignore */ modulePath).catch(() => undefined);
  expect(loaded?.composeEvidenceFollowUp, "composer must exist for this named case").toBeTypeOf("function");
  return loaded!.composeEvidenceFollowUp as typeof import("./evidence-follow-up.js").composeEvidenceFollowUp;
}

const instant = "2026-01-01T00:00:00.000Z";
function hit(id: string, content: string): MemorySearchResult {
  return { record: { id, content, scope: "user", ownerId: "synthetic-user",
    tags: ["fixture"], importance: 1, createdAt: instant, updatedAt: instant }, score: 1 };
}
const subjectText = "Atlas is a sensor.";
const relationText = "Atlas calibrates with Prism.";
const originalTexts = new Map([["A", subjectText], ["B", relationText], ["C", "Unrelated fixture."]]);
function span(record: MemorySearchResult, start = 0): EvidenceSpan {
  const text = originalTexts.get(record.record.id);
  if (!text) throw new Error("Missing synthetic original");
  return { recordId: record.record.id, sourceId: `source-${record.record.id}`, version: "v1",
    start, end: start + text.length, text, citation: `[${record.record.id}:v1:${start}]` };
}
const a = hit("A", "Summary of a sensor.");
const b = hit("B", "Summary of a calibration.");
const other = hit("C", "Summary of an unrelated fixture.");
const initialSpan = span(a);
function render(evidence: readonly EvidenceSpan[]): string {
  return evidence.map((item) => `${item.citation} ${item.text}\n`).join("");
}
function fixture() {
  const suppressed = new Set<string>();
  const originalQuery: MemoryQuery = { text: "Atlas", scopes: ["user"], ownerId: "synthetic-user",
    tags: ["fixture"], includeQuarantined: false, now: instant, limit: 4,
    retrieval: { answerTimeSelection: false } };
  const initial: PackedEvidence<string> = { context: render([initialSpan]),
    evidence: [initialSpan], used: render([initialSpan]).length };
  const searchFollowUp = vi.fn(async (_query: MemoryQuery) => [b]);
  const sources = new Map([
    ["source-A", { version: "v1", text: subjectText + " ".repeat(100 - subjectText.length) + relationText }],
    ["source-B", { version: "v1", text: relationText }],
    ["source-C", { version: "v1", text: originalTexts.get("C")! }],
  ]);
  const citations = new Map([a, b, other].map((row) => [row.record.id, span(row)]));
  const openCitedSpan = vi.fn(async (row: MemorySearchResult): Promise<EvidenceSpan | undefined> => {
    const cited = citations.get(row.record.id);
    const source = cited && sources.get(cited.sourceId);
    if (!cited || !source || suppressed.has(row.record.id) || source.version !== cited.version
      || source.text.slice(cited.start, cited.end) !== cited.text) return undefined;
    return cited;
  });
  const isAdmitted = vi.fn((row: MemorySearchResult, query: MemoryQuery) =>
    row.record.scope === "user" && row.record.ownerId === query.ownerId && !suppressed.has(row.record.id));
  const packAndValidate = vi.fn((offered: readonly EvidenceSpan[], budget: number): PackedEvidence<string> => {
    const evidence: EvidenceSpan[] = [];
    for (const item of offered) {
      const source = sources.get(item.sourceId);
      if (!suppressed.has(item.recordId) && source?.version === item.version
        && source.text.slice(item.start, item.end) === item.text
        && render([...evidence, item]).length <= budget) evidence.push(item);
    }
    return { context: render(evidence), evidence, used: render(evidence).length };
  });
  const assessPacked = vi.fn((packed: PackedEvidence<string>) => {
    const text = packed.evidence.map((item) => item.text).join(" ");
    return text.includes(subjectText) && text.includes(relationText) ? ["relation"] : [];
  });
  const consumeWork = vi.fn(() => true);
  const request: FollowUpRequest<string> = { enabled: true, originalQuery, initial,
    requirements: [{ id: "relation" }], followUpQuery: "Atlas calibration relation", priorQueries: [],
    answerBudget: 512, consumeWork,
    searchFollowUp, openCitedSpan, isAdmitted, packAndValidate, assessPacked };
  return { request, suppressed, sources, citations, searchFollowUp, openCitedSpan, isAdmitted,
    packAndValidate, assessPacked, consumeWork };
}

describe("composeEvidenceFollowUp", () => {
  it("P1 retrieves missing relation outside the initial pool and packs cited A plus B", async () => {
    const composeEvidenceFollowUp = await loadComposer();
    const f = fixture();
    expect(f.request.initial.evidence.map((item) => item.recordId)).toEqual(["A"]);
    expect(f.assessPacked(f.request.initial)).toEqual([]);
    const result = await composeEvidenceFollowUp(f.request);
    expect(result.reason).toBe("sufficient");
    expect(result.packed.evidence.map((item) => item.recordId)).toEqual(["A", "B"]);
    expect(result.packed.context).toContain("[B:v1:0]");
    expect(result.packed.context).toContain(relationText);
    expect(result.packed.context).not.toContain(b.record.content);
    expect(result.resolved).toEqual(["relation"]);
    expect(result.unresolved).toEqual([]);
    expect(result.searches).toBe(1);
    expect(result.opens).toBe(1);
    expect(result.adopted).toBe(1);
    expect(result.packed.used).toBeLessThanOrEqual(f.request.answerBudget);
    expect(f.searchFollowUp).toHaveBeenCalledWith({ ...f.request.originalQuery, text: f.request.followUpQuery, limit: 4 });
    expect(f.packAndValidate.mock.calls.every((call) => call[1] === f.request.answerBudget)).toBe(true);
  });
  it("P3 empty retrieval stops with unresolved requirements and no retry", async () => {
    const composeEvidenceFollowUp = await loadComposer();
    const f = fixture();
    f.searchFollowUp.mockResolvedValue([]);
    const result = await composeEvidenceFollowUp(f.request);
    expect(result.reason).toBe("empty");
    expect(result.unresolved).toEqual(["relation"]);
    expect(f.searchFollowUp).toHaveBeenCalledTimes(1);
    expect(f.openCitedSpan).not.toHaveBeenCalled();
  });
  it("P4 repeated query normalizes whitespace without another dispatch", async () => {
    const composeEvidenceFollowUp = await loadComposer();
    const f = fixture();
    const result = await composeEvidenceFollowUp({ ...f.request, priorQueries: ["  Atlas   calibration relation  "] });
    expect(result.reason).toBe("repeated-query");
    expect(f.searchFollowUp).not.toHaveBeenCalled();
  });
  it("P4 opaque query identifier case remains significant", async () => {
    const composeEvidenceFollowUp = await loadComposer();
    const f = fixture();
    const result = await composeEvidenceFollowUp({ ...f.request, followUpQuery: "Key-X", priorQueries: ["key-x"] });
    expect(result.searches).toBe(1);
    expect(f.searchFollowUp.mock.calls[0]?.[0].text).toBe("Key-X");
  });
  it("P4 original query is also recognized as already attempted", async () => {
    const composeEvidenceFollowUp = await loadComposer();
    const f = fixture();
    const result = await composeEvidenceFollowUp({ ...f.request, followUpQuery: " Atlas " });
    expect(result.reason).toBe("repeated-query");
    expect(f.searchFollowUp).not.toHaveBeenCalled();
  });
  it("P5 duplicate records and identical source spans stop without new evidence", async () => {
    const composeEvidenceFollowUp = await loadComposer();
    const f = fixture();
    f.searchFollowUp.mockResolvedValue([a, a]);
    const result = await composeEvidenceFollowUp(f.request);
    expect(result.reason).toBe("no-new-evidence");
    expect(result.opens).toBe(1);
    expect(result.adopted).toBe(0);
    expect(result.packed.evidence).toHaveLength(1);
  });
  it("P5 a new record alias of an existing source span is deduplicated", async () => {
    const composeEvidenceFollowUp = await loadComposer();
    const f = fixture();
    f.openCitedSpan.mockResolvedValue({ ...initialSpan, recordId: "B" });
    const result = await composeEvidenceFollowUp(f.request);
    expect(result.reason).toBe("no-new-evidence");
    expect(result.adopted).toBe(0);
  });
  it("P5 unrelated fresh evidence does not satisfy the scripted reader", async () => {
    const composeEvidenceFollowUp = await loadComposer();
    const f = fixture();
    f.searchFollowUp.mockResolvedValue([other]);
    const result = await composeEvidenceFollowUp(f.request);
    expect(result.reason).toBe("no-new-evidence");
    expect(result.unresolved).toEqual(["relation"]);
    expect(result.searches).toBe(1);
  });
  it("P5 a distinct cited span of a seen record can supply missing support", async () => {
    const composeEvidenceFollowUp = await loadComposer();
    const f = fixture();
    f.searchFollowUp.mockResolvedValue([a]);
    f.citations.set("A", { ...span(b, 100), recordId: "A", sourceId: "source-A", citation: "[A:v1:100]" });
    const result = await composeEvidenceFollowUp(f.request);
    expect(result.reason).toBe("sufficient");
    expect(result.packed.evidence.map((item) => item.recordId)).toEqual(["A", "A"]);
  });
  it("P6 pre-aborted signal causes zero work", async () => {
    const composeEvidenceFollowUp = await loadComposer();
    const f = fixture();
    const controller = new AbortController();
    controller.abort();
    const result = await composeEvidenceFollowUp({ ...f.request, signal: controller.signal });
    expect(result.reason).toBe("cancelled");
    expect(f.searchFollowUp).not.toHaveBeenCalled();
    expect(f.openCitedSpan).not.toHaveBeenCalled();
    expect(f.consumeWork).not.toHaveBeenCalled();
  });
  it("P7 exhausted shared work allowance prevents search", async () => {
    const composeEvidenceFollowUp = await loadComposer();
    const f = fixture();
    f.consumeWork.mockReturnValue(false);
    const result = await composeEvidenceFollowUp(f.request);
    expect(result.reason).toBe("budget-exhausted");
    expect(f.searchFollowUp).not.toHaveBeenCalled();
  });
  it("P7 work exhausted after search prevents source opening", async () => {
    const composeEvidenceFollowUp = await loadComposer();
    const f = fixture();
    f.consumeWork.mockReturnValueOnce(true).mockReturnValue(false);
    const result = await composeEvidenceFollowUp(f.request);
    expect(result.reason).toBe("budget-exhausted");
    expect(result.searches).toBe(1);
    expect(result.opens).toBe(0);
  });
  it("P7 packed-out support remains unresolved under the original answer budget", async () => {
    const composeEvidenceFollowUp = await loadComposer();
    const f = fixture();
    const answerBudget = f.request.initial.used;
    const result = await composeEvidenceFollowUp({ ...f.request, answerBudget });
    expect(result.reason).toBe("budget-exhausted");
    expect(result.unresolved).toEqual(["relation"]);
    expect(result.packed.used).toBeLessThanOrEqual(answerBudget);
    expect(result.packed.context).toBe(f.request.initial.context);
    expect(f.packAndValidate.mock.calls.every((call) => call[1] === answerBudget)).toBe(true);
  });
  it("P11 absent opt-in returns the identical initial packet without callbacks", async () => {
    const composeEvidenceFollowUp = await loadComposer();
    const f = fixture();
    const result = await composeEvidenceFollowUp({ ...f.request, enabled: undefined });
    expect(result.reason).toBe("disabled");
    expect(result.packed).toBe(f.request.initial);
    expect(f.searchFollowUp).not.toHaveBeenCalled();
    expect(f.openCitedSpan).not.toHaveBeenCalled();
    expect(f.packAndValidate).not.toHaveBeenCalled();
    expect(f.assessPacked).not.toHaveBeenCalled();
  });
  it("P11 false opt-in ignores even invalid optional inputs", async () => {
    const composeEvidenceFollowUp = await loadComposer();
    const f = fixture();
    const result = await composeEvidenceFollowUp({ ...f.request, enabled: false, answerBudget: NaN });
    expect(result.packed).toBe(f.request.initial);
    expect(f.consumeWork).not.toHaveBeenCalled();
  });
});
