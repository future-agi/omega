/**
 * A pair a person already resolved must not come back on the next queue build: neither when the store
 * holds the resolution links, nor when a supersession was written into the bi-temporal envelope.
 */
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";
import { buildMemoryContradictionQueue } from "./memory-contradiction-review.js";
import type { ContradictionResolution } from "./memory-contradiction-review.js";
import { applyMemoryContradictionResolution, resolveMemoryContradiction } from "./memory-contradiction-resolve.js";
import type { MemoryReviewer } from "./memory-review-authority.js";
import type { MemoryRecord } from "./types.js";

const HUMAN: MemoryReviewer = { kind: "human", id: "controller@example.com", role: "controller" };

function record(id: string, content: string, updatedAt: string, metadata?: MemoryRecord["metadata"]): MemoryRecord {
  return {
    id,
    scope: "org",
    orgId: "acme",
    content,
    tags: [],
    importance: 0.8,
    createdAt: updatedAt,
    updatedAt,
    ...(metadata !== undefined ? { metadata } : {})
  };
}

const OLDER = record("mem_old", "the vendor payment limit is 100 thousand dollars", "2026-03-01T00:00:00.000Z");
const NEWER = record("mem_new", "the vendor payment limit is 500 thousand dollars", "2026-07-01T00:00:00.000Z");
const OTHER_OLD = record("mem_o1", "the travel booking limit is 2 thousand dollars", "2026-03-02T00:00:00.000Z");
const OTHER_NEW = record("mem_o2", "the travel booking limit is 4 thousand dollars", "2026-07-02T00:00:00.000Z");

async function resolvedLinks(resolution: ContradictionResolution) {
  const store = new InMemoryMemoryStore();
  const [brief] = buildMemoryContradictionQueue([OLDER, NEWER]);
  expect(brief).toBeDefined();
  const result = resolveMemoryContradiction({ brief: brief!, reviewer: HUMAN, resolution, now: () => "2026-07-05T00:00:00.000Z", authenticatedCaller: { id: HUMAN.id } });
  await applyMemoryContradictionResolution(store, result);
  return await store.listLinks();
}

describe("resolved contradictions are not queued again", () => {
  it("skips a pair whose resolution link is passed in, and keeps the unresolved pair", async () => {
    const links = await resolvedLinks("newer_supersedes_older");
    const ids = (records: readonly MemoryRecord[], withLinks: boolean) =>
      buildMemoryContradictionQueue(records, withLinks ? { links } : {}).map((brief) => brief.older.recordId);
    expect(ids([OLDER, NEWER, OTHER_OLD, OTHER_NEW], false)).toEqual(["mem_old", "mem_o1"]);
    expect(ids([OLDER, NEWER, OTHER_OLD, OTHER_NEW], true)).toEqual(["mem_o1"]);
  });

  it("skips every final verdict, and keeps an escalated pair queued", async () => {
    for (const resolution of ["older_stands_reject_newer", "both_valid_different_context", "both_wrong_reject_both"] as const) {
      expect(buildMemoryContradictionQueue([OLDER, NEWER], { links: await resolvedLinks(resolution) })).toEqual([]);
    }
    expect(buildMemoryContradictionQueue([OLDER, NEWER], { links: await resolvedLinks("escalate") })).toHaveLength(1);
  });

  it("ignores links written by something other than a resolution", () => {
    const foreign = [{ sourceId: "mem_new", targetId: "mem_old", metadata: { protocol: "someone-else/v1" } }];
    expect(buildMemoryContradictionQueue([OLDER, NEWER], { links: foreign })).toHaveLength(1);
  });

  it("skips a record the bi-temporal envelope marks superseded", () => {
    const superseded = record("mem_old", OLDER.content, OLDER.updatedAt, {
      omegaTemporal: {
        protocol: "omega-memory-temporal/v1",
        validFrom: "2026-03-01T00:00:00.000Z",
        validTo: "2026-07-01T00:00:00.000Z",
        recordedAt: "2026-03-01T00:00:00.000Z",
        invalidatedAt: "2026-07-01T00:00:00.000Z",
        supersededBy: "mem_new",
        coverage: "asserted"
      }
    });
    expect(buildMemoryContradictionQueue([superseded, NEWER])).toEqual([]);
    expect(buildMemoryContradictionQueue([superseded, NEWER], { skipSuperseded: false })).toHaveLength(1);
  });
});
