/**
 * Write-time contradiction detection against a real event log: keyed subjects are authoritative,
 * unkeyed ones are matched by token overlap (and the honest limits hold), deleted content never
 * matches, redacted content matches only through its key, and scopes never cross.
 */
import { describe, expect, it } from "vitest";
import { createMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog } from "../event-log/index.js";
import { MEMORY_GUARD_METADATA_KEY } from "./types.js";
import { FINGERPRINT_JACCARD_THRESHOLD, MIN_SHARED_TOKENS, contentKeyOfEvent, detectContradictions, normalizeTokens } from "./contradiction.js";

const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const otherScope = createMemoryScopeRef({ id: "scope-b", scope: "agent", orgId: "acme", agentId: "b" });
const producer = { id: "w", source: "learning" as const };

function logWith(entries: Array<{ text?: string; data?: Record<string, unknown>; key?: string; metadata?: Record<string, unknown>; scope?: typeof scope }>) {
  const log = createMemoryEventLog({ now: () => "2026-07-10T00:00:00.000Z" });
  const ids = entries.map((e) =>
    log.append({
      kind: "claim",
      scope: e.scope ?? scope,
      producer,
      content: { ...(e.text !== undefined ? { text: e.text } : {}), ...(e.data !== undefined ? { data: e.data as never } : {}) },
      ...(e.key !== undefined ? { metadata: { [MEMORY_GUARD_METADATA_KEY]: { contentKey: e.key } } } : e.metadata !== undefined ? { metadata: e.metadata as never } : {})
    }).id
  );
  return { log, ids };
}

describe("normalizeTokens / contentKeyOfEvent", () => {
  it("lowercases, strips punctuation and stopwords, and keeps digits and +", () => {
    expect(normalizeTokens("The API-limit is 100, and C++ is OK!")).toEqual(["api", "limit", "100", "c++", "ok"]);
    expect(normalizeTokens("the a an")).toEqual([]);
  });

  it("reads a key from the guard metadata, or a direct contentKey, and nothing else", () => {
    const { log, ids } = logWith([{ text: "a", key: "k.guard" }, { text: "b", metadata: { contentKey: "k.direct" } }, { text: "c" }, { text: "d", metadata: { [MEMORY_GUARD_METADATA_KEY]: "oops", contentKey: "" } }]);
    const keys = ids.map((id) => contentKeyOfEvent(log.getEvent(id)!));
    expect(keys).toEqual(["k.guard", "k.direct", undefined, undefined]);
  });
});

describe("detectContradictions", () => {
  it("a keyed subject conflicts when the content materially differs, and not when it is the same after normalisation", () => {
    const { log } = logWith([{ text: "Rate limit is 100 per minute", key: "api.rate" }]);
    const different = detectContradictions({ scope, content: { text: "Rate limit is 500 per minute" }, contentKey: "api.rate" }, log.list());
    expect(different).toEqual([expect.objectContaining({ kind: "conflicts_with", basis: "content-key", subjectKey: "api.rate" })]);
    expect(detectContradictions({ scope, content: { text: "the RATE limit is 100, per minute!" }, contentKey: "api.rate" }, log.list())).toEqual([]);
    // A different key is not the same subject, so the keyed path does not fire; the fuzzy path still sees the overlap.
    expect(detectContradictions({ scope, content: { text: "Rate limit is 500 per minute" }, contentKey: "other.key" }, log.list()).map((c) => c.basis)).toEqual(["token-fingerprint"]);
    expect(detectContradictions({ scope, content: { text: "something unrelated entirely here" }, contentKey: "other.key" }, log.list())).toEqual([]);
  });

  it("a keyed subject is authoritative: a different key is not fuzzy-matched against it", () => {
    const { log } = logWith([{ text: "deploys run on tuesday evening", key: "deploy.day" }]);
    expect(detectContradictions({ scope, content: { text: "deploys run on thursday evening" }, contentKey: "deploy.day" }, log.list())).toHaveLength(1);
    // same key as the prior but identical content: skips the fuzzy path too, so no false positive
    expect(detectContradictions({ scope, content: { text: "deploys run on tuesday evening" }, contentKey: "deploy.day" }, log.list())).toEqual([]);
  });

  it("structured data: a differing payload conflicts, an identical one does not, and text-vs-data counts as different", () => {
    const { log } = logWith([{ data: { limit: 100, unit: "min" }, key: "api.cfg" }]);
    const check = (content: Record<string, unknown>) => detectContradictions({ scope, content: content as never, contentKey: "api.cfg" }, log.list());
    expect(check({ data: { unit: "min", limit: 100 } })).toEqual([]); // key order does not matter
    expect(check({ data: { limit: 500, unit: "min" } })).toHaveLength(1);
    expect(check({ text: "limit is 100" })).toHaveLength(1);
  });

  it("unkeyed: high overlap with a differing value conflicts; a pure elaboration, an unrelated sentence and a too-short text do not", () => {
    const { log } = logWith([{ text: "api rate limit is 100 per minute" }]);
    const match = detectContradictions({ scope, content: { text: "api rate limit is 500 per minute" } }, log.list());
    expect(match).toEqual([expect.objectContaining({ basis: "token-fingerprint", overlap: expect.any(Number) })]);
    expect(match[0]!.overlap).toBeGreaterThanOrEqual(FINGERPRINT_JACCARD_THRESHOLD);
    expect(match[0]!.subjectKey).toMatch(/^[0-9a-f]{16}$/);
    expect(detectContradictions({ scope, content: { text: "api rate limit is 100 per minute, enforced by gateway" } }, log.list())).toEqual([]); // elaboration
    expect(detectContradictions({ scope, content: { text: "the quarterly offsite is in lisbon" } }, log.list())).toEqual([]);
    expect(detectContradictions({ scope, content: { text: "limit" } }, log.list())).toEqual([]); // fewer than MIN_SHARED_TOKENS
    expect(MIN_SHARED_TOKENS).toBe(2);
  });

  it("the documented limit holds: a paraphrase with no shared tokens is MISSED, and the same fact restated identically is not flagged", () => {
    const { log } = logWith([{ text: "deploys are slow" }]);
    expect(detectContradictions({ scope, content: { text: "releases feel quick" } }, log.list())).toEqual([]);
    expect(detectContradictions({ scope, content: { text: "deploys are slow" } }, log.list())).toEqual([]);
  });

  it("another scope's events never participate", () => {
    const { log } = logWith([{ text: "api rate limit is 100 per minute", scope: otherScope, key: "api.rate" }]);
    expect(detectContradictions({ scope, content: { text: "api rate limit is 500 per minute" }, contentKey: "api.rate" }, log.list())).toEqual([]);
    expect(detectContradictions({ scope, content: { text: "api rate limit is 500 per minute" } }, log.list())).toEqual([]);
  });

  it("deleted events are skipped; redacted events match through their key only, never through their text", () => {
    const { log, ids } = logWith([
      { text: "api rate limit is 100 per minute" },
      { text: "api rate limit is 200 per minute", key: "api.rate" },
      { text: "api rate limit is 300 per minute" }
    ]);
    log.append({ kind: "delete", scope, producer, targetEventId: ids[0]!, reason: "wrong" });
    log.append({ kind: "redact", scope, producer, targetEventId: ids[1]!, reason: "pii" });
    log.append({ kind: "redact", scope, producer, targetEventId: ids[2]!, reason: "pii" });
    const fuzzy = detectContradictions({ scope, content: { text: "api rate limit is 500 per minute" } }, log.list());
    expect(fuzzy).toEqual([]); // 0 deleted, 1 redacted (keyed) and 2 redacted (unkeyed): none may be fuzzy-matched
    const keyed = detectContradictions({ scope, content: { text: "api rate limit is 500 per minute" }, contentKey: "api.rate" }, log.list());
    expect(keyed.map((c) => c.existingEventId)).toEqual([ids[1]]);
  });

  it("control events carry no content and never match", () => {
    const { log, ids } = logWith([{ text: "api rate limit is 100 per minute" }]);
    log.append({ kind: "redact", scope, producer, targetEventId: ids[0]!, reason: "r" });
    expect(detectContradictions({ scope, content: { text: "api rate limit is 5 per minute" } }, log.list().filter((e) => e.kind !== "claim"))).toEqual([]);
  });

  it("the notes an agent saves after its steps do not contradict each other; two notes about one step still do", () => {
    const note = (taskId: string, stepIndex: number, text: string) => ({ text, data: { taskId, stepIndex } });
    const { log, ids } = logWith([
      note("t1", 4, "tool grep (step 4): passed"),
      note("t1", 5, "tool grep (step 5): passed"),
      note("t1", 6, "step 6: passed"),
      note("t1", 7, "workspace file a.txt recorded as a run artifact (step 7): passed"),
      note("t1", 8, "promotion write failed for step 8: disk full")
    ]);
    const found = (content: { text: string; data: Record<string, unknown> }) =>
      detectContradictions({ scope, content: content as never }, log.list()).map((c) => c.existingEventId);
    expect(found(note("t1", 9, "tool grep (step 9): passed"))).toEqual([]);
    expect(found(note("t1", 9, "step 9: passed"))).toEqual([]);
    expect(found(note("t1", 9, "workspace file b.txt recorded as a run artifact (step 9): passed"))).toEqual([]);
    expect(found(note("t1", 9, "promotion write failed for step 9: disk full"))).toEqual([]);
    expect(found(note("t2", 5, "tool grep (step 5): failed"))).toEqual([]); // the same number in another run
    expect(found(note("t1", 5, "tool grep (step 5): failed"))).toEqual([ids[1]]); // one step cannot have passed and failed
  });

  it("a claim that only looks like a step note is compared as before", () => {
    const step = { taskId: "t1", stepIndex: 4 };
    const { log, ids } = logWith([{ text: "api rate limit is 100 per minute", data: step }, { text: "tool grep (step 4): passed", data: step }]);
    const found = (content: Record<string, unknown>) => detectContradictions({ scope, content: content as never }, log.list()).map((c) => c.existingEventId);
    expect(found({ text: "api rate limit is 500 per minute", data: { taskId: "t2", stepIndex: 9 } })).toEqual([ids[0]]); // names no step
    expect(found({ text: "tool grep (step 9): passed" })).toEqual([ids[1]]); // no run and no step in its data
    expect(found({ text: "tool grep (step 9): passed", data: { taskId: "t1", stepIndex: 8 } })).toEqual([ids[1]]); // names another step than its data
  });
});
