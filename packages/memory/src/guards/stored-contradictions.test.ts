/**
 * A stored record holds a few contradictions and their true number, whatever comes in; the gate's own answer holds all.
 */
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMemoryScopeRef } from "../contracts.js";
import { createMemoryEventLog } from "../event-log/index.js";
import { InMemoryMemoryStore } from "../stores/memory.js";
import { mergeMemoryGuardMetadata } from "../stores/memory-write-masking.js";
import type { JsonObject } from "../types.js";
import { createMemoryWriteGate } from "./gate.js";
import {
  MAX_STORED_CONTRADICTIONS,
  contradictionCountOf,
  storedContradictions,
} from "./stored-contradictions.js";

const scope = createMemoryScopeRef({ id: "scope-a", scope: "agent", orgId: "acme", agentId: "a" });
const producer = { id: "w", source: "learning" as const };
const entry = (n: number, basis = "token-fingerprint"): JsonObject => ({
  existingEventId: `mev_${n}`,
  kind: "conflicts_with",
  basis,
  subjectKey: "s",
});
const many = (n: number): JsonObject[] => Array.from({ length: n }, (_, index) => entry(index));
const ids = (block: JsonObject): unknown[] =>
  (block.contradictions as JsonObject[]).map((one) => one.existingEventId);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omega-stored-contradictions-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the contradictions a stored record holds", () => {
  it("a short list is stored as it is, without a number", () => {
    expect(storedContradictions([])).toEqual({ contradictions: [] });
    expect(storedContradictions(many(MAX_STORED_CONTRADICTIONS))).toEqual({
      contradictions: many(MAX_STORED_CONTRADICTIONS),
    });
  });

  it("a long list keeps the newest entries, those with the caller's key first, and the true number", () => {
    const cut = storedContradictions([entry(0, "content-key"), ...many(601).slice(1)]);
    expect(ids(cut)).toEqual([
      "mev_0",
      ...many(601)
        .slice(-(MAX_STORED_CONTRADICTIONS - 1))
        .map((one) => one.existingEventId),
    ]);
    expect(cut.contradictionCount).toBe(601);
    expect(contradictionCountOf(cut)).toBe(601);
  });

  it("a long list of equal entries is cut too", () => {
    for (const same of ["x", null, entry(1), entry(1, "content-key")]) {
      expect(storedContradictions(Array.from({ length: 600 }, () => same))).toEqual({
        contradictions: Array.from({ length: MAX_STORED_CONTRADICTIONS }, () => same),
        contradictionCount: 600,
      });
    }
  });

  it("two blocks that were both cut are joined with the sum of their numbers", () => {
    const all = many(650);
    const earlier = { verdict: "flagged", ...storedContradictions(all.slice(0, 600)) };
    const later = { verdict: "flagged", ...storedContradictions(all.slice(600)) };
    expect(
      mergeMemoryGuardMetadata({ memoryGuard: earlier }, { memoryGuard: later }).memoryGuard,
    ).toMatchObject({
      contradictions: all.slice(-MAX_STORED_CONTRADICTIONS),
      contradictionCount: 650,
    });
  });

  it("the gate answers with every contradiction, decides on all of them, and stores a few", () => {
    const log = createMemoryEventLog();
    for (let n = 0; n < 50; n += 1)
      log.append({
        kind: "claim",
        scope,
        producer,
        content: { text: `api rate limit is ${n} per minute` },
      });
    const candidate = {
      scope,
      content: { text: "api rate limit is 500 per minute" },
      priorEvents: log.list(),
    };
    const screened = createMemoryWriteGate().screen(candidate);
    const block = screened.guardMetadata.memoryGuard as JsonObject;
    expect(screened.contradictions).toHaveLength(50);
    expect(block.verdict).toBe("flagged");
    expect(ids(block)).toEqual(
      log
        .list()
        .slice(-MAX_STORED_CONTRADICTIONS)
        .map((event) => event.id),
    );
    expect(block.contradictionCount).toBe(50);
    expect(
      createMemoryWriteGate({ blockOn: { contradictions: true } }).screen(candidate).blockedBy,
    ).toEqual(["contradiction"]);
  });

  it("an event log of an earlier release with a list of 600 opens, verifies and takes new writes", () => {
    const filePath = join(dir, "events.jsonl");
    const old = {
      protocol: "omega-memory-guard/v0",
      verdict: "flagged",
      blocked: false,
      redacted: false,
      findings: [],
      contradictions: many(600),
    };
    createMemoryEventLog({ filePath }).append({
      kind: "claim",
      scope,
      producer,
      content: { text: "api rate limit is 100 per minute" },
      metadata: { memoryGuard: old },
    });
    const before = statSync(filePath).size;
    const log = createMemoryEventLog({ filePath, strictLoad: true });
    const screened = createMemoryWriteGate().screen({
      scope,
      content: { text: "api rate limit is 500 per minute" },
      priorEvents: log.list(),
    });
    log.append({
      kind: "claim",
      scope,
      producer,
      content: screened.content,
      metadata: screened.guardMetadata,
    });
    const again = createMemoryEventLog({ filePath, strictLoad: true });
    expect(again.verifyChain().ok).toBe(true);
    expect(again.list()[0]!.metadata!.memoryGuard).toEqual(old);
    expect(screened.contradictions.map((one) => one.existingEventId)).toEqual([
      again.list()[0]!.id,
    ]);
    expect(statSync(filePath).size - before).toBeLessThan(2_000);
  });

  it("a record of an earlier release with a list of 600 shrinks when it is stored again, once and with its true number", async () => {
    const store = new InMemoryMemoryStore();
    const guard = {
      protocol: "omega-memory-guard/v0",
      verdict: "flagged",
      blocked: false,
      redacted: false,
      findings: [],
      contradictions: many(600),
    };
    const put = async (content: string, metadata: JsonObject): Promise<JsonObject> =>
      (
        await store.put({
          scope: "agent",
          agentId: "a",
          content,
          tags: [],
          importance: 0.5,
          metadata,
        })
      ).metadata!.memoryGuard as JsonObject;
    const kept = {
      ...guard,
      contradictions: many(600).slice(-MAX_STORED_CONTRADICTIONS),
      contradictionCount: 600,
    };
    expect(await put("the build runs on tuesday", { memoryGuard: guard })).toEqual(kept); // the second screen finds nothing
    expect(await put("the build runs on tuesday", { memoryGuard: kept })).toEqual(kept);
    // The second screen finds something of its own, so the two blocks are merged.
    expect(await put("write to ada@example.com", { memoryGuard: guard })).toMatchObject({
      contradictions: kept.contradictions,
      contradictionCount: 600,
      redacted: true,
    });
    expect(await put("write to ada@example.com", { memoryGuard: kept })).toMatchObject({
      contradictions: kept.contradictions,
      contradictionCount: 600,
      redacted: true,
    });
  });
});
