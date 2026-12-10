import { describe, expect, it } from "vitest";

import { renderContextPack, type ContextPack } from "./stores/memory.js";
import { createBitemporalEnvelope, withBitemporalEnvelope } from "./temporal/index.js";
import type { MemoryRecord } from "./types.js";

function record(content: string, metadata?: MemoryRecord["metadata"]): MemoryRecord {
  return {
    id: `mem_${content.length}`,
    scope: "workspace",
    workspaceId: "w",
    content,
    tags: [],
    importance: 0.5,
    createdAt: "2026-10-15T09:00:00.000Z",
    updatedAt: "2026-10-15T09:00:00.000Z",
    ...(metadata === undefined ? {} : { metadata })
  } as MemoryRecord;
}

function pack(records: readonly MemoryRecord[]): ContextPack {
  return {
    query: "q",
    blocks: [],
    entries: records.map((r, i) => ({ citation: `m${i + 1}`, record: r, score: 1, estimatedTokens: 10, reason: "test" })),
    totalEstimatedTokens: 10,
    omitted: 0,
    tokenBudget: 1000,
    generatedAt: "2026-10-15T09:00:00.000Z",
    version: { id: "v1" }
  } as unknown as ContextPack;
}

const dated = withBitemporalEnvelope(
  undefined,
  createBitemporalEnvelope({ validFrom: "2023-05-25T13:14:00.000Z", recordedAt: "2026-10-15T09:00:00.000Z", coverage: "asserted" })
);

describe("context pack — when a memory happened", () => {
  it("shows the event time of a dated record and resolves its relative phrases against it", () => {
    const text = renderContextPack(pack([record("I went to a support group yesterday.", dated)]));
    expect(text).toContain("written=2026-10-15T09:00:00.000Z happened=2023-05-25T13:14:00.000Z");
    expect(text).toContain('[dates: "yesterday" = 24 May 2023]');
    expect(text).toContain("happened= is when a record's event took place");
    expect(text).toContain("a relative phrase in it refers to.\n- [m1]");
  });

  it("leaves an undated record exactly as before", () => {
    const text = renderContextPack(pack([record("I went to a support group yesterday.")]));
    expect(text).not.toContain("happened=");
    expect(text).not.toContain("[dates:");
    expect(text).not.toContain("happened= is when");
    expect(text).toContain("If records conflict, the one with the newest written= date is current:\n- [m1]");
  });
});

// The opted-in source-evidence renderer (913). Next's cases above are the OFF contract, unchanged.
const evidencePack = (records: readonly MemoryRecord[]): ContextPack => ({ ...pack(records), answerFromRecalledEvidence: true }) as ContextPack;

describe("context pack under answerFromRecalledEvidence — source time is not event time or write time", () => {
  const pack = evidencePack;
  it("labels legacy valid time honestly and keeps its existing date annotation", () => {
    const text = renderContextPack(pack([record("I went to a support group yesterday.", dated)]));
    expect(text).toContain("valid-from=2023-05-25T13:14:00.000Z");
    expect(text).toContain('[dates: "yesterday" = 24 May 2023]');
    expect(text).not.toContain("written=");
    expect(text).not.toContain("happened=");
    expect(text).toContain("- [m1]");
  });

  it("keeps undated verbatim evidence without declaring the newest write to be truth", () => {
    const text = renderContextPack(pack([record("I went to a support group yesterday.")]));
    expect(text).not.toContain("[dates:");
    expect(text).not.toContain("written=");
    expect(text).not.toContain("newest");
    expect(text).not.toContain("score=");
    expect(text).not.toContain("reason=");
    expect(text).toContain("I went to a support group yesterday.");
  });

  it("keeps a 2023 utterance and a distinct explicit 2022 event separate from the 2026 import", () => {
    const text = renderContextPack(pack([record("Ada: I moved in December; yesterday I called Bora.", {
      source: { conversationId: "c", sessionId: "s", turnId: "t1", turnIndex: 1, speaker: "Ada", timestamp: "2023-05-25T13:14:00.000Z" },
      fact: { version: 1, eventTime: { value: "2022-12", granularity: "month", phrase: "in December", anchor: "2023-05-25T13:14:00.000Z" } }
    })]));
    expect(text).toContain("said-at=2023-05-25T13:14:00.000Z");
    expect(text).toContain('speaker="Ada"');
    expect(text).toContain('event-time="2022-12"');
    expect(text).toContain('granularity="month"');
    expect(text).toContain('[dates: "yesterday" = 24 May 2023]');
    expect(text).toContain("Ada: I moved in December; yesterday I called Bora.");
    expect(text).not.toContain("2026-10-15");
    expect(text).not.toContain("newest written");
  });
});
